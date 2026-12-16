import { Worker } from "node:worker_threads";

import { scanAgentEcosystem } from "../../agents/ecosystem-discovery.js";
import { discoverAgentProjects } from "../../agents/projects.js";
import { sanitizeSensitiveText } from "../../agents/store.js";
import { buildSessionCollaborationContext } from "../collab-nodes.js";
import { annotateSessionsWithProjects } from "../session-index.js";
import { scanAccioSessions } from "./accio.js";
import { scanAntigravitySessions } from "./antigravity.js";
import { scanClaudeSessions } from "./claude.js";
import { scanCodexSessions } from "./codex.js";
import {
  attachReplyCapabilities,
  getTasksGroupedBySession,
  isFallbackSessionTitle,
  mergeCollabSummaries,
  resolveSessionStopCapability,
  resolveSessionTaskCalibration,
} from "./controller-helpers.js";
import { scanCursorSessions } from "./cursor.js";
import { scanDshSessions } from "./dsh.js";
import {
  scanClawShellAndDesktopSessions,
  scanCoPawSessions,
  scanMoonClawSessions,
  scanQoderSessions,
} from "./ecosystem.js";
import { scanFactorySessions } from "./factory.js";
import { scanGeminiSessions } from "./gemini.js";
import { scanHermesSessions } from "./hermes.js";
import { ACTIVE_MTIME_WINDOW_MS, DAY_MS, MAX_SESSIONS_PER_ENGINE, summarizeTitle } from "./io-cache.js";
import { scanOpenClawSessions } from "./openclaw.js";
import { scanOpenCodeSessions } from "./opencode.js";
import { scanWorkBuddySessions } from "./workbuddy.js";
import { scanZCodeSessions } from "./zcode.js";

const SNAPSHOT_FRESH_TTL_MS = 8_000;
const SNAPSHOT_INMEM_TTL_MS = 3_000;
const PROJECTS_CACHE_TTL_MS = 60_000;
const ECO_CACHE_TTL_MS = 60_000;
const BG_SYNC_MIN_GAP_MS = 4_000;
const PROBE_REUSE_BG_MS = 60_000;
const WAL_CHECKPOINT_INTERVAL_MS = 10 * 60_000;
const SNAPSHOT_WORKER_URL = new URL("./snapshot-worker.js", import.meta.url);

function pickSerializableEnv(env) {
  if (!env || typeof env !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function normalizeKnownAcpSessionStatus(status) {
  return status === "running" || status === "waiting" ? status : "ready";
}

export function createSnapshotStore({
  config,
  agentHub,
  homeDir,
  uiDb,
  followUpQueues,
  discoveredCollabHints,
  events,
  scheduleTaskInspectReconcile,
  isClosed,
}) {
  let snapshotCache = null;
  let projectsCache = null;
  let ecoCache = null;
  let bgSyncTimer = null;
  let bgSyncRunning = false;
  let bgWorker = null;
  let bgSyncPending = false;
  let bgSyncPendingForceProjects = false;
  let lastBgSyncFinishedAt = 0;
  let lastProbesAt = 0;
  let lastWalMaintenanceAt = 0;

  function resolveDisabledSpec() {
    const disabledList = (Array.isArray(config.state.disabledSessionEngines) ? config.state.disabledSessionEngines : [])
      .map((e) => String(e || "").trim().toLowerCase())
      .filter(Boolean)
      .sort();
    return {
      disabledList,
      disabledSig: disabledList.join(","),
      disabledSet: new Set(disabledList),
    };
  }

  function canUseWorkerThread() {
    const envObj = agentHub?.env || process.env;
    if (String(envObj?.LOCALMCP_INLINE_SNAPSHOT_SYNC || "").trim() === "1") return false;
    const dbPath = String(uiDb?.dbPath || "").trim();
    return Boolean(dbPath && dbPath !== ":memory:");
  }

  function getCachedEcoAgents({ force = false } = {}) {
    const now = Date.now();
    if (!force && ecoCache && now - ecoCache.at < ECO_CACHE_TTL_MS) {
      return ecoCache.agents;
    }
    try {
      const ecoScan = scanAgentEcosystem({ home: homeDir, env: agentHub?.env });
      const agents = Array.isArray(ecoScan?.agents)
        ? ecoScan.agents.map((ag) => ({ engine: ag.engine }))
        : [];
      ecoCache = { at: now, agents };
      return agents;
    } catch {
      return ecoCache?.agents || [];
    }
  }

  function getCachedProjects(sessionsList, { force = false } = {}) {
    const roots = Array.isArray(config.state.allowedRoots) ? config.state.allowedRoots : [];
    const rootsSig = roots.join("|");
    const now = Date.now();
    if (!force && projectsCache && projectsCache.rootsSig === rootsSig && now - projectsCache.at < PROJECTS_CACHE_TTL_MS) {
      return projectsCache.projects;
    }
    const projects = discoverAgentProjects({
      homeDir,
      allowedRoots: roots,
      sessions: sessionsList,
      registryDir: agentHub.store?.baseDir || "",
    });
    projectsCache = { at: now, rootsSig, projects };
    return projects;
  }

  function isActiveTaskStatus(status) {
    return status === "running" || status === "waiting";
  }

  function hasSessionDiskBacking(s) {
    return Boolean(
      s &&
        (s.sourcePath ||
          s.rolloutPath ||
          s._dshMeta?.zstdFile ||
          s.transport === "acp" ||
          s.source === "codex_sqlite" ||
          s.source === "workbuddy_sqlite" ||
          s.source === "cursor_sqlite" ||
          s.source === "cursor_transcript" ||
          Number(s.totalTurns || 0) > 0)
    );
  }

  function pruneEmptyVirtualShells(byKey) {
    const prunedIds = [];
    for (const [id, session] of byKey.entries()) {
      if (!hasSessionDiskBacking(session) && !isActiveTaskStatus(session?.status)) {
        byKey.delete(id);
        prunedIds.push(id);
      }
    }
    return prunedIds;
  }

  function applyTasksOverlay(byKey, probeMap) {
    const grouped = getTasksGroupedBySession(agentHub);
    const touched = [];
    const nowMs = Date.now();

    for (const [key, tasksForKey] of grouped.entries()) {
      const existing = byKey.get(key);
      const auth = resolveSessionTaskCalibration(
        agentHub,
        scheduleTaskInspectReconcile,
        tasksForKey,
        probeMap.get(tasksForKey[0]?.engine),
        existing,
        nowMs
      );
      if (!auth) continue;
      const {
        authTask,
        effStatus,
        canStop,
        stopMode,
        remoteStopSupported,
        pendingPermission,
        taskUpdatedMs,
        lastError,
        lastErrorTaskId,
        lastErrorAt,
      } = auth;

      if (existing) {
        existing.activeTaskId = authTask.taskId;
        if (authTask.transport) existing.transport = authTask.transport;
        existing.status = effStatus;
        existing.pendingPermission = pendingPermission;
        existing.lastError = effStatus === "error" ? lastError : "";
        existing.lastErrorTaskId = effStatus === "error" ? lastErrorTaskId : "";
        existing.lastErrorAt = effStatus === "error" ? lastErrorAt : "";
        if (effStatus !== "waiting") {
          existing.pendingQuestion = null;
        }
        existing.canStop = canStop;
        existing.stopMode = stopMode;
        existing.remoteStopSupported = remoteStopSupported;
        if (
          (effStatus === "running" ||
            effStatus === "waiting" ||
            (authTask.status === "completed" && taskUpdatedMs > (existing.mtimeMs || 0))) &&
          taskUpdatedMs > (existing.mtimeMs || 0)
        ) {
          existing.mtimeMs = taskUpdatedMs;
          existing.updatedAt = new Date(taskUpdatedMs).toISOString();
        }
        if (!existing.cwd && authTask.cwd) existing.cwd = authTask.cwd;
        if (
          authTask.title &&
          !authTask.title.startsWith("Task ") &&
          (!existing.title || isFallbackSessionTitle(existing.title))
        ) {
          existing.title = authTask.title;
        }
        touched.push(existing);
      } else if (isActiveTaskStatus(effStatus) || authTask.transport === "acp") {
        const ts = taskUpdatedMs || Date.now();
        const outPreview = sanitizeSensitiveText(authTask.result?.summary || authTask.statusMessage || "").slice(0, 140);
        const probeForEngine = probeMap.get(authTask.engine);
        const sid = authTask.sessionId || "";
        const item = {
          id: key,
          sessionId: sid || authTask.taskId,
          activeTaskId: authTask.taskId,
          engine: authTask.engine || "custom",
          title: summarizeTitle(
            authTask.title && !authTask.title.startsWith("Task ") ? authTask.title : authTask.prompt,
            `任务 ${authTask.taskId.slice(0, 8)}`
          ),
          cwd: authTask.cwd || "",
          status: effStatus,
          transport: authTask.transport || probeForEngine?.transport || "",
          acpSupported: Boolean(probeForEngine?.acpSupported || authTask.transport === "acp"),
          updatedAt: new Date(ts).toISOString(),
          mtimeMs: ts,
          preview: outPreview,
          pendingPermission,
          lastError: effStatus === "error" ? lastError : "",
          lastErrorTaskId: effStatus === "error" ? lastErrorTaskId : "",
          lastErrorAt: effStatus === "error" ? lastErrorAt : "",
          canReply: Boolean(
            sid &&
              (probeForEngine?.available || probeForEngine?.acpSupported || authTask.transport === "acp")
          ),
          canStop,
          stopMode,
          remoteStopSupported,
        };
        byKey.set(key, item);
        touched.push(item);
      }
    }

    for (const [id, session] of byKey.entries()) {
      const qCount = (followUpQueues.get(id) || []).length;
      session.queuedCount = qCount;
      if (!grouped.has(id)) {
        if (session.status === "running" || session.status === "waiting") {
          const ageMs = nowMs - (Number(session.sourceMtimeMs || session.mtimeMs || 0) || 0);
          const maxWin =
            session.engine === "workbuddy" ? 15 * 60_000 : session.status === "waiting" ? DAY_MS : ACTIVE_MTIME_WINDOW_MS;
          if (ageMs >= maxWin || session._logTerminalDone) {
            session.status = "ready";
            session.pendingPermission = null;
            session.pendingQuestion = null;
            session.lastError = "";
            session.lastErrorTaskId = "";
            session.lastErrorAt = "";
            touched.push(session);
          }
        }
        const stopCap = resolveSessionStopCapability({
          engine: session.engine,
          status: session.status,
          transport: session.transport || "",
          activeTask: null,
          probe: probeMap.get(session.engine),
          hasAlivePid: false,
          isLiveAcp: Boolean(session.transport === "acp" && agentHub.acpManager?.hasSession?.(session.sessionId)),
          queuedCount: qCount,
        });
        session.canStop = stopCap.canStop;
        session.stopMode = stopCap.stopMode;
        session.remoteStopSupported = stopCap.remoteStopSupported;
      } else if (qCount > 0 && !session.canStop) {
        session.canStop = true;
        if (!session.stopMode || session.stopMode === "unsupported") {
          session.stopMode = "queue_only";
        }
      }
    }
    return touched;
  }

  function applyCollabSummariesToList(sortedList, registered) {
    const tasks = agentHub.store.listTasks({ limit: 120 }).reverse();
    const collabCtx = buildSessionCollaborationContext({
      sessions: sortedList,
      tasks,
      registered,
    });
    for (const s of sortedList) {
      const hubCollab = collabCtx.collabSummaryBySession.get(s.id) || null;
      const hintCollab = discoveredCollabHints.get(s.id) || null;
      const mergedCollab = mergeCollabSummaries(hubCollab, hintCollab);
      if (mergedCollab) s.collabSummary = mergedCollab;
      const parentInfo = collabCtx.subagentParentByChild?.get(s.id) || null;
      if (parentInfo) {
        s.isSubagent = true;
        s.parentSessionId = parentInfo.parentId;
        s.parentTitle = parentInfo.parentTitle;
        s.parentEngine = parentInfo.parentEngine;
      } else if (s.inboundCollabHint?.isSubagent) {
        s.isSubagent = true;
      }
    }
    return collabCtx;
  }

  function resolveProbesForSync(disabledSet, { reuseCached = false } = {}) {
    const now = Date.now();
    if (
      reuseCached &&
      snapshotCache?.probes &&
      snapshotCache?.disabledSig === resolveDisabledSpec().disabledSig &&
      now - lastProbesAt < PROBE_REUSE_BG_MS
    ) {
      return { probes: snapshotCache.probes, probeMap: snapshotCache.probeMap };
    }
    const probes = agentHub.probeEngines().filter((p) => !disabledSet.has(String(p.engine || "").toLowerCase()));
    lastProbesAt = now;
    return { probes, probeMap: new Map(probes.map((p) => [p.engine, p])) };
  }

  function commitScannedEngineBuckets({
    engineBuckets,
    disabledSig,
    disabledSet,
    probes,
    probeMap,
    registered,
    projectsOverride = null,
    forceProjects = false,
  }) {
    const truncatedEngines = engineBuckets
      .filter(([, list]) => list.length >= MAX_SESSIONS_PER_ENGINE)
      .map(([eng]) => eng);

    const rawList = [
      ...engineBuckets.flatMap(([, list]) => list),
      ...(agentHub.acpManager?.listKnownSessions?.() || [])
        .filter((s) => !disabledSet.has(String(s.engine || "").toLowerCase()))
        .map((s) => ({ ...s, status: normalizeKnownAcpSessionStatus(s.status) })),
    ];

    attachReplyCapabilities(rawList, probeMap, registered);

    const byKey = new Map();
    for (const s of rawList) {
      if (s?.id && !byKey.has(s.id)) byKey.set(s.id, s);
    }

    applyTasksOverlay(byKey, probeMap);
    pruneEmptyVirtualShells(byKey);

    const sortedList = Array.from(byKey.values())
      .filter((s) => !disabledSet.has(String(s.engine || "").toLowerCase()))
      .filter((s) => hasSessionDiskBacking(s) || isActiveTaskStatus(s.status))
      .sort((a, b) => {
        if (a.status === "running" && b.status !== "running") return -1;
        if (b.status === "running" && a.status !== "running") return 1;
        return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      });

    const collabCtx = applyCollabSummariesToList(sortedList, registered);
    let projectsRaw;
    if (Array.isArray(projectsOverride)) {
      const roots = Array.isArray(config.state.allowedRoots) ? config.state.allowedRoots : [];
      projectsCache = { at: Date.now(), rootsSig: roots.join("|"), projects: projectsOverride };
      projectsRaw = projectsOverride;
    } else {
      projectsRaw = getCachedProjects(sortedList, { force: forceProjects });
    }

    if (uiDb) {
      const prevFingerprints = uiDb.getSourceFingerprints();
      // Preserve richer DB-cached metadata on lazy/partial scans before project annotation & diffing.
      for (const s of sortedList) {
        if (!s?.id) continue;
        const prev = prevFingerprints.get(s.id);
        if (!prev) continue;
        const curSourceMtime = Number(s.sourceMtimeMs ?? s.mtimeMs) || 0;
        const curSourceSize = Number(s.sourceSize ?? s._dshMeta?.size) || 0;
        const sameSource =
          Math.abs(curSourceMtime - prev.sourceMtimeMs) <= 0.5 &&
          (curSourceSize === 0 || prev.sourceSize === 0 || curSourceSize === prev.sourceSize);
        if (!sameSource) continue;
        if ((!s.title || isFallbackSessionTitle(s.title)) && prev.title && !isFallbackSessionTitle(prev.title)) {
          s.title = prev.title;
        }
        if (!s.preview && prev.preview) {
          s.preview = prev.preview;
        }
        if (!s.cwd && prev.cwd) {
          s.cwd = prev.cwd;
        }
        if (curSourceSize === 0 && prev.sourceSize > 0 && !s.sourceSize) {
          s.sourceSize = prev.sourceSize;
        }
        if (!s.isSubagent && prev.isSubagent) {
          s.isSubagent = true;
        }
      }
      const annotated = annotateSessionsWithProjects(sortedList, projectsRaw);
      const changedItems = [];
      const seenIds = new Set();
      for (const s of annotated) {
        if (!s?.id) continue;
        seenIds.add(s.id);
        const prev = prevFingerprints.get(s.id);
        const curSourceMtime = Number(s.sourceMtimeMs ?? s.mtimeMs) || 0;
        const curSourceSize = Number(s.sourceSize ?? s._dshMeta?.size) || 0;
        const curMtime = Number(s.mtimeMs) || 0;
        if (
          !prev ||
          Math.abs(curSourceMtime - prev.sourceMtimeMs) > 0.5 ||
          (curSourceSize > 0 && prev.sourceSize > 0 && curSourceSize !== prev.sourceSize) ||
          (curSourceSize > 0 && prev.sourceSize === 0) ||
          Math.abs(curMtime - prev.mtimeMs) > 0.5 ||
          String(s.status || "ready") !== String(prev.status || "ready") ||
          String(s.title || "") !== String(prev.title || "") ||
          String(s.preview || "") !== String(prev.preview || "") ||
          String(s.projectKey || "") !== String(prev.projectKey || "") ||
          String(s.cwd || "") !== String(prev.cwd || "") ||
          Boolean(s.isSubagent) !== Boolean(prev.isSubagent) ||
          Number(s.collabSummary?.runningSubagentCount || 0) !== Number(prev.runningSubagentCount || 0)
        ) {
          changedItems.push(s);
        }
      }
      const removedIds = [];
      for (const prevId of prevFingerprints.keys()) {
        if (!seenIds.has(prevId)) removedIds.push(prevId);
      }
      let didDbWrite = false;
      if (changedItems.length > 0) {
        const written = uiDb.upsertSessions(changedItems, { pruneIds: false });
        if (written > 0) didDbWrite = true;
      }
      if (removedIds.length > 0) {
        const deleted = uiDb.deleteSessions(removedIds);
        if (deleted > 0) didDbWrite = true;
      }
      const changed = didDbWrite;
      if (didDbWrite && Date.now() - lastWalMaintenanceAt >= WAL_CHECKPOINT_INTERVAL_MS) {
        lastWalMaintenanceAt = Date.now();
        try {
          uiDb.pruneCache?.();
          uiDb.checkpoint?.({ mode: "TRUNCATE", onlyIfDirty: true });
        } catch {}
      }
      for (let i = 0; i < sortedList.length; i += 1) {
        if (annotated[i]) {
          sortedList[i].projectKey = annotated[i].projectKey;
          sortedList[i].projectPath = annotated[i].projectPath;
          if (annotated[i].projectName) sortedList[i].projectName = annotated[i].projectName;
          if (annotated[i].isWorktree) sortedList[i].isWorktree = true;
          if (annotated[i].worktreeName) sortedList[i].worktreeName = annotated[i].worktreeName;
        }
      }
      snapshotCache = {
        at: Date.now(),
        stale: false,
        disabledSig,
        disabledSet,
        probes,
        probeMap,
        registered,
        byKey,
        sortedList,
        collabCtx,
        truncatedEngines,
        changedDuringSync: changed,
      };
      return snapshotCache;
    }

    snapshotCache = {
      at: Date.now(),
      stale: false,
      disabledSig,
      disabledSet,
      probes,
      probeMap,
      registered,
      byKey,
      sortedList,
      collabCtx,
      truncatedEngines,
      changedDuringSync: true,
    };
    return snapshotCache;
  }

  function scanDiskSessionsSnapshot({ forceProjects = false } = {}) {
    const { disabledSig, disabledSet } = resolveDisabledSpec();
    const { probes, probeMap } = resolveProbesForSync(disabledSet, { reuseCached: false });
    const registered = agentHub.store.listRegistered({});

    const engineBuckets = [
      ["antigravity", disabledSet.has("antigravity") ? [] : scanAntigravitySessions(homeDir, "")],
      ["codex", disabledSet.has("codex") ? [] : scanCodexSessions(homeDir, "")],
      ["claude", disabledSet.has("claude") ? [] : scanClaudeSessions(homeDir, "")],
      ["dsh", disabledSet.has("dsh") ? [] : scanDshSessions(homeDir, "")],
      ["opencode", disabledSet.has("opencode") ? [] : scanOpenCodeSessions(homeDir, "", { env: agentHub?.env })],
      ["zcode", disabledSet.has("zcode") ? [] : scanZCodeSessions(homeDir, "")],
      ["workbuddy", disabledSet.has("workbuddy") ? [] : scanWorkBuddySessions(homeDir)],
      ["gemini", disabledSet.has("gemini") ? [] : scanGeminiSessions(homeDir)],
      ["cursor", disabledSet.has("cursor") ? [] : scanCursorSessions(homeDir, "", { env: agentHub?.env })],
      ["accio", disabledSet.has("accio") ? [] : scanAccioSessions(homeDir, "")],
      ["factory-droid", disabledSet.has("factory-droid") ? [] : scanFactorySessions(homeDir, "")],
      ["hermes", disabledSet.has("hermes") ? [] : scanHermesSessions(homeDir, "")],
      ["openclaw", disabledSet.has("openclaw") ? [] : scanOpenClawSessions(homeDir, "", { env: agentHub?.env })],
      ["moonclaw", disabledSet.has("moonclaw") ? [] : scanMoonClawSessions(homeDir, "", { env: agentHub?.env })],
      ["qoder", disabledSet.has("qoder") ? [] : scanQoderSessions(homeDir, "")],
      ["copaw", disabledSet.has("copaw") ? [] : scanCoPawSessions(homeDir, "")],
    ];
    const coveredBucketEngines = new Set(engineBuckets.map(([eng]) => eng));
    try {
      const ecoAgents = getCachedEcoAgents({ force: forceProjects });
      for (const ag of ecoAgents) {
        if (!ag?.engine || coveredBucketEngines.has(ag.engine) || disabledSet.has(ag.engine)) continue;
        coveredBucketEngines.add(ag.engine);
        const list = scanClawShellAndDesktopSessions(homeDir, ag.engine, { env: agentHub?.env });
        if (list.length > 0) engineBuckets.push([ag.engine, list]);
      }
    } catch {}

    return commitScannedEngineBuckets({
      engineBuckets,
      disabledSig,
      disabledSet,
      probes,
      probeMap,
      registered,
      forceProjects,
    });
  }

  let bgWorkerSeq = 0;
  let bgWorkerPendingCtx = null;

  function ensurePersistentBgWorker() {
    if (bgWorker) return bgWorker;
    const w = new Worker(SNAPSHOT_WORKER_URL, {
      workerData: { persistent: true },
    });
    w.unref?.();
    bgWorker = w;

    const finishActiveSync = () => {
      bgWorkerPendingCtx = null;
      bgSyncRunning = false;
      lastBgSyncFinishedAt = Date.now();
      if (bgSyncPending && !isClosed()) {
        const nextForceProjects = bgSyncPendingForceProjects;
        bgSyncPending = false;
        bgSyncPendingForceProjects = false;
        scheduleBackgroundSync({ forceProjects: nextForceProjects });
      }
    };

    w.on("message", (msg) => {
      const ctx = bgWorkerPendingCtx;
      if (!ctx || (msg?.seq && msg.seq !== ctx.seq)) return;
      if (isClosed() || !msg || !msg.ok || !Array.isArray(msg.engineBuckets)) {
        finishActiveSync();
        return;
      }
      try {
        if (Array.isArray(msg.ecoAgents)) {
          ecoCache = { at: Date.now(), agents: msg.ecoAgents };
        }
        const { probes, probeMap } = resolveProbesForSync(ctx.disabledSet, { reuseCached: true });
        const registered = agentHub.store.listRegistered({});
        const res = commitScannedEngineBuckets({
          engineBuckets: msg.engineBuckets,
          disabledSig: ctx.disabledSig,
          disabledSet: ctx.disabledSet,
          probes,
          probeMap,
          registered,
          projectsOverride: Array.isArray(msg.projectsRaw) ? msg.projectsRaw : null,
          forceProjects: false,
        });
        if (res?.changedDuringSync) {
          events.emit("change", { type: "sessions_updated", source: "background_sync", time: new Date().toISOString() });
        }
      } catch {
      } finally {
        finishActiveSync();
      }
    });

    const handleWorkerDown = () => {
      if (bgWorker === w) bgWorker = null;
      if (bgWorkerPendingCtx) finishActiveSync();
    };
    w.on("error", handleWorkerDown);
    w.on("exit", handleWorkerDown);
    return w;
  }

  function runBackgroundSyncWorker({ forceProjects = false } = {}) {
    if (isClosed() || !uiDb || bgSyncRunning) return;
    bgSyncRunning = true;
    const { disabledList, disabledSig, disabledSet } = resolveDisabledSpec();
    const roots = Array.isArray(config.state.allowedRoots) ? config.state.allowedRoots : [];
    const rootsSig = roots.join("|");
    const needProjects =
      forceProjects ||
      !projectsCache ||
      projectsCache.rootsSig !== rootsSig ||
      Date.now() - projectsCache.at >= Math.floor(PROJECTS_CACHE_TTL_MS * 0.75);
    const cachedEcoAgents =
      !forceProjects && ecoCache && Date.now() - ecoCache.at < Math.floor(ECO_CACHE_TTL_MS * 0.75) ? ecoCache.agents : null;

    let w = null;
    try {
      w = ensurePersistentBgWorker();
      const seq = ++bgWorkerSeq;
      bgWorkerPendingCtx = { seq, disabledSig, disabledSet };
      w.postMessage({
        seq,
        homeDir,
        env: pickSerializableEnv(agentHub?.env || process.env),
        disabledList,
        allowedRoots: roots,
        registryDir: agentHub.store?.baseDir || "",
        includeProjects: needProjects,
        cachedEcoAgents,
      });
    } catch {
      if (bgWorker === w) bgWorker = null;
      bgWorkerPendingCtx = null;
      bgSyncRunning = false;
      try {
        const res = scanDiskSessionsSnapshot({ forceProjects });
        lastBgSyncFinishedAt = Date.now();
        if (res?.changedDuringSync) {
          events.emit("change", { type: "sessions_updated", source: "background_sync", time: new Date().toISOString() });
        }
      } catch {}
    }
  }

  function scheduleBackgroundSync({ forceProjects = false, immediate = false } = {}) {
    if (isClosed() || !uiDb) return;
    if (bgSyncRunning) {
      bgSyncPending = true;
      if (forceProjects) bgSyncPendingForceProjects = true;
      return;
    }
    if (bgSyncTimer) {
      if (forceProjects) bgSyncPendingForceProjects = true;
      return;
    }
    const sinceLast = lastBgSyncFinishedAt > 0 ? Date.now() - lastBgSyncFinishedAt : Infinity;
    const delay = immediate ? 15 : Math.max(15, BG_SYNC_MIN_GAP_MS - sinceLast);
    bgSyncTimer = setTimeout(() => {
      bgSyncTimer = null;
      const runForceProjects = forceProjects || bgSyncPendingForceProjects;
      bgSyncPendingForceProjects = false;
      if (isClosed() || bgSyncRunning) return;
      if (canUseWorkerThread()) {
        runBackgroundSyncWorker({ forceProjects: runForceProjects });
        return;
      }
      bgSyncRunning = true;
      try {
        const res = scanDiskSessionsSnapshot({ forceProjects: runForceProjects });
        lastBgSyncFinishedAt = Date.now();
        if (res?.changedDuringSync) {
          events.emit("change", { type: "sessions_updated", source: "background_sync", time: new Date().toISOString() });
        }
      } catch {
      } finally {
        bgSyncRunning = false;
      }
    }, delay);
    bgSyncTimer.unref?.();
  }

  function syncKnownAcpOverlay(byKey, disabledSet, probeMap, registered) {
    const knownAcpList = (agentHub.acpManager?.listKnownSessions?.() || []).filter(
      (s) => !disabledSet.has(String(s.engine || "").toLowerCase())
    );
    if (knownAcpList.length === 0) return [];
    attachReplyCapabilities(knownAcpList, probeMap, registered);
    const updated = [];
    for (const ks of knownAcpList) {
      if (!ks?.id) continue;
      const ksStatus = normalizeKnownAcpSessionStatus(ks.status);
      const cur = byKey.get(ks.id);
      if (cur) {
        cur.status = ksStatus;
        cur.transport = ks.transport || cur.transport;
        cur.acpSupported = true;
        if (ksStatus !== "waiting") cur.pendingPermission = null;
        updated.push(cur);
      } else {
        const created = { ...ks, status: ksStatus };
        byKey.set(ks.id, created);
        updated.push(created);
      }
    }
    return updated;
  }

  function invalidateSnapshot({ includeProjects = false } = {}) {
    if (includeProjects) projectsCache = null;
    if (uiDb && snapshotCache && snapshotCache.byKey) {
      try {
        const acpTouched = syncKnownAcpOverlay(
          snapshotCache.byKey,
          snapshotCache.disabledSet || new Set(),
          snapshotCache.probeMap,
          snapshotCache.registered || []
        );
        const taskTouched = applyTasksOverlay(snapshotCache.byKey, snapshotCache.probeMap);
        const touchedMap = new Map();
        for (const item of [...acpTouched, ...taskTouched]) {
          if (item?.id) touchedMap.set(item.id, item);
        }
        const touched = Array.from(touchedMap.values());
        const pruned = pruneEmptyVirtualShells(snapshotCache.byKey);
        if (touched.length > 0 || pruned.length > 0) {
          const sortedList = Array.from(snapshotCache.byKey.values()).sort((a, b) => {
            if (a.status === "running" && b.status !== "running") return -1;
            if (b.status === "running" && a.status !== "running") return 1;
            return (b.mtimeMs || 0) - (a.mtimeMs || 0);
          });
          snapshotCache.sortedList = sortedList;
          if (touched.length > 0) {
            const projs = projectsCache?.projects || [];
            uiDb.upsertSessions(annotateSessionsWithProjects(touched, projs), { pruneIds: false });
          }
          if (pruned.length > 0) {
            uiDb.deleteSessions?.(pruned);
          }
        }
      } catch {}
      snapshotCache.stale = true;
      scheduleBackgroundSync({ forceProjects: includeProjects, immediate: true });
      return;
    }
    snapshotCache = null;
  }

  function getSnapshot({ force = false } = {}) {
    const { disabledSig, disabledSet } = resolveDisabledSpec();
    const now = Date.now();

    if (!force && snapshotCache && snapshotCache.disabledSig === disabledSig) {
      for (const [id, session] of snapshotCache.byKey.entries()) {
        session.queuedCount = (followUpQueues.get(id) || []).length;
      }
      const ttl = uiDb ? SNAPSHOT_FRESH_TTL_MS : SNAPSHOT_INMEM_TTL_MS;
      const isFresh = !snapshotCache.stale && now - snapshotCache.at < ttl;
      if (isFresh) {
        return snapshotCache;
      }
      if (uiDb) {
        // Stale-while-revalidate: serve immediately (< 1ms) and refresh off-thread in background.
        try {
          syncKnownAcpOverlay(
            snapshotCache.byKey,
            disabledSet,
            snapshotCache.probeMap,
            snapshotCache.registered || []
          );
          applyTasksOverlay(snapshotCache.byKey, snapshotCache.probeMap);
        } catch {}
        scheduleBackgroundSync({ forceProjects: false });
        return snapshotCache;
      }
    }

    if (!force && !snapshotCache && uiDb && uiDb.countSessions() > 0) {
      const { probes, probeMap } = resolveProbesForSync(disabledSet, { reuseCached: false });
      const registered = agentHub.store.listRegistered({});
      const cachedRows = uiDb.getAllSessions().filter((s) => !disabledSet.has(String(s.engine || "").toLowerCase()));

      attachReplyCapabilities(cachedRows, probeMap, registered);
      const byKey = new Map();
      const staleCachedIds = [];
      for (const s of cachedRows) {
        if (!s?.id || byKey.has(s.id)) continue;
        if (!hasSessionDiskBacking(s) && !isActiveTaskStatus(s.status)) {
          staleCachedIds.push(s.id);
          continue;
        }
        byKey.set(s.id, s);
      }
      const knownAcpList = (agentHub.acpManager?.listKnownSessions?.() || []).filter(
        (s) => !disabledSet.has(String(s.engine || "").toLowerCase())
      );
      if (knownAcpList.length > 0) {
        attachReplyCapabilities(knownAcpList, probeMap, registered);
        for (const ks of knownAcpList) {
          if (!ks?.id) continue;
          const ksStatus = normalizeKnownAcpSessionStatus(ks.status);
          const cur = byKey.get(ks.id);
          if (cur) {
            cur.status = ksStatus;
            cur.transport = ks.transport || cur.transport;
            cur.acpSupported = true;
            if (ksStatus !== "waiting") cur.pendingPermission = null;
          } else {
            byKey.set(ks.id, { ...ks, status: ksStatus });
          }
        }
      }
      const touchedTasks = applyTasksOverlay(byKey, probeMap);
      const prunedOverlayIds = pruneEmptyVirtualShells(byKey);
      const allPrunedIds = [...staleCachedIds, ...prunedOverlayIds];
      const sortedList = Array.from(byKey.values()).sort((a, b) => {
        if (a.status === "running" && b.status !== "running") return -1;
        if (b.status === "running" && a.status !== "running") return 1;
        return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      });
      const collabCtx = applyCollabSummariesToList(sortedList, registered);
      if (allPrunedIds.length > 0) {
        uiDb.deleteSessions?.(allPrunedIds);
      }
      if (touchedTasks.length > 0) {
        const projectsForTouched = getCachedProjects(cachedRows);
        uiDb.upsertSessions(annotateSessionsWithProjects(touchedTasks, projectsForTouched), { pruneIds: false });
      }
      snapshotCache = {
        at: Date.now(),
        stale: false,
        disabledSig,
        disabledSet,
        probes,
        probeMap,
        registered,
        byKey,
        sortedList,
        collabCtx,
        fromColdCache: true,
      };
      scheduleBackgroundSync({ immediate: true });
      return snapshotCache;
    }

    return scanDiskSessionsSnapshot({ forceProjects: force });
  }

  function hasSnapshotCache() {
    return Boolean(snapshotCache);
  }

  function hasActiveSessions() {
    if (!snapshotCache) {
      for (const t of agentHub.store.listTasks({ limit: 40 })) {
        if (t.status === "working" || t.status === "input_required") return true;
      }
      return false;
    }
    return Boolean(snapshotCache.sortedList?.some((s) => s.status === "running" || s.status === "waiting"));
  }

  function stopBackgroundSync() {
    bgSyncPending = false;
    bgSyncPendingForceProjects = false;
    if (bgSyncTimer) {
      clearTimeout(bgSyncTimer);
      bgSyncTimer = null;
    }
    if (bgWorker) {
      const w = bgWorker;
      bgWorker = null;
      bgSyncRunning = false;
      try {
        void w.terminate();
      } catch {}
    }
  }

  function getCachedSnapshot() {
    return snapshotCache;
  }

  return {
    invalidateSnapshot,
    getCachedProjects,
    getSnapshot,
    getCachedSnapshot,
    scheduleBackgroundSync,
    hasSnapshotCache,
    hasActiveSessions,
    stopBackgroundSync,
  };
}
