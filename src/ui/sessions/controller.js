import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { getEngineModelCatalog, getEngineModelCatalogSync, normalizeEffortToken } from "../../agents/model-catalog.js";
import { isPlaceholderModelName } from "../copy.js";
import { isPidAlive, killProcessTree } from "../../agents/process-utils.js";
import { normalizeProjectPathKey } from "../../agents/projects.js";
import { createQuotaService } from "../engine-quota.js";
import { hydrateDshEntryIfNeeded, paginateSessionsIndex } from "../session-index.js";
import { createStepDetailStore } from "../step-details.js";
import { openUiDb } from "../ui-db.js";
import {
  attachReplyCapabilities,
  formatEngineViews,
  normalizeSessionLookupId,
  resolveSessionStopCapability,
  resolveSourceFingerprint,
  stripInternalSession,
} from "./controller-helpers.js";
import { createDetailLoader } from "./detail-loader.js";
import {
  buildAcpHandoffPromptBlocks,
  createHandoffSnapshot,
  createInMemorySessionChainsRepository,
  formatNativeShortcutPrompt,
  readHandoffSnapshot,
  resolveDefaultHandoffDir,
  stripLeadingHandoffShortcut,
  supportsProtocolContextHook,
} from "../handoff.js";
import { summarizeTitle } from "./io-cache.js";
import { createSnapshotStore } from "./snapshot-store.js";
import { createTurnIndexer } from "./turn-indexer.js";

export function createSessionController({
  config,
  agentHub,
  homeDir = os.homedir(),
  dbPath,
  env = process.env,
  fetchFn,
  enableTurnIndexer = true,
  hasActiveConsumers = null,
} = {}) {
  const events = new EventEmitter();
  events.setMaxListeners(50);

  const resolvedDbPath =
    dbPath !== undefined
      ? dbPath
      : process.env.LOCALMCP_UI_DB_PATH !== undefined
      ? process.env.LOCALMCP_UI_DB_PATH
      : path.join(homeDir, ".local-mcp", "ui-cache.sqlite");
  const uiDb = resolvedDbPath ? openUiDb(resolvedDbPath) : null;
  const sessionChains = uiDb?.chains || createInMemorySessionChainsRepository();
  const handoffDir = resolveDefaultHandoffDir(homeDir);
  const stepDetailStore = createStepDetailStore({ dbPath: resolvedDbPath });
  const customTitlesPath = resolvedDbPath ? path.join(path.dirname(resolvedDbPath), "session-titles.json") : "";
  const customTitles = new Map();
  if (customTitlesPath && existsSync(customTitlesPath)) {
    try {
      const parsed = JSON.parse(readFileSync(customTitlesPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const clean = String(v || "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
          if (k && clean) customTitles.set(k, clean);
        }
      }
    } catch {
      // ignore corrupted custom titles file
    }
  }

  const sessionPrefsPath = resolvedDbPath ? path.join(path.dirname(resolvedDbPath), "session-prefs.json") : "";
  const pinnedSessions = new Map();
  const archivedSessions = new Map();
  if (sessionPrefsPath && existsSync(sessionPrefsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(sessionPrefsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.pinned && typeof parsed.pinned === "object") {
          for (const [k, v] of Object.entries(parsed.pinned)) {
            const ts = Number(v) || 0;
            if (k && ts > 0) pinnedSessions.set(k, ts);
          }
        }
        if (parsed.archived && typeof parsed.archived === "object") {
          for (const [k, v] of Object.entries(parsed.archived)) {
            const ts = Number(v) || 0;
            if (k && ts > 0) archivedSessions.set(k, ts);
          }
        }
      }
    } catch {
      // ignore corrupted session prefs file
    }
  }

  function persistCustomTitles() {
    if (!customTitlesPath) return;
    try {
      mkdirSync(path.dirname(customTitlesPath), { recursive: true });
      const obj = Object.fromEntries(customTitles.entries());
      writeFileSync(customTitlesPath, JSON.stringify(obj, null, 2), "utf8");
    } catch {
      // non-fatal persistence error
    }
  }

  function persistSessionPrefs() {
    if (!sessionPrefsPath) return;
    try {
      mkdirSync(path.dirname(sessionPrefsPath), { recursive: true });
      const obj = {
        pinned: Object.fromEntries(pinnedSessions.entries()),
        archived: Object.fromEntries(archivedSessions.entries()),
      };
      writeFileSync(sessionPrefsPath, JSON.stringify(obj, null, 2), "utf8");
    } catch {
      // non-fatal persistence error
    }
  }

  function applyCustomTitle(session) {
    if (!session || !session.id) return session;
    const custom = customTitles.get(session.id);
    const pinnedAt = pinnedSessions.get(session.id) || 0;
    const archivedAt = archivedSessions.get(session.id) || 0;
    if (!custom && !pinnedAt && !archivedAt) return session;
    const next = { ...session };
    if (custom) {
      next.originalTitle = session.originalTitle || session.title || "";
      next.title = custom;
      next.hasCustomTitle = true;
    }
    if (pinnedAt > 0) {
      next.pinned = true;
      next.pinnedAt = pinnedAt;
    }
    if (archivedAt > 0) {
      next.archived = true;
      next.archivedAt = archivedAt;
    }
    return next;
  }

  function renameSession(id, rawTitle) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    const cleanTitle = String(rawTitle ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
    if (cleanTitle) {
      customTitles.set(cleanId, cleanTitle);
    } else {
      customTitles.delete(cleanId);
    }
    persistCustomTitles();
    const snap = snapshotStore.getSnapshot();
    const existing = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    const originalTitle = existing?.originalTitle || existing?.title || "";
    const effectiveTitle = cleanTitle || originalTitle;
    events.emit("change", { kind: "session-renamed", id: cleanId, title: effectiveTitle });
    return {
      ok: true,
      id: cleanId,
      title: effectiveTitle,
      originalTitle,
      hasCustomTitle: Boolean(cleanTitle),
      cleared: !cleanTitle,
    };
  }

  function setSessionPinned(id, rawPinned) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    const nextPinned = Boolean(rawPinned);
    if (nextPinned) {
      pinnedSessions.set(cleanId, Date.now());
      archivedSessions.delete(cleanId);
    } else {
      pinnedSessions.delete(cleanId);
    }
    persistSessionPrefs();
    events.emit("change", { kind: "session-pinned", id: cleanId, pinned: nextPinned });
    return {
      ok: true,
      id: cleanId,
      pinned: nextPinned,
      pinnedAt: pinnedSessions.get(cleanId) || 0,
      archived: archivedSessions.has(cleanId),
    };
  }

  function setSessionArchived(id, rawArchived) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    const nextArchived = Boolean(rawArchived);
    if (nextArchived) {
      archivedSessions.set(cleanId, Date.now());
      pinnedSessions.delete(cleanId);
    } else {
      archivedSessions.delete(cleanId);
    }
    persistSessionPrefs();
    events.emit("change", { kind: "session-archived", id: cleanId, archived: nextArchived });
    return {
      ok: true,
      id: cleanId,
      archived: nextArchived,
      archivedAt: archivedSessions.get(cleanId) || 0,
      pinned: pinnedSessions.has(cleanId),
    };
  }

  // Map<sessionFullId, Array<{ id, prompt, model, effort, mode, createdAt }>>
  const followUpQueues = new Map();
  // Map<engine, string> persisted in-memory permission mode preference for CLI/RPC engines
  const enginePermissionModes = new Map([
    ["claude", "default"],
    ["codex", "on-request"],
    ["gemini", "default"],
  ]);
  // Map<sessionId, { fetchedAt, waiting, running, trajectoryId, stepIndex, pendingPermission, pendingQuestion, sig }>
  const antigravityLiveCache = new Map();
  const antigravityLiveInflight = new Map();
  const ANTIGRAVITY_LIVE_TTL_MS = 1500;
  const ANTIGRAVITY_LIVE_OVERLAY_MAX_AGE_MS = 30_000;

  function extractAntigravitySid(idOrSid) {
    const clean = String(idOrSid || "").trim();
    if (!clean) return "";
    if (clean.startsWith("antigravity:")) return clean.slice("antigravity:".length).trim();
    return clean;
  }

  function isAcpBackedAntigravity(sessionOrSid) {
    if (!sessionOrSid) return false;
    if (typeof sessionOrSid === "object") {
      if (sessionOrSid.transport === "acp") return true;
      if (sessionOrSid.activeTaskId && agentHub?.acpManager?.hasTask?.(sessionOrSid.activeTaskId)) return true;
      if (sessionOrSid.sessionId && agentHub?.acpManager?.hasSession?.(sessionOrSid.sessionId)) return true;
      return false;
    }
    const sid = extractAntigravitySid(sessionOrSid);
    return Boolean(sid && agentHub?.acpManager?.hasSession?.(sid));
  }

  function applyAntigravityLiveOverlay(session) {
    if (!session || session.engine !== "antigravity" || !session.sessionId) return session;
    if (isAcpBackedAntigravity(session)) return session;
    const live = antigravityLiveCache.get(session.sessionId);
    if (!live || Date.now() - live.fetchedAt > ANTIGRAVITY_LIVE_OVERLAY_MAX_AGE_MS) {
      return session;
    }
    const baseVersion = session.version ? `${session.version}|ag:${live.sig}` : undefined;
    if (live.waiting) {
      return {
        ...session,
        status: "waiting",
        canStop: true,
        pendingPermission: live.pendingPermission || session.pendingPermission || null,
        pendingQuestion: live.pendingQuestion || session.pendingQuestion || null,
        ...(baseVersion ? { version: baseVersion } : {}),
      };
    }
    const clearedPerm = session.pendingPermission?.engine === "antigravity" ? null : session.pendingPermission ?? null;
    const clearedQuestion = session.pendingQuestion?.engine === "antigravity" ? null : session.pendingQuestion ?? null;
    if (live.running && session.status !== "running") {
      return {
        ...session,
        status: "running",
        canStop: true,
        pendingPermission: clearedPerm,
        pendingQuestion: null,
        ...(baseVersion ? { version: baseVersion } : {}),
      };
    }
    return {
      ...session,
      pendingPermission: clearedPerm,
      pendingQuestion: session.status === "waiting" ? clearedQuestion : null,
      ...(baseVersion ? { version: baseVersion } : {}),
    };
  }

  async function refreshAntigravityInteraction(idOrSid, { force = false } = {}) {
    if (closed) return null;
    const raw = String(idOrSid || "").trim();
    if (!raw || (raw.includes(":") && !raw.startsWith("antigravity:"))) return null;
    const sid = extractAntigravitySid(raw);
    if (!sid || isAcpBackedAntigravity(sid)) return null;
    const provider = agentHub?.providers?.get?.("antigravity");
    if (!provider || typeof provider.getLiveInteraction !== "function") return null;

    const existing = antigravityLiveCache.get(sid);
    if (!force && existing && Date.now() - existing.fetchedAt < ANTIGRAVITY_LIVE_TTL_MS) {
      return existing;
    }
    if (antigravityLiveInflight.has(sid)) {
      return antigravityLiveInflight.get(sid);
    }

    const promise = Promise.resolve()
      .then(() => provider.getLiveInteraction(sid))
      .then((res) => {
        const waiting = Boolean(res?.waiting);
        const running = Boolean(res?.running);
        const permId = res?.pendingPermission?.requestId || "";
        const qId = res?.pendingQuestion?.requestId || "";
        const sig = `${waiting ? 1 : 0}:${running ? 1 : 0}:${permId}:${qId}`;
        const next = {
          fetchedAt: Date.now(),
          waiting,
          running,
          trajectoryId: String(res?.trajectoryId || ""),
          stepIndex: Number.isInteger(res?.stepIndex) ? res.stepIndex : -1,
          pendingPermission: res?.pendingPermission || null,
          pendingQuestion: res?.pendingQuestion || null,
          sig,
        };
        const prevSig = existing?.sig || "";
        antigravityLiveCache.set(sid, next);
        if (antigravityLiveCache.size > 64) {
          const oldestKey = antigravityLiveCache.keys().next().value;
          if (oldestKey) antigravityLiveCache.delete(oldestKey);
        }
        if (prevSig !== sig) {
          emitChange({ type: "session_live_interaction", sessionId: `antigravity:${sid}` });
        }
        return next;
      })
      .catch(() => existing || null)
      .finally(() => {
        antigravityLiveInflight.delete(sid);
      });

    antigravityLiveInflight.set(sid, promise);
    return promise;
  }

  function shouldAwaitAntigravityInteraction(idOrSid) {
    const raw = String(idOrSid || "").trim();
    if (!raw || (raw.includes(":") && !raw.startsWith("antigravity:"))) return false;
    const sid = extractAntigravitySid(raw);
    if (!sid || isAcpBackedAntigravity(sid)) return false;
    const existingLive = antigravityLiveCache.get(sid);
    if (existingLive && Date.now() - existingLive.fetchedAt < ANTIGRAVITY_LIVE_TTL_MS) {
      return false;
    }
    const snap = snapshotStore.getCachedSnapshot?.();
    const meta = snap?.byKey?.get?.(`antigravity:${sid}`) || uiDb?.getSession?.(`antigravity:${sid}`) || null;
    if (!meta) return true;
    if (meta.status === "running" || meta.status === "waiting" || meta.pendingPermission || meta.pendingQuestion) {
      return true;
    }
    const mtimeMs = Number(meta.sourceMtimeMs || meta.mtimeMs || 0);
    return mtimeMs > 0 && Date.now() - mtimeMs < 120_000;
  }

  const discoveredCollabHints = new Map();
  let draining = false;
  let closed = false;
  let ownsQuotaService = false;
  const taskReconcileCooldown = new Map();
  const taskReconcileInflight = new Set();

  function scheduleTaskInspectReconcile(task, { reason = "", markDone = false, markCancelled = false, markFailed = false, summary = "" } = {}) {
    if (closed || !task?.taskId) return;
    if (markDone || markCancelled || markFailed) {
      const patch = markDone
        ? {
            status: "completed",
            pid: null,
            statusMessage: reason || "Completed from session log",
            result: { summary: summary || "Completed", sessionId: task.sessionId || "" },
          }
        : markFailed
        ? {
            status: "failed",
            pid: null,
            statusMessage: reason || "Background process exited",
            error: { code: -32000, message: reason || "Background process exited." },
          }
        : {
            status: "cancelled",
            pid: null,
            statusMessage: reason || "Superseded by newer session task",
          };
      try {
        agentHub.store.updateTask(task.taskId, patch);
      } catch {}
      return;
    }

    if (typeof agentHub._refreshTask !== "function") return;
    const now = Date.now();
    const lastAt = taskReconcileCooldown.get(task.taskId) || 0;
    if (taskReconcileInflight.has(task.taskId) || now - lastAt < 12_000 || taskReconcileInflight.size >= 3) {
      return;
    }
    taskReconcileCooldown.set(task.taskId, now);
    taskReconcileInflight.add(task.taskId);
    const tmr = setTimeout(() => {
      if (closed) {
        taskReconcileInflight.delete(task.taskId);
        return;
      }
      void Promise.resolve(agentHub._refreshTask(task.taskId))
        .catch(() => {})
        .finally(() => {
          taskReconcileInflight.delete(task.taskId);
        });
    }, 0);
    tmr.unref?.();
  }

  const snapshotStore = createSnapshotStore({
    config,
    agentHub,
    homeDir,
    uiDb,
    followUpQueues,
    discoveredCollabHints,
    events,
    scheduleTaskInspectReconcile,
    isClosed: () => closed,
  });

  const detailLoader = createDetailLoader({
    agentHub,
    homeDir,
    uiDb,
    stepDetailStore,
    followUpQueues,
    discoveredCollabHints,
    snapshotStore,
    scheduleTaskInspectReconcile,
  });

  const turnIndexer = createTurnIndexer({
    uiDb,
    homeDir,
    env,
    isClosed: () => closed,
    enabled: enableTurnIndexer,
  });

  const emitChange = (payload = { type: "sessions_updated" }) => {
    snapshotStore.invalidateSnapshot({
      includeProjects: payload?.type === "projects_updated" || payload?.type === "session_created",
    });
    turnIndexer.schedule();
    events.emit("change", { ...payload, time: new Date().toISOString() });
  };

  const onHubChange = (ev) => {
    emitChange(ev || { type: "sessions_updated" });
  };
  agentHub?.events?.on?.("change", onHubChange);

  function collectAll({
    engineFilter = "",
    engineFilters = null,
    runningOnly = false,
    projectFilter = "",
    projectFilters = null,
    q = "",
    view = "legacy",
    offset = 0,
    limit = 0,
    perProject = 5,
    recentDays = 7,
    ungroupedLimit = 20,
    detailId = "",
    force = false,
  } = {}) {
    const snap = snapshotStore.getSnapshot({ force });
    const projectsRaw = snapshotStore.getCachedProjects(snap.sortedList, { force });
    turnIndexer.schedule();

    const paged =
      uiDb && uiDb.countSessions() > 0
        ? uiDb.querySessions(projectsRaw, {
            engineFilter,
            engineFilters,
            runningOnly,
            projectFilter,
            projectFilters,
            q,
            view,
            offset,
            limit,
            perProject,
            recentDays,
            ungroupedLimit,
          })
        : paginateSessionsIndex(snap.sortedList, projectsRaw, {
            engineFilter,
            engineFilters,
            runningOnly,
            projectFilter,
            projectFilters,
            q,
            view,
            offset,
            limit,
            perProject,
            recentDays,
            ungroupedLimit,
          });

    const sessions = paged.sessions.map((s) => {
      const live = snap.byKey.get(s.id);
      const item = live
        ? {
            ...s,
            status: live.status || s.status,
            queuedCount: (followUpQueues.get(s.id) || []).length,
            canReply: live.canReply,
            canStop: live.canStop,
            ...(live.stopMode ? { stopMode: live.stopMode } : {}),
            ...(typeof live.remoteStopSupported === "boolean"
              ? { remoteStopSupported: live.remoteStopSupported }
              : {}),
            activeTaskId: live.activeTaskId || s.activeTaskId,
            pendingPermission: live.pendingPermission ?? s.pendingPermission ?? null,
            pendingQuestion: (live.status || s.status) === "waiting" ? live.pendingQuestion ?? s.pendingQuestion ?? null : null,
          }
        : {
            ...s,
            queuedCount: (followUpQueues.get(s.id) || []).length,
          };
      if (item.engine === "dsh" && item._dshMeta && !item._dshMeta.hydrated) {
        hydrateDshEntryIfNeeded(item);
      }
      if (detailId && item.id === detailId) {
        const loaded = detailLoader.loadSingleSessionDetail(detailId, snap);
        if (loaded.session) return applyCustomTitle(applyAntigravityLiveOverlay(loaded.session));
      }
      return applyCustomTitle(applyAntigravityLiveOverlay(stripInternalSession(item)));
    });

    const groupCountByKey = new Map();
    for (const g of paged.stats?.projectGroups || []) {
      if (g.key && !g.isUngrouped) groupCountByKey.set(g.key, g.totalCount);
    }
    const projects = projectsRaw.map((p) => {
      const k = normalizeProjectPathKey(p.path);
      const exact = groupCountByKey.get(k);
      return exact !== undefined ? { ...p, sessionCount: exact } : p;
    });

    const stats = snap.truncatedEngines?.length
      ? { ...(paged.stats || {}), truncatedEngines: snap.truncatedEngines }
      : paged.stats;
    return {
      projects,
      sessions,
      engines: formatEngineViews(snap.probes),
      stats,
      ...(snap.truncatedEngines?.length ? { truncatedEngines: snap.truncatedEngines } : {}),
      totalMatching: paged.totalMatching,
      offset: paged.offset,
      hasMore: paged.hasMore,
      nextOffset: paged.nextOffset,
    };
  }

  function resolveSessionTarget(id) {
    const cleanId = normalizeSessionLookupId(id);
    if (!cleanId) return { session: null, engines: [] };
    const snap = snapshotStore.getSnapshot();
    let session = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    if (!session && agentHub?.store?.listTasks) {
      const recentTasks = agentHub.store.listTasks({ limit: 80 });
      const matched = recentTasks.find((t) => {
        if (!t) return false;
        const tKey = String(t.targetAgent || (t.engine && t.sessionId ? `${t.engine}:${t.sessionId}` : "")).trim();
        return tKey === cleanId || (t.engine && t.sessionId && `${t.engine}:${t.sessionId}` === cleanId);
      });
      if (matched) {
        const probeForEngine = snap.probeMap?.get?.(matched.engine);
        session = {
          id: cleanId,
          sessionId: String(matched.sessionId || matched.taskId || "").trim(),
          engine: String(matched.engine || "").trim(),
          cwd: String(matched.cwd || ""),
          transport: String(matched.transport || probeForEngine?.transport || ""),
          status: "ready",
          activeTaskId: "",
          acpSupported: Boolean(probeForEngine?.acpSupported || matched.transport === "acp"),
        };
      }
    }
    if (session) {
      session = { ...session };
      attachReplyCapabilities([session], snap.probeMap, snap.registered);
      session = applyCustomTitle(stripInternalSession(session));
    }
    return { session, engines: formatEngineViews(snap.probes) };
  }

  async function dispatchFollowUpNow(session, prompt, { model = "", effort = "", mode = "" } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入内容");
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }

    const cwd = session.cwd
      ? await config.resolveAllowedPath(session.cwd, { mustExist: true }).catch(() => config.state.allowedRoots[0] || config.state.cwd)
      : config.state.allowedRoots[0] || config.state.cwd;

    const cleanModel = String(model || "").trim();
    const cleanEffort = normalizeEffortToken(effort);
    const cleanMode = String(mode || "").trim();

    if (session.registeredAgentId) {
      const res = await agentHub.dispatchTask({
        target: session.registeredAgentId,
        prompt: cleanPrompt,
        cwd,
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        ...(cleanMode ? { mode: cleanMode } : {}),
        from_agent: "web-ui",
      });
      const t = res?.task || {};
      const stopCap = resolveSessionStopCapability({
        engine: t.engine || session.engine,
        status: "running",
        transport: res?.transport || t.transport || session.transport || "",
        activeTask: t,
        probe: agentHub.providers.get(t.engine || session.engine)?.probe?.() || null,
        hasAlivePid: Boolean(t.pid && isPidAlive(t.pid)),
        isLiveAcp: Boolean(t.taskId && agentHub.acpManager?.hasTask?.(t.taskId)),
      });
      emitChange({ type: "session_dispatched", sessionId: session.id, taskId: t.taskId });
      return {
        ...res,
        ...(t.taskId ? { taskId: t.taskId } : {}),
        stopMode: stopCap.stopMode,
        remoteStopSupported: stopCap.remoteStopSupported,
        canStop: stopCap.canStop,
      };
    }

    const provider = agentHub.providers.get(session.engine);
    const probe = provider?.probe();
    const isAcpSession = Boolean(
      session.transport === "acp" ||
        probe?.transport === "acp" ||
        agentHub.acpManager?.hasSession?.(session.sessionId) ||
        (session.engine === "antigravity" && !probe?.running && probe?.acpSupported)
    );
    if (isAcpSession) {
      const res = await agentHub.dispatchTask({
        target: `${session.engine}:${session.sessionId}`,
        engine: session.engine,
        prompt: cleanPrompt,
        cwd,
        profile: "acp",
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        ...(cleanMode ? { mode: cleanMode } : {}),
        from_agent: "web-ui",
      });
      emitChange({ type: "session_dispatched", sessionId: session.id, taskId: res?.task?.taskId, transport: "acp" });
      return {
        ...res,
        ...(res?.task?.taskId ? { taskId: res.task.taskId } : {}),
        transport: "acp",
        stopMode: "hard",
        remoteStopSupported: true,
        canStop: true,
      };
    }
    if (!provider || !probe?.available || typeof provider.pushMessage !== "function") {
      throw new Error(probe?.nextStep || "当前工具不支持直接继续对话");
    }

    const initialStopCap = resolveSessionStopCapability({
      engine: session.engine,
      status: "running",
      transport: session.transport || probe?.transport || "",
      probe,
    });
    const initialBaselineMtimeMs = Number(session.sourceMtimeMs || session.mtimeMs || 0);
    const task = agentHub.store.createTask({
      engine: session.engine,
      targetAgent: `${session.engine}:${session.sessionId.slice(0, 8)}`,
      fromAgent: "web-ui",
      sessionId: session.sessionId,
      title: summarizeTitle(cleanPrompt, session.title),
      prompt: cleanPrompt,
      cwd,
      remoteStopSupported: initialStopCap.remoteStopSupported,
      dispatchedAtMs: Date.now(),
      ...(initialBaselineMtimeMs > 0 ? { baselineMtimeMs: initialBaselineMtimeMs } : {}),
    });

    const pushRes = await agentHub.pushTask(provider, task, {
      targetId: session.sessionId,
      title: "远程工作台追问",
      message: cleanPrompt,
      cwd,
      model: cleanModel,
      effort: cleanEffort,
      asUser: true,
      taskId: task.taskId,
      store: agentHub.store,
    });
    const latestTask = agentHub.store.getTask?.(task.taskId) || task;
    const effectiveTransport = pushRes?.transport || latestTask.transport || session.transport || probe?.transport || "";
    const finalStopCap = resolveSessionStopCapability({
      engine: session.engine,
      status: "running",
      transport: effectiveTransport,
      activeTask: {
        ...latestTask,
        transport: effectiveTransport,
        ...(typeof pushRes?.remoteStopSupported === "boolean"
          ? { remoteStopSupported: pushRes.remoteStopSupported }
          : {}),
      },
      probe,
      hasAlivePid: Boolean((pushRes?.pid || latestTask.pid) && isPidAlive(pushRes?.pid || latestTask.pid)),
      isLiveAcp: Boolean(agentHub.acpManager?.hasTask?.(task.taskId)),
    });
    if (pushRes?.pid || latestTask.remoteStopSupported !== finalStopCap.remoteStopSupported) {
      agentHub.store.updateTask(task.taskId, {
        ...(pushRes?.pid ? { pid: pushRes.pid } : {}),
        remoteStopSupported: finalStopCap.remoteStopSupported,
      });
    }
    emitChange({
      type: "session_dispatched",
      sessionId: session.id,
      taskId: task.taskId,
      transport: effectiveTransport || undefined,
      foregroundVisible: pushRes?.foregroundVisible,
    });
    return {
      ok: true,
      queued: Boolean(pushRes?.queued),
      taskId: task.taskId,
      stopMode: finalStopCap.stopMode,
      remoteStopSupported: finalStopCap.remoteStopSupported,
      canStop: finalStopCap.canStop,
      ...(effectiveTransport ? { transport: effectiveTransport } : {}),
      ...(typeof pushRes?.foregroundVisible === "boolean" ? { foregroundVisible: pushRes.foregroundVisible } : {}),
    };
  }

  async function drainQueues() {
    if (draining || followUpQueues.size === 0) return;
    draining = true;
    try {
      const snap = snapshotStore.getSnapshot({ force: true });
      for (const [id, queue] of followUpQueues.entries()) {
        if (!queue.length) {
          followUpQueues.delete(id);
          continue;
        }
        const cur = snap.byKey.get(id) || uiDb?.getSession(id);
        if (!cur) {
          followUpQueues.delete(id);
          continue;
        }
        if (cur.status !== "running") {
          const nextItem = queue.shift();
          if (!queue.length) followUpQueues.delete(id);
          try {
            await dispatchFollowUpNow(cur, nextItem.prompt, {
              model: nextItem.model || "",
              effort: nextItem.effort || "",
              mode: nextItem.mode || "",
            });
          } catch {
            // Leave remaining items untouched if dispatch fails
          }
        }
      }
    } finally {
      draining = false;
      if (followUpQueues.size === 0) {
        stopQueueTimer();
      }
    }
  }

  let queueTimer = null;
  function ensureQueueTimer() {
    if (closed || queueTimer || followUpQueues.size === 0) return;
    queueTimer = setInterval(() => {
      void drainQueues();
    }, 2500);
    queueTimer.unref?.();
  }

  function stopQueueTimer() {
    if (queueTimer) {
      clearInterval(queueTimer);
      queueTimer = null;
    }
  }

  async function createProject({
    project = "",
    name = "",
    path: explicitPath = "",
    parent_dir = "",
    git_init = true,
    engines,
  } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const result = await agentHub.manageProject(
      {
        action: "create",
        project,
        name,
        path: explicitPath,
        parent_dir,
        git_init: git_init !== false,
        ...(Array.isArray(engines) ? { engines } : {}),
      },
      { caller: { id: "web-ui" } }
    );
    emitChange({ type: "projects_updated", path: result.project?.path || "" });
    return result;
  }

  async function createNewSession({
    engine,
    project = "",
    cwd = "",
    createProject: shouldCreateProject = false,
    gitInit = true,
    prompt,
    newSession = true,
    model = "",
    effort = "",
    mode = "",
  }) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入任务内容");
    const cleanProj = String(project || "").trim();
    const resolvedCwd =
      cleanProj || shouldCreateProject
        ? undefined
        : await config.resolveAllowedPath(cwd || config.state.allowedRoots[0] || ".", { mustExist: true });
    const cleanEngine = String(engine || "auto").trim();
    const cleanModel = String(model || "").trim();
    const cleanEffort = normalizeEffortToken(effort);
    const cleanMode = String(mode || "").trim() || (enginePermissionModes.get(cleanEngine) || "");
    const res = await agentHub.dispatchTask({
      engine: cleanEngine,
      prompt: cleanPrompt,
      ...(cleanProj ? { project: cleanProj } : {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : cwd ? { cwd } : {}),
      ...(shouldCreateProject ? { create_project: true, git_init: gitInit !== false } : {}),
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      ...(cleanMode ? { mode: cleanMode } : {}),
      new_session: newSession !== false,
      title: summarizeTitle(cleanPrompt, "新建会话"),
      from_agent: "web-ui",
    });
    const task = res.task || {};
    const newId = task.sessionId ? `${task.engine}:${task.sessionId}` : `task:${task.taskId}`;
    emitChange({ type: "session_created", sessionId: newId });
    return { ok: true, sessionKey: newId, task };
  }

  async function sendToSession({
    id,
    prompt,
    model = "",
    effort = "",
    mode = "",
    deliveryMode = "",
    steer = false,
    interrupt = false,
    forceQueue = false,
    rawSegment = false,
  }) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入内容");
    let effectiveId = String(id || "").trim();
    let chainRoutedFrom = "";
    if (!rawSegment && effectiveId && sessionChains) {
      const chain = sessionChains.getChainForSession(effectiveId);
      if (chain?.tailSessionKey && chain.tailSessionKey !== effectiveId) {
        chainRoutedFrom = effectiveId;
        effectiveId = chain.tailSessionKey;
      }
    }
    const { session, engines } = resolveSessionTarget(effectiveId);
    if (!session) throw new Error("未找到对应会话");
    const effectiveSession = applyAntigravityLiveOverlay(session);
    const resolvedMode = String(mode || "").trim() || (enginePermissionModes.get(effectiveSession.engine) || "");
    const cleanDeliveryMode = String(deliveryMode || "").trim().toLowerCase();
    const wantInterrupt = Boolean(interrupt || cleanDeliveryMode === "interrupt");
    const wantSteer = Boolean(!wantInterrupt && (steer || cleanDeliveryMode === "steer"));
    const wantQueue = Boolean(forceQueue || cleanDeliveryMode === "queue");

    if (wantInterrupt || wantSteer) {
      if (!config.state.allowAgents) {
        throw new Error("电脑端已关闭「智能体调度」权限");
      }
      if (wantInterrupt) {
        followUpQueues.delete(id);
      }
      const cwd = effectiveSession.cwd
        ? await config.resolveAllowedPath(effectiveSession.cwd, { mustExist: true }).catch(() => config.state.allowedRoots[0] || config.state.cwd)
        : config.state.allowedRoots[0] || config.state.cwd;
      const targetStr = effectiveSession.registeredAgentId
        ? effectiveSession.registeredAgentId
        : `${effectiveSession.engine}:${effectiveSession.sessionId}`;
      const res = await agentHub.dispatchTask({
        target: targetStr,
        engine: effectiveSession.engine,
        prompt: cleanPrompt,
        cwd,
        delivery_mode: wantInterrupt ? "interrupt" : "steer",
        interrupt: wantInterrupt,
        ...(String(model || "").trim() ? { model: String(model).trim() } : {}),
        ...(normalizeEffortToken(effort) ? { effort: normalizeEffortToken(effort) } : {}),
        ...(resolvedMode ? { mode: resolvedMode } : {}),
        from_agent: "web-ui",
      });
      const t = res?.task || {};
      const stopCap = resolveSessionStopCapability({
        engine: t.engine || effectiveSession.engine,
        status: res?.queued ? effectiveSession.status : "running",
        transport: res?.transport || t.transport || effectiveSession.transport || "",
        activeTask: t,
        probe: agentHub.providers.get(t.engine || effectiveSession.engine)?.probe?.() || null,
        hasAlivePid: Boolean(t.pid && isPidAlive(t.pid)),
        isLiveAcp: Boolean(t.taskId && agentHub.acpManager?.hasTask?.(t.taskId)),
      });
      emitChange({
        type: res?.queued ? "session_queued" : "session_dispatched",
        sessionId: effectiveSession.id,
        taskId: t.taskId,
        ...(res?.steered ? { steered: true } : {}),
        ...(res?.interrupted ? { interrupted: true } : {}),
      });
      return {
        ...res,
        ...(t.taskId ? { taskId: t.taskId } : {}),
        stopMode: stopCap.stopMode,
        remoteStopSupported: stopCap.remoteStopSupported,
        canStop: stopCap.canStop,
        engine: effectiveSession.engine,
        sessionKey: effectiveId,
        ...(chainRoutedFrom ? { chainRoutedFrom } : {}),
      };
    }

    if (
      !wantQueue &&
      effectiveSession.engine === "antigravity" &&
      effectiveSession.status === "waiting" &&
      effectiveSession.pendingQuestion?.trajectoryId
    ) {
      const pq = effectiveSession.pendingQuestion;
      const questions = Array.isArray(pq.questions) ? pq.questions : [];
      const responses = questions.map((q, idx) => ({
        question: q.question || "",
        options: Array.isArray(q.options) ? q.options : [],
        isMultiSelect: Boolean(q.multiSelect),
        selectedOptionIds: [],
        writeInResponse: idx === 0 ? cleanPrompt : "",
        skipped: idx > 0,
      }));
      const ansRes = await respondToPermission({
        id,
        interactionType: "ask_question",
        trajectoryId: pq.trajectoryId,
        stepIndex: pq.stepIndex,
        responses,
      });
      return { ok: true, answeredQuestion: true, ...ansRes };
    }
    const engineMeta = engines.find((e) => e.engine === effectiveSession.engine);
    const isAcpSession = Boolean(
      effectiveSession.transport === "acp" ||
        engineMeta?.transport === "acp" ||
        agentHub.acpManager?.hasSession?.(effectiveSession.sessionId)
    );
    const supportsLiveConcurrentPush = Boolean(
      isAcpSession || (effectiveSession.engine !== "antigravity" && (engineMeta?.foregroundPush || engineMeta?.queueSupported))
    );

    if (wantQueue || ((effectiveSession.status === "running" || effectiveSession.status === "waiting") && !supportsLiveConcurrentPush)) {
      const list = followUpQueues.get(id) || [];
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        prompt: cleanPrompt,
        model: String(model || "").trim(),
        effort: normalizeEffortToken(effort),
        mode: resolvedMode,
        createdAt: new Date().toISOString(),
      };
      list.push(entry);
      followUpQueues.set(id, list);
      ensureQueueTimer();
      const queuedStopCap = resolveSessionStopCapability({
        engine: session.engine,
        status: session.status,
        transport: session.transport || engineMeta?.transport || "",
        activeTask: session.activeTaskId ? agentHub.store.getTask?.(session.activeTaskId) || null : null,
        probe: engineMeta,
        hasAlivePid: Boolean(session.pid && isPidAlive(session.pid)),
        isLiveAcp: isAcpSession,
        queuedCount: list.length,
      });
      emitChange({ type: "session_queued", sessionId: id });
      return {
        ok: true,
        queued: true,
        queuedCount: list.length,
        stopMode: queuedStopCap.stopMode,
        remoteStopSupported: queuedStopCap.remoteStopSupported,
        canStop: queuedStopCap.canStop,
      };
    }

    const dispatchedRes = await dispatchFollowUpNow(effectiveSession, cleanPrompt, { model, effort, mode: resolvedMode });
    return {
      ...dispatchedRes,
      engine: effectiveSession.engine,
      sessionKey: effectiveId,
      ...(chainRoutedFrom ? { chainRoutedFrom } : {}),
    };
  }

  function clearQueue(id) {
    followUpQueues.delete(id);
    emitChange({ type: "queue_cleared", sessionId: id });
    return { ok: true };
  }

  async function stopSession({ id }) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const clearedQueueCount = (followUpQueues.get(id) || []).length;
    followUpQueues.delete(id);
    const { session } = resolveSessionTarget(id);
    if (!session) throw new Error("未找到对应会话");

    if (session.activeTaskId) {
      const res = await agentHub.getOrUpdateResult({
        task_id: session.activeTaskId,
        action: "cancel",
        message: "Stopped from Web UI",
      });
      const remoteStopSupported = Boolean(res?.remoteStopSupported || res?.processKilled);
      const stopped = Boolean(res?.processKilled || (remoteStopSupported && res?.task?.status === "cancelled"));
      const stopMode = stopped || remoteStopSupported ? "hard" : clearedQueueCount > 0 ? "queue_only" : "unsupported";
      if (stopped || clearedQueueCount > 0) {
        emitChange({ type: stopped ? "session_stopped" : "queue_cleared", sessionId: id });
      }
      return {
        ok: true,
        stopped,
        stopMode,
        remoteStopSupported,
        clearedQueueCount,
        detail: res.task?.statusMessage || "",
      };
    }

    if (session.pid && isPidAlive(session.pid)) {
      const killed = await killProcessTree(session.pid);
      emitChange({ type: "session_stopped", sessionId: id });
      return {
        ok: true,
        stopped: killed,
        stopMode: "hard",
        remoteStopSupported: true,
        clearedQueueCount,
      };
    }

    const provider = agentHub?.providers?.get?.(session.engine);
    if (provider && typeof provider.cancel === "function" && session.sessionId) {
      const cancelTask = {
        sessionId: session.sessionId,
        engine: session.engine,
        ...(session.transport
          ? { transport: session.transport }
          : session.engine === "dsh"
          ? { transport: "dsh_http" }
          : {}),
      };
      const cancelRes = await provider.cancel(cancelTask, "Stopped from Web UI");
      const stopped = Boolean(cancelRes?.processKilled || cancelRes?.cancelled || cancelRes?.stopped);
      const remoteStopSupported =
        cancelRes?.remoteStopSupported !== undefined ? Boolean(cancelRes.remoteStopSupported) : stopped;
      const stopMode =
        stopped || remoteStopSupported ? "hard" : clearedQueueCount > 0 ? "queue_only" : "unsupported";
      if (stopped || clearedQueueCount > 0) {
        emitChange({ type: stopped ? "session_stopped" : "queue_cleared", sessionId: id });
      }
      return {
        ok: true,
        stopped,
        stopMode,
        remoteStopSupported,
        clearedQueueCount,
        ...(cancelRes?.transport ? { transport: cancelRes.transport } : {}),
      };
    }

    if (clearedQueueCount > 0) {
      emitChange({ type: "queue_cleared", sessionId: id });
    }
    return {
      ok: true,
      stopped: false,
      stopMode: clearedQueueCount > 0 ? "queue_only" : "unsupported",
      remoteStopSupported: false,
      clearedQueueCount,
    };
  }

  async function respondToPermission({
    id = "",
    taskId = "",
    requestId = "",
    optionId = "",
    allow,
    cancelled = false,
    interactionType = "",
    trajectoryId = "",
    stepIndex,
    scope = "",
    userDenyInstruction = "",
    absolutePathUri = "",
    proposedCommandLine = "",
    responses = null,
  } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    let resolvedTaskId = String(taskId || "").trim();
    let resolvedSessionId = "";
    let resolvedEngine = "";
    let foundSession = null;
    if (id) {
      const { session: found } = resolveSessionTarget(id);
      if (found) {
        foundSession = found;
        if (!resolvedTaskId && found.activeTaskId) resolvedTaskId = found.activeTaskId;
        if (found.sessionId) resolvedSessionId = found.sessionId;
        if (found.engine) resolvedEngine = found.engine;
      } else if (String(id).startsWith("antigravity:")) {
        resolvedEngine = "antigravity";
        resolvedSessionId = extractAntigravitySid(id);
      }
    }

    const isAcpTarget = Boolean(
      !interactionType &&
        !trajectoryId &&
        ((resolvedTaskId && agentHub.acpManager?.hasTask?.(resolvedTaskId)) ||
          (resolvedSessionId && agentHub.acpManager?.hasSession?.(resolvedSessionId)) ||
          foundSession?.transport === "acp")
    );

    if (resolvedEngine === "antigravity" && !isAcpTarget) {
      const provider = agentHub?.providers?.get?.("antigravity");
      if (!provider || typeof provider.respondToInteraction !== "function") {
        throw new Error("当前 Antigravity 适配器不支持远程交互审批");
      }
      const res = await provider.respondToInteraction({
        sessionId: resolvedSessionId,
        trajectoryId,
        stepIndex,
        interactionType,
        optionId,
        allow,
        scope,
        cancelled: Boolean(cancelled),
        userDenyInstruction,
        absolutePathUri,
        proposedCommandLine,
        responses,
      });
      if (!res?.ok) {
        throw new Error(res?.error || "未找到待审批的 Antigravity 交互请求");
      }
      antigravityLiveCache.delete(resolvedSessionId);
      emitChange({
        type: "session_permission_resolved",
        sessionId: id || `antigravity:${resolvedSessionId}`,
        taskId: resolvedTaskId,
      });
      const refreshTimer = setTimeout(() => {
        void refreshAntigravityInteraction(resolvedSessionId, { force: true });
      }, 450);
      refreshTimer.unref?.();
      return res;
    }

    if (resolvedEngine === "claude" && String(interactionType || "").trim() === "plan_approval") {
      const approved = !cancelled && (typeof allow === "boolean" ? allow : optionId !== "deny");
      const denyText = String(userDenyInstruction || "").trim();
      const followText = approved
        ? "Approve the plan and proceed with implementation."
        : denyText || "Please revise the plan before implementing.";
      const sent = await dispatchFollowUpNow(foundSession || { id, engine: "claude", sessionId: resolvedSessionId }, followText, {
        mode: approved ? "acceptEdits" : "plan",
      });
      emitChange({ type: "session_permission_resolved", sessionId: id || resolvedSessionId, taskId: sent?.taskId || resolvedTaskId });
      return { ok: true, engine: "claude", approved, ...sent };
    }

    if (resolvedEngine === "dsh" && !isAcpTarget) {
      const approved = !cancelled && (typeof allow === "boolean" ? allow : optionId !== "deny");
      const denyText = String(userDenyInstruction || "").trim();
      const followText = approved ? "Yes, proceed." : denyText || "No, do not proceed.";
      const sent = await dispatchFollowUpNow(foundSession || { id, engine: "dsh", sessionId: resolvedSessionId }, followText, {});
      emitChange({ type: "session_permission_resolved", sessionId: id || resolvedSessionId, taskId: sent?.taskId || resolvedTaskId });
      return { ok: true, engine: "dsh", approved, ...sent };
    }

    const res = await agentHub.respondToAcpPermission({
      taskId: resolvedTaskId,
      sessionId: resolvedSessionId,
      requestId,
      optionId,
      allow,
      cancelled: Boolean(cancelled),
      responses,
    });
    if (!res.ok) {
      throw new Error(res.error || "未找到待审批的 ACP 权限请求");
    }
    emitChange({ type: "session_permission_resolved", sessionId: id || resolvedSessionId, taskId: res.taskId });
    return res;
  }

  async function getPermissionMode({ id = "", engine = "" } = {}) {
    let resolvedEngine = String(engine || "").trim().toLowerCase();
    let resolvedSessionId = "";
    let isAcp = false;
    if (id) {
      const { session: found } = resolveSessionTarget(id);
      if (found) {
        resolvedEngine = resolvedEngine || String(found.engine || "").trim().toLowerCase();
        resolvedSessionId = String(found.sessionId || "").trim();
        isAcp = Boolean(found.transport === "acp" || (resolvedSessionId && agentHub.acpManager?.hasSession?.(resolvedSessionId)));
      } else if (id.includes(":")) {
        const idx = id.indexOf(":");
        resolvedEngine = resolvedEngine || id.slice(0, idx).trim().toLowerCase();
        resolvedSessionId = id.slice(idx + 1).trim();
        isAcp = Boolean(resolvedSessionId && agentHub.acpManager?.hasSession?.(resolvedSessionId));
      }
    }

    if (isAcp && resolvedSessionId && typeof agentHub.acpManager?.getSessionModes === "function") {
      const acpModes = agentHub.acpManager.getSessionModes(resolvedSessionId);
      if (acpModes && Array.isArray(acpModes.availableModes) && acpModes.availableModes.length > 0) {
        return {
          available: true,
          engine: resolvedEngine || "acp",
          transport: "acp",
          live: true,
          mode: acpModes.currentModeId || "",
          options: acpModes.availableModes.map((m) => ({
            id: String(m.id || m.modeId || ""),
            label: String(m.name || m.label || m.id || ""),
          })).filter((o) => o.id),
        };
      }
    }

    if (resolvedEngine === "antigravity" && !isAcp) {
      const ag = await getAntigravityPermissionSettings();
      return {
        available: Boolean(ag.available),
        engine: "antigravity",
        live: true,
        mode: ag.preset || "",
        options: [
          { id: "request_review", labelKey: "agPermRequestReview", label: "Request Review" },
          { id: "default", labelKey: "agPermDefault", label: "Default" },
          { id: "auto", labelKey: "agPermAuto", label: "Auto" },
          { id: "turbo", labelKey: "agPermTurbo", label: "Turbo" },
        ],
      };
    }

    if (resolvedEngine === "claude") {
      return {
        available: true,
        engine: "claude",
        live: false,
        mode: enginePermissionModes.get("claude") || "default",
        options: [
          { id: "default", labelKey: "permModeDefault", label: "Default" },
          { id: "acceptEdits", labelKey: "permModeAcceptEdits", label: "Accept Edits" },
          { id: "plan", labelKey: "permModePlan", label: "Plan" },
          { id: "bypassPermissions", labelKey: "permModeBypass", label: "Bypass (YOLO)" },
        ],
      };
    }

    if (resolvedEngine === "codex") {
      return {
        available: true,
        engine: "codex",
        live: false,
        mode: enginePermissionModes.get("codex") || "on-request",
        options: [
          { id: "untrusted", labelKey: "permModeUntrusted", label: "Suggest" },
          { id: "on-request", labelKey: "permModeOnRequest", label: "On Request" },
          { id: "on-failure", labelKey: "permModeOnFailure", label: "Auto Edit" },
          { id: "never", labelKey: "permModeNever", label: "Full Auto" },
        ],
      };
    }

    if (resolvedEngine === "gemini") {
      return {
        available: true,
        engine: "gemini",
        live: false,
        mode: enginePermissionModes.get("gemini") || "default",
        options: [
          { id: "default", labelKey: "permModeDefault", label: "Default" },
          { id: "auto_edit", labelKey: "permModeAcceptEdits", label: "Auto Edit" },
          { id: "yolo", labelKey: "permModeBypass", label: "YOLO" },
        ],
      };
    }

    return {
      available: false,
      engine: resolvedEngine,
      live: false,
      mode: "",
      options: [],
    };
  }

  async function setPermissionMode({ id = "", engine = "", mode = "" } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanMode = String(mode || "").trim();
    if (!cleanMode) throw new Error("Missing permission mode.");

    let resolvedEngine = String(engine || "").trim().toLowerCase();
    let resolvedSessionId = "";
    let isAcp = false;
    if (id) {
      const { session: found } = resolveSessionTarget(id);
      if (found) {
        resolvedEngine = resolvedEngine || String(found.engine || "").trim().toLowerCase();
        resolvedSessionId = String(found.sessionId || "").trim();
        isAcp = Boolean(found.transport === "acp" || (resolvedSessionId && agentHub.acpManager?.hasSession?.(resolvedSessionId)));
      } else if (id.includes(":")) {
        const idx = id.indexOf(":");
        resolvedEngine = resolvedEngine || id.slice(0, idx).trim().toLowerCase();
        resolvedSessionId = id.slice(idx + 1).trim();
        isAcp = Boolean(resolvedSessionId && agentHub.acpManager?.hasSession?.(resolvedSessionId));
      }
    }

    if (isAcp && resolvedSessionId && typeof agentHub.acpManager?.setSessionMode === "function") {
      const acpSet = await agentHub.acpManager.setSessionMode(resolvedSessionId, cleanMode);
      if (acpSet?.ok) {
        emitChange({ type: "session_permission_mode_updated", sessionId: id, engine: resolvedEngine, mode: cleanMode });
        return { ok: true, engine: resolvedEngine || "acp", live: true, mode: cleanMode };
      }
    }

    if (resolvedEngine === "antigravity" && !isAcp) {
      const res = await updateAntigravityPermissionSettings({ preset: cleanMode });
      return { ok: true, engine: "antigravity", live: true, mode: res.preset };
    }

    const allowedByEngine = {
      claude: ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"],
      codex: ["untrusted", "on-request", "on-failure", "never"],
      gemini: ["default", "auto_edit", "yolo"],
    };
    const allowed = allowedByEngine[resolvedEngine];
    if (!allowed || !allowed.includes(cleanMode)) {
      throw new Error(`Unsupported permission mode '${cleanMode}' for engine '${resolvedEngine || "unknown"}'.`);
    }
    enginePermissionModes.set(resolvedEngine, cleanMode);
    emitChange({ type: "session_permission_mode_updated", sessionId: id, engine: resolvedEngine, mode: cleanMode });
    return { ok: true, engine: resolvedEngine, live: false, mode: cleanMode };
  }

  async function getAntigravityPermissionSettings() {
    const provider = agentHub?.providers?.get?.("antigravity");
    if (!provider || typeof provider.getPermissionSettings !== "function") {
      return { available: false, preset: "", presetEnum: "", artifactReviewMode: "", presets: [] };
    }
    return await provider.getPermissionSettings();
  }

  async function updateAntigravityPermissionSettings({ preset = "" } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const provider = agentHub?.providers?.get?.("antigravity");
    if (!provider || typeof provider.updatePermissionSettings !== "function") {
      throw new Error("当前 Antigravity 适配器不支持修改权限档位");
    }
    const res = await provider.updatePermissionSettings({ preset });
    emitChange({ type: "antigravity_permissions_updated", preset: res.preset });
    return res;
  }

  function buildQuotaUsageSummaryMap() {
    const hasPersisted = Boolean(uiDb && uiDb.countSessions() > 0);
    const snap = hasPersisted ? snapshotStore.getCachedSnapshot() : snapshotStore.getSnapshot();
    const usageSummaryMap = uiDb ? uiDb.getEngineUsageSummary() : new Map();
    if (!uiDb && snap?.sortedList) {
      for (const s of snap.sortedList) {
        let acc = usageSummaryMap.get(s.engine);
        if (!acc) {
          acc = {
            engine: s.engine,
            sessionCount: 0,
            sessionsWithUsage: 0,
            latestModel: "",
            latestContextTokens: 0,
            contextWindow: 0,
            totalTokensObserved: 0,
            latestUpdatedAt: s.updatedAt || "",
          };
          usageSummaryMap.set(s.engine, acc);
        }
        acc.sessionCount += 1;
        if (s.usage) {
          acc.sessionsWithUsage += 1;
          if (!acc.latestModel && s.usage.model && !isPlaceholderModelName(s.usage.model)) {
            acc.latestModel = s.usage.model;
          }
          if (!acc.latestContextTokens && s.usage.contextTokens) acc.latestContextTokens = s.usage.contextTokens;
          if (!acc.contextWindow && s.usage.contextWindow) acc.contextWindow = s.usage.contextWindow;
          acc.totalTokensObserved += Number(s.usage.totalTokens || s.usage.contextTokens || 0);
        }
      }
    }
    return { snap, usageSummaryMap };
  }

  function resolveSharedQuotaService() {
    const shouldRefreshQuota = () => {
      if (typeof hasActiveConsumers === "function") {
        return Boolean(hasActiveConsumers() || snapshotStore.hasActiveSessions());
      }
      return true;
    };
    const readCachedCodexUsage = () =>
      snapshotStore.getCachedSnapshot()?.sortedList?.find((s) => s.engine === "codex" && s.usage?.rateLimits)?.usage || null;
    const shared = agentHub?.quotaService;
    if (shared && !fetchFn) {
      shared.setProviders({
        getProbes: () => (typeof agentHub.probeEngines === "function" ? agentHub.probeEngines() : snapshotStore.getSnapshot().probes),
        getUsageSummaryMap: () => buildQuotaUsageSummaryMap().usageSummaryMap,
        getCodexSnapshotUsage: readCachedCodexUsage,
        shouldBackgroundRefresh: shouldRefreshQuota,
      });
      return shared;
    }
    ownsQuotaService = true;
    return createQuotaService({
      homeDir,
      env,
      fetchFn,
      getProbes: () => (agentHub && typeof agentHub.probeEngines === "function" ? agentHub.probeEngines() : snapshotStore.getSnapshot().probes),
      getUsageSummaryMap: () => buildQuotaUsageSummaryMap().usageSummaryMap,
      getCodexSnapshotUsage: readCachedCodexUsage,
      shouldBackgroundRefresh: shouldRefreshQuota,
      autoStart: true,
    });
  }

  const quotaService = resolveSharedQuotaService();

  async function getQuotaOverview({ refresh = false, forceRefresh = false } = {}) {
    return await quotaService.getOverview({ refresh: Boolean(refresh || forceRefresh) });
  }

  function getQuotaCached() {
    return quotaService.getCachedOverview();
  }

  function getEffectiveCatalogEnv() {
    const cfgEnv = config?.state?.defaultModelEnv;
    if (cfgEnv && typeof cfgEnv === "object" && Object.keys(cfgEnv).length > 0) {
      return { ...(env || {}), ...cfgEnv };
    }
    return env;
  }

  function getModelsCatalogSync() {
    const snap = snapshotStore.getSnapshot();
    return getEngineModelCatalogSync({
      homeDir,
      env: getEffectiveCatalogEnv(),
      probes: snap.probes,
      acpManager: agentHub.acpManager,
    });
  }

  async function getModelsCatalog({ refresh = false } = {}) {
    const snap = snapshotStore.getSnapshot();
    return await getEngineModelCatalog({
      homeDir,
      env: getEffectiveCatalogEnv(),
      probes: snap.probes,
      acpManager: agentHub.acpManager,
      force: refresh,
    });
  }

  const statsTimer = setInterval(() => {
    try {
      if (!snapshotStore.hasSnapshotCache()) return;
      if (typeof hasActiveConsumers === "function" && !hasActiveConsumers() && !snapshotStore.hasActiveSessions()) {
        return;
      }
      snapshotStore.scheduleBackgroundSync();
    } catch {}
  }, 15_000);
  statsTimer.unref?.();

  function close() {
    closed = true;
    stopQueueTimer();
    clearInterval(statsTimer);
    if (ownsQuotaService) {
      quotaService.close();
    }
    turnIndexer.stop();
    snapshotStore.stopBackgroundSync();
    stepDetailStore.close();
    agentHub?.events?.off?.("change", onHubChange);
    uiDb?.close?.();
  }

  function searchSessions({ q = "", engine = "", project = "", limit = 20, warmIndex = true } = {}) {
    const cleanQ = String(q || "").trim();
    snapshotStore.getSnapshot();
    if (warmIndex && cleanQ && uiDb) {
      const st = uiDb.getTurnIndexStats();
      if (st.totalSessions > 0 && st.indexedSessions === 0) {
        turnIndexer.indexPendingBatch({ maxSessions: 12, maxMs: 250 });
      }
      turnIndexer.schedule();
    }
    const res = collectAll({
      q: cleanQ,
      engineFilter: engine,
      projectFilter: project,
      view: "recent",
      limit: Math.max(1, Math.min(100, Number(limit) || 20)),
    });
    return {
      ...res,
      indexStats: turnIndexer.getStats(),
    };
  }

  function getKnownWorkspaces() {
    const out = new Set();
    for (const r of Array.isArray(config.state?.allowedRoots) ? config.state.allowedRoots : []) {
      const clean = String(r || "").trim();
      if (clean) out.add(path.resolve(clean));
    }
    try {
      const snap = snapshotStore.getSnapshot();
      for (const s of snap.sortedList || []) {
        const c = String(s?.cwd || "").trim();
        if (c) out.add(path.resolve(c));
      }
    } catch {}
    return Array.from(out);
  }

  function getSessionSourceInfo(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return null;
    const snap = snapshotStore.getSnapshot();
    const existing = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    if (!existing) return null;
    const colonIdx = cleanId.indexOf(":");
    const engine = existing.engine || (colonIdx > 0 ? cleanId.slice(0, colonIdx) : "");
    const sid = existing.sessionId || (colonIdx > 0 ? cleanId.slice(colonIdx + 1) : cleanId);
    const fp = resolveSourceFingerprint(homeDir, engine, sid, existing);
    return {
      id: cleanId,
      engine,
      sessionId: sid,
      status: existing.status || "ready",
      activeTaskId: existing.activeTaskId || "",
      cwd: existing.cwd || "",
      sourcePath: fp.sourcePath || "",
      mtimeMs: fp.mtimeMs || 0,
      size: fp.size || 0,
    };
  }

  function loadSingleSessionDetailWithOverlay(targetId, snap, engines, opts = {}) {
    const isAg = String(targetId || "").startsWith("antigravity:");
    if (isAg) {
      void refreshAntigravityInteraction(targetId);
    }
    const liveAg = isAg ? antigravityLiveCache.get(extractAntigravitySid(targetId)) : null;
    const incomingVer = String(opts?.version || "");
    const hasLiveSigMismatch = Boolean(
      liveAg &&
        Date.now() - liveAg.fetchedAt <= ANTIGRAVITY_LIVE_OVERLAY_MAX_AGE_MS &&
        incomingVer &&
        !incomingVer.endsWith(`|ag:${liveAg.sig}`)
    );
    const effectiveOpts = hasLiveSigMismatch ? { ...opts, version: "" } : opts;
    const res = detailLoader.loadSingleSessionDetail(targetId, snap, effectiveOpts);
    if (res.unchanged) {
      return { unchanged: true, version: res.version, id: res.id, engines };
    }
    return {
      unchanged: false,
      session: applyCustomTitle(applyAntigravityLiveOverlay(res.session)),
      engines,
    };
  }

  function loadMergedSessionDetail(id, opts = {}) {
    const snap = snapshotStore.getSnapshot();
    const engines = formatEngineViews(snap.probes);
    if (opts.rawSegment || !sessionChains) {
      return loadSingleSessionDetailWithOverlay(id, snap, engines, opts);
    }
    const chain = sessionChains.getChainForSession(id);
    if (!chain || !Array.isArray(chain.allSessionKeys) || chain.allSessionKeys.length <= 1) {
      return loadSingleSessionDetailWithOverlay(id, snap, engines, opts);
    }

    const segmentDetails = [];
    for (const segKey of chain.allSessionKeys) {
      try {
        const segRes = loadSingleSessionDetailWithOverlay(segKey, snap, engines, {
          ...opts,
          version: "",
        });
        if (segRes?.session) {
          segmentDetails.push({ key: segKey, session: segRes.session });
        }
      } catch {
        // Segment may still be warming up on disk
      }
    }
    if (segmentDetails.length === 0) {
      return loadSingleSessionDetailWithOverlay(id, snap, engines, opts);
    }

    const mergedTimeline = [];
    const mergedTurns = [];
    const linkByNextKey = new Map(chain.links.map((lk) => [lk.nextSessionKey, lk]));
    for (let i = 0; i < segmentDetails.length; i += 1) {
      const seg = segmentDetails[i];
      const link = linkByNextKey.get(seg.key) || null;
      if (i > 0 && link) {
        mergedTimeline.push({
          kind: "handoff_divider",
          id: `hdiv:${link.handoffId}`,
          seq: `hdiv:${link.seq}`,
          handoffId: link.handoffId,
          shortId: link.shortId,
          fromEngine: link.prevEngine,
          fromSessionKey: link.prevSessionKey,
          toEngine: link.nextEngine,
          toSessionKey: link.nextSessionKey,
          toModel: link.nextModel,
          deliveryMode: link.deliveryMode,
          time: link.createdAt,
        });
      }
      let strippedFirst = false;
      for (const item of Array.isArray(seg.session.timeline) ? seg.session.timeline : []) {
        if (i > 0 && !strippedFirst && item && item.kind === "user" && typeof item.text === "string") {
          const st = stripLeadingHandoffShortcut(item.text);
          if (st.matched) {
            strippedFirst = true;
            mergedTimeline.push({
              ...item,
              text: st.text,
              handoffShortId: st.shortId,
              segmentKey: seg.key,
            });
            continue;
          }
        }
        mergedTimeline.push({ ...item, segmentKey: seg.key });
      }
      for (const t of Array.isArray(seg.session.turns) ? seg.session.turns : []) {
        mergedTurns.push(t);
      }
    }

    const headSeg = segmentDetails[0].session;
    const tailSeg = segmentDetails[segmentDetails.length - 1].session;
    const compositeVersion = segmentDetails.map((s) => `${s.key}@${s.session.version || ""}`).join("|") + `|links:${chain.links.length}`;
    if (opts.version && opts.version === compositeVersion) {
      return { unchanged: true, version: compositeVersion, id: tailSeg.id || id, engines };
    }
    const mergedSession = applyCustomTitle({
      ...tailSeg,
      id: tailSeg.id || chain.tailSessionKey,
      title: headSeg.title || tailSeg.title,
      timeline: mergedTimeline,
      turns: mergedTurns,
      version: compositeVersion,
      chain: {
        chainId: chain.chainId,
        headSessionKey: chain.headSessionKey,
        tailSessionKey: chain.tailSessionKey,
        activeEngine: tailSeg.engine,
        links: chain.links,
        segments: segmentDetails.map((s) => ({
          id: s.key,
          engine: s.session.engine,
          sessionId: s.session.sessionId,
          title: s.session.title,
          status: s.session.status,
        })),
      },
    });
    return { unchanged: false, session: mergedSession, engines };
  }

  async function handoffSession({
    fromSessionId,
    targetEngine,
    targetModel = "",
    targetEffort = "",
    prompt,
    mode = "",
  } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanFromId = String(fromSessionId || "").trim();
    const cleanTargetEngine = String(targetEngine || "").trim().toLowerCase();
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanFromId) throw new Error("fromSessionId is required.");
    if (!cleanTargetEngine) throw new Error("targetEngine is required.");
    if (!cleanPrompt) throw new Error("请输入任务内容");

    const mergedRes = loadMergedSessionDetail(cleanFromId, { limit: 120 });
    const prevDetail = mergedRes?.session || null;
    const resolvedTarget = resolveSessionTarget(prevDetail?.chain?.tailSessionKey || cleanFromId);
    const prevSession = resolvedTarget.session || prevDetail;
    if (!prevSession) throw new Error("未找到源会话");

    const prevKey = prevSession.id || cleanFromId;
    const prevEngine = prevSession.engine || (prevKey.includes(":") ? prevKey.split(":", 1)[0] : "");
    const prevSid = prevSession.sessionId || (prevKey.includes(":") ? prevKey.slice(prevKey.indexOf(":") + 1) : prevKey);
    const engines = resolvedTarget.engines || [];
    const targetProbe = engines.find((e) => String(e.engine || "").toLowerCase() === cleanTargetEngine) || null;
    const useHook = supportsProtocolContextHook(cleanTargetEngine, targetProbe);
    const deliveryMode = useHook ? "hook" : "shortcut";
    const existingChain = sessionChains.getChainForSession(prevKey);
    const resolvedCwd = prevSession.cwd || config.state.allowedRoots?.[0] || process.cwd();

    const { snapshot, handoffId, shortId, jsonPath, mdPath } = createHandoffSnapshot({
      handoffDir,
      fromSession: { ...prevSession, cwd: resolvedCwd },
      detail: prevDetail ? { ...prevDetail, cwd: prevDetail.cwd || resolvedCwd } : { ...prevSession, cwd: resolvedCwd },
      targetEngine: cleanTargetEngine,
      targetModel: String(targetModel || "").trim(),
      deliveryMode,
      chainId: existingChain?.chainId || "",
    });

    const cleanModel = String(targetModel || "").trim();
    const cleanEffort = normalizeEffortToken(targetEffort);
    const cleanMode = String(mode || "").trim();
    const dispatchedPrompt = useHook ? cleanPrompt : formatNativeShortcutPrompt(shortId, cleanPrompt);

    const dispatchArgs = {
      engine: cleanTargetEngine,
      prompt: dispatchedPrompt,
      cwd: resolvedCwd,
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      ...(cleanMode ? { mode: cleanMode } : {}),
      ...(useHook
        ? {
            contextBlocks: buildAcpHandoffPromptBlocks(snapshot, cleanPrompt),
            handoffMeta: { handoffId, shortId, jsonPath, mdPath },
          }
        : {}),
      new_session: true,
      title: prevSession.title || summarizeTitle(cleanPrompt, "续聊会话"),
      from_agent: "web-ui-handoff",
    };

    const res = await agentHub.dispatchTask(dispatchArgs);
    const task = res?.task || {};
    const nextSid = String(task.sessionId || task.taskId || `${Date.now()}`);
    const nextEngine = String(task.engine || cleanTargetEngine);
    const nextSessionKey = task.sessionId ? `${nextEngine}:${nextSid}` : `task:${task.taskId}`;

    const { chain, link } = sessionChains.appendLink({
      chainId: existingChain?.chainId || "",
      prevEngine,
      prevSessionId: prevSid,
      prevSessionKey: prevKey,
      nextEngine,
      nextSessionId: nextSid,
      nextSessionKey,
      nextModel: cleanModel,
      handoffId,
      shortId,
      deliveryMode,
      cwd: resolvedCwd,
    });

    emitChange({
      type: "session_chain_updated",
      chainId: chain?.chainId || "",
      prevSessionKey: prevKey,
      nextSessionKey,
      handoffId,
      shortId,
    });

    return {
      ok: true,
      chain,
      link,
      handoff: {
        handoffId,
        shortId,
        shortcut: `@handoff/${shortId}`,
        deliveryMode,
        jsonPath,
        mdPath,
        pairCount: snapshot.pairCount,
      },
      dispatchedPrompt,
      nextSessionKey,
      nextEngine,
      nextModel: cleanModel,
      task,
    };
  }

  return {
    events,
    uiDb,
    sessionChains,
    handoffDir,
    readHandoffSnapshot: (ref) => readHandoffSnapshot(ref, { handoffDir }),
    turnIndexer,
    getTurnIndexStats: turnIndexer.getStats,
    hasActiveSessions: snapshotStore.hasActiveSessions,
    listSessions: (opts) => collectAll(opts),
    searchSessions,
    getSessionDetail: loadMergedSessionDetail,
    refreshAntigravityInteraction,
    shouldAwaitAntigravityInteraction,
    getAntigravityPermissionSettings,
    updateAntigravityPermissionSettings,
    getPermissionMode,
    setPermissionMode,
    getSessionStepDetail: detailLoader.getSessionStepDetail,
    resolveSessionTarget,
    getKnownWorkspaces,
    getSessionSourceInfo,
    getQuotaOverview,
    getQuotaCached,
    getModelsCatalog,
    getModelsCatalogSync,
    createProject,
    createNewSession,
    handoffSession,
    sendToSession,
    renameSession,
    setSessionPinned,
    setSessionArchived,
    clearQueue,
    stopSession,
    respondToPermission,
    close,
  };
}
