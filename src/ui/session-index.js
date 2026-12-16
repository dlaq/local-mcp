import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  normalizeCanonicalKey,
  resolveSessionProjectMeta,
  stripExtendedPathPrefix,
} from "../agents/project-grouping.js";
import { convertCodexHistoryItems } from "./tool-normalizer.js";
import { parseSessionFilterValues } from "./ui-db.js";

const DAY_MS = 86_400_000;
const ACTIVE_MTIME_WINDOW_MS = 85_000;

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = process.getBuiltinModule("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

function summarizeQuickTitle(text, fallback = "") {
  const clean = String(text || "")
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return fallback;
  return clean.length > 54 ? `${clean.slice(0, 54)}...` : clean;
}

function fileMtimeSig(filePath) {
  try {
    const st = statSync(filePath);
    const wal = `${filePath}-wal`;
    const walSt = existsSync(wal) ? statSync(wal) : null;
    return `${st.mtimeMs}|${st.size}|${walSt ? `${walSt.mtimeMs}:${walSt.size}` : "0"}`;
  } catch {
    return "";
  }
}

// 1. Codex: full mtime-sorted rollout scanner (fixes YYYY/MM/DD early cutoff bug!)
export function listAllCodexRolloutFiles(codexRoot) {
  const out = [];
  if (!existsSync(codexRoot)) return out;
  try {
    for (const y of readdirSync(codexRoot)) {
      if (!/^\d{4}$/.test(y)) continue;
      const yDir = path.join(codexRoot, y);
      let months;
      try { months = readdirSync(yDir); } catch { continue; }
      for (const m of months) {
        if (!/^\d{2}$/.test(m)) continue;
        const mDir = path.join(yDir, m);
        let days;
        try { days = readdirSync(mDir); } catch { continue; }
        for (const d of days) {
          if (!/^\d{2}$/.test(d)) continue;
          const dDir = path.join(mDir, d);
          let files;
          try { files = readdirSync(dDir); } catch { continue; }
          for (const f of files) {
            if (!f.endsWith(".jsonl")) continue;
            const full = path.join(dDir, f);
            try {
              const st = statSync(full);
              out.push({ full, name: f, mtimeMs: st.mtimeMs, size: st.size });
            } catch {}
          }
        }
      }
    }
  } catch {}
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

const codexSqliteCache = new Map();

export function readCodexSqliteThreads(homeDir = os.homedir(), { limit = 800 } = {}) {
  const dbPath = path.join(homeDir, ".codex", "state_5.sqlite");
  if (!existsSync(dbPath)) return [];
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return [];

  const sig = `${fileMtimeSig(dbPath)}|${limit}`;
  const hit = codexSqliteCache.get(dbPath);
  if (hit && hit.sig === sig) {
    return hit.rows;
  }

  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((c) => c.name));
    if (!cols.has("id")) return [];

    const orderExpr = cols.has("updated_at_ms")
      ? "COALESCE(updated_at_ms, updated_at * 1000, created_at * 1000)"
      : "COALESCE(updated_at * 1000, created_at * 1000)";
    const selectFields = [
      "id",
      cols.has("rollout_path") ? "rollout_path" : "'' AS rollout_path",
      cols.has("cwd") ? "cwd" : "'' AS cwd",
      cols.has("title") ? "title" : "'' AS title",
      cols.has("first_user_message") ? "first_user_message" : "'' AS first_user_message",
      cols.has("preview") ? "preview" : "'' AS preview",
      cols.has("updated_at") ? "updated_at" : "0 AS updated_at",
      cols.has("updated_at_ms") ? "updated_at_ms" : "0 AS updated_at_ms",
      cols.has("created_at") ? "created_at" : "0 AS created_at",
      cols.has("git_branch") ? "git_branch" : "'' AS git_branch",
      cols.has("archived") ? "archived" : "0 AS archived",
      cols.has("model") ? "model" : "'' AS model",
      cols.has("tokens_used") ? "tokens_used" : "0 AS tokens_used",
    ];
    const whereClause = cols.has("archived") ? "WHERE COALESCE(archived, 0) = 0" : "";
    const sql = `SELECT ${selectFields.join(", ")} FROM threads ${whereClause} ORDER BY ${orderExpr} DESC LIMIT ?`;

    const rawRows = db.prepare(sql).all(limit);
    const rows = rawRows
      .map((r) => {
        const sid = String(r.id || "").trim();
        if (!sid) return null;
        const cwd = stripExtendedPathPrefix(r.cwd || "");
        const rolloutPath = stripExtendedPathPrefix(r.rollout_path || "");
        const updatedMs =
          Number(r.updated_at_ms) > 0
            ? Number(r.updated_at_ms)
            : Number(r.updated_at) > 0
            ? Number(r.updated_at) * 1000
            : Number(r.created_at) > 0
            ? Number(r.created_at) * 1000
            : Date.now();
        const title = summarizeQuickTitle(
          r.title || r.first_user_message || "",
          cwd ? `${path.basename(cwd)} · ${sid.slice(0, 8)}` : `Codex ${sid.slice(0, 8)}`
        );
        const preview = summarizeQuickTitle(r.preview || r.first_user_message || "", "");
        const model = String(r.model || "").trim();
        const tokensUsed = Number(r.tokens_used) || 0;
        const usage =
          model || tokensUsed > 0
            ? {
                ...(model ? { model } : {}),
                ...(tokensUsed > 0 ? { contextTokens: tokensUsed } : {}),
              }
            : undefined;
        return {
          id: `codex:${sid}`,
          sessionId: sid,
          engine: "codex",
          title,
          cwd,
          ...(cwd ? { projectName: path.basename(cwd) } : {}),
          ...(r.git_branch ? { gitBranch: String(r.git_branch) } : {}),
          ...(usage ? { usage } : {}),
          rolloutPath,
          status: "ready",
          updatedAt: new Date(updatedMs).toISOString(),
          mtimeMs: updatedMs,
          preview,
          canReply: true,
          canStop: false,
          source: "codex_sqlite",
        };
      })
      .filter(Boolean);

    if (codexSqliteCache.size > 16) codexSqliteCache.clear();
    codexSqliteCache.set(dbPath, { sig, rows });
    return rows;
  } catch {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

export function loadCodexThreadHistoryItems(homeDir, sessionId, cwd = "", { limit = 160, sanitize, stripInjectedXml } = {}) {
  const dbPath = path.join(homeDir, ".codex", "thread_history_1.sqlite");
  if (!sessionId || !existsSync(dbPath)) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;

  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows =
      limit > 0
        ? db
            .prepare(
              "SELECT item_type, item_json, created_at_ms, started_at_ms, completed_at_ms FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT ?"
            )
            .all(sessionId, limit)
        : db
            .prepare(
              "SELECT item_type, item_json, created_at_ms, started_at_ms, completed_at_ms FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal ASC"
            )
            .all(sessionId);
    if (!rows || rows.length === 0) return [];
    if (limit > 0) rows.reverse();
    return convertCodexHistoryItems(rows, cwd, { sanitize, stripInjectedXml });
  } catch {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

// 2. DSH fast projcache metadata reader (zero zstd decompression on list scan!)
const dshProjCacheMemo = new Map();
const dshIndexCache = new Map();

function readDshProjCacheFile(cacheFile) {
  const hit = dshProjCacheMemo.get(cacheFile);
  let st;
  try { st = statSync(cacheFile); } catch { return null; }
  const sig = `${st.mtimeMs}|${st.size}`;
  if (hit && hit.sig === sig) return hit.summary;
  try {
    const meta = JSON.parse(readFileSync(cacheFile, "utf8"));
    const rows = meta?.record?.rows || {};
    const cwd = stripExtendedPathPrefix(meta?.record?.identity?.cwd || "");
    const openTurn = rows?.turnBoundary?.val?.openTurnStartSeq != null;
    const title = summarizeQuickTitle(
      rows?.title?.val?.title || rows?.sessionTitle?.val?.title || "",
      ""
    );

    let preview = "";
    const outline = rows?.turnOutline?.val;
    const turns = Array.isArray(outline?.turns) ? outline.turns : Array.isArray(outline) ? outline : [];
    if (turns.length > 0) {
      const lastTurn = turns[turns.length - 1];
      preview = summarizeQuickTitle(
        lastTurn?.assistantSummary || lastTurn?.summary || lastTurn?.userPrompt || lastTurn?.prompt || "",
        ""
      );
    }
    if (!preview && rows?.lastMessage?.val) {
      preview = summarizeQuickTitle(
        typeof rows.lastMessage.val === "string" ? rows.lastMessage.val : rows.lastMessage.val?.text || "",
        ""
      );
    }

    const pendingApproval = Boolean(rows?.approvalState?.val?.pending || rows?.approvalState?.val?.pendingId);
    const pendingQuestions = Array.isArray(rows?.userQuestions?.val?.pending)
      ? rows.userQuestions.val.pending.length > 0
      : Boolean(rows?.userQuestions?.val?.hasPending);

    const summary = {
      cwd,
      openTurn,
      title,
      preview,
      waiting: pendingApproval || pendingQuestions,
      hasCache: true,
    };
    if (dshProjCacheMemo.size > 2500) dshProjCacheMemo.clear();
    dshProjCacheMemo.set(cacheFile, { sig, summary });
    return summary;
  } catch {
    return null;
  }
}

export function readDshProjCacheSummary(cacheRoot, sessionId, dirName, zstdMtimeMs, cacheFilesSet = null) {
  for (const name of [`${sessionId}.json`, `${dirName}.json`]) {
    if (cacheFilesSet && !cacheFilesSet.has(name)) continue;
    const cacheFile = path.join(cacheRoot, name);
    if (!cacheFilesSet && !existsSync(cacheFile)) continue;
    const summary = readDshProjCacheFile(cacheFile);
    if (summary) return { ...summary };
  }
  return {
    cwd: "",
    openTurn: false,
    title: "",
    preview: "",
    waiting: false,
    hasCache: false,
    mtimeMs: zstdMtimeMs,
  };
}

export function listAllDshCandidates(homeDir) {
  const sessRoot = path.join(homeDir, ".dsh", "sessions");
  if (!existsSync(sessRoot)) return [];
  const candidates = [];
  try {
    for (const wsSlug of readdirSync(sessRoot)) {
      const wsDir = path.join(sessRoot, wsSlug);
      let wst;
      try { wst = statSync(wsDir); } catch { continue; }
      if (!wst.isDirectory()) continue;
      for (const sDirName of readdirSync(wsDir)) {
        const isPrefixed = sDirName.startsWith("session-");
        if (!isPrefixed && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sDirName)) continue;
        const zstdFile = path.join(wsDir, sDirName, "session.v4.jsonl.zstd");
        try {
          const zst = statSync(zstdFile);
          candidates.push({
            sessionId: sDirName,
            dirName: sDirName,
            zstdFile,
            mtimeMs: zst.mtimeMs,
            size: zst.size,
          });
        } catch {}
      }
    }
  } catch {}
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

export function buildFastDshIndexEntries(homeDir, { limit = 800, eagerCacheLimit = 90, ttlMs = 4000, force = false } = {}) {
  const now = Date.now();
  const cached = dshIndexCache.get(homeDir);
  if (!force && cached && now - cached.at < ttlMs && cached.limit >= limit) {
    return cached.entries;
  }

  const candidates = listAllDshCandidates(homeDir).slice(0, limit);
  if (!candidates.length) {
    dshIndexCache.set(homeDir, { at: now, limit, entries: [] });
    return [];
  }
  const cacheRoot = path.join(homeDir, ".dsh", "storages", "session_projcache", "sessions");
  let cacheFilesSet = null;
  if (existsSync(cacheRoot)) {
    try {
      cacheFilesSet = new Set(readdirSync(cacheRoot));
    } catch {}
  }

  const entries = candidates.map((c, idx) => {
    const cacheName = cacheFilesSet?.has(`${c.sessionId}.json`)
      ? `${c.sessionId}.json`
      : cacheFilesSet?.has(`${c.dirName}.json`)
      ? `${c.dirName}.json`
      : "";
    const cacheFile = cacheName ? path.join(cacheRoot, cacheName) : "";
    const memoHit = cacheFile ? dshProjCacheMemo.get(cacheFile)?.summary : null;
    const meta =
      memoHit ||
      (idx < eagerCacheLimit && cacheFile ? readDshProjCacheFile(cacheFile) : null) || {
        cwd: "",
        openTurn: false,
        title: "",
        preview: "",
        waiting: false,
        hasCache: Boolean(cacheFile),
      };
    const ageMs = now - c.mtimeMs;
    const status = meta.waiting && ageMs < DAY_MS
      ? "waiting"
      : meta.openTurn && ageMs < ACTIVE_MTIME_WINDOW_MS
      ? "running"
      : "ready";
    const shortId = (c.sessionId.startsWith("session-") ? c.sessionId.slice("session-".length) : c.sessionId).slice(0, 8);
    const title = meta.title || (meta.cwd ? `${path.basename(meta.cwd)} · ${shortId}` : `DSH ${shortId}`);
    return {
      id: `dsh:${c.sessionId}`,
      sessionId: c.sessionId,
      engine: "dsh",
      title,
      cwd: meta.cwd,
      ...(meta.cwd ? { projectName: path.basename(meta.cwd) } : {}),
      status,
      updatedAt: new Date(c.mtimeMs).toISOString(),
      mtimeMs: c.mtimeMs,
      preview: meta.preview || "",
      canReply: false,
      canStop: status === "running",
      _dshMeta: {
        zstdFile: c.zstdFile,
        size: c.size,
        dirName: c.dirName,
        cacheFile,
        hasCache: Boolean(cacheFile),
        hydrated: Boolean(memoHit || idx < eagerCacheLimit || !cacheFile),
      },
    };
  });

  // Schedule non-blocking background hydration for older DSH projcache files so searches & older projects stay instant
  const pendingHydrate = entries.filter((e) => e._dshMeta?.cacheFile && !e._dshMeta.hydrated);
  if (pendingHydrate.length > 0 && typeof setImmediate === "function") {
    let cursor = 0;
    const step = () => {
      const end = Math.min(cursor + 32, pendingHydrate.length);
      for (; cursor < end; cursor += 1) {
        const entry = pendingHydrate[cursor];
        const summary = readDshProjCacheFile(entry._dshMeta.cacheFile);
        if (summary) {
          entry.cwd = summary.cwd;
          if (summary.cwd) entry.projectName = path.basename(summary.cwd);
          if (summary.title) entry.title = summary.title;
          if (summary.preview) entry.preview = summary.preview;
          entry._dshMeta.hydrated = true;
        }
      }
      if (cursor < pendingHydrate.length) {
        const t = setTimeout(step, 5);
        t.unref?.();
      }
    };
    setImmediate(step);
  }

  if (dshIndexCache.size > 8) dshIndexCache.clear();
  dshIndexCache.set(homeDir, { at: now, limit, entries });
  return entries;
}

export function hydrateDshEntryIfNeeded(entry) {
  if (!entry?._dshMeta?.cacheFile || entry._dshMeta.hydrated) return entry;
  const summary = readDshProjCacheFile(entry._dshMeta.cacheFile);
  if (summary) {
    entry.cwd = summary.cwd;
    if (summary.cwd) entry.projectName = path.basename(summary.cwd);
    if (summary.title) entry.title = summary.title;
    if (summary.preview) entry.preview = summary.preview;
    entry._dshMeta.hydrated = true;
  }
  return entry;
}

// 3. Project annotation + windowed / project-partitioned paginator
export function annotateSessionsWithProjects(sessions, projects = []) {
  const byKey = new Map();
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p?.path) continue;
    const k = normalizeCanonicalKey(p.path);
    if (k && !byKey.has(k)) byKey.set(k, p);
  }

  const localMemo = new Map();
  return (Array.isArray(sessions) ? sessions : []).map((s) => {
    const rawCwd = String(s.cwd || "");
    let meta = localMemo.get(rawCwd);
    if (!meta) {
      meta = resolveSessionProjectMeta(rawCwd, byKey);
      localMemo.set(rawCwd, meta);
    }
    return {
      ...s,
      projectKey: meta.projectKey,
      projectPath: meta.projectPath,
      ...(meta.projectName ? { projectName: meta.projectName } : {}),
      ...(meta.isWorktree ? { isWorktree: true } : {}),
      ...(meta.worktreeName ? { worktreeName: meta.worktreeName } : {}),
    };
  });
}

function matchesSearchQuery(s, qLower) {
  if (!qLower) return true;
  return (
    String(s.id || "").toLowerCase().includes(qLower) ||
    String(s.title || "").toLowerCase().includes(qLower) ||
    String(s.cwd || "").toLowerCase().includes(qLower) ||
    String(s.projectName || "").toLowerCase().includes(qLower) ||
    String(s.worktreeName || "").toLowerCase().includes(qLower) ||
    String(s.preview || "").toLowerCase().includes(qLower) ||
    String(s.engine || "").toLowerCase().includes(qLower)
  );
}

export function paginateSessionsIndex(
  allSessions,
  projects = [],
  {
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
    nowMs = Date.now(),
  } = {}
) {
  const annotated = annotateSessionsWithProjects(allSessions, projects);
  const projByKey = new Map();
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p?.path) continue;
    const k = normalizeCanonicalKey(p.path);
    if (k && !projByKey.has(k)) projByKey.set(k, p);
  }

  const qLower = String(q || "").trim().toLowerCase();
  const topLevelOrSearch = qLower ? annotated : annotated.filter((s) => !s.isSubagent);
  const baseList = runningOnly
    ? topLevelOrSearch.filter((s) => s.status === "running" || s.status === "waiting")
    : topLevelOrSearch;

  // Exact engine counts across the FULL index (never capped at 24!)
  const engineCounts = { all: baseList.length };
  for (const s of baseList) {
    engineCounts[s.engine] = (engineCounts[s.engine] || 0) + 1;
  }

  const engineSet = new Set(parseSessionFilterValues(engineFilters ?? engineFilter, { splitComma: true }));
  const afterEngine = engineSet.size > 0 ? baseList.filter((s) => engineSet.has(s.engine)) : baseList;

  const afterQuery = qLower ? afterEngine.filter((s) => matchesSearchQuery(s, qLower)) : afterEngine;

  // Build project group stats across ALL sessions matching current engine + runningOnly + q
  const recentCutoffMs = nowMs - Math.max(1, Number(recentDays) || 7) * DAY_MS;
  const groupMap = new Map();
  for (const s of afterQuery) {
    const key = s.projectKey || "__ungrouped__";
    let g = groupMap.get(key);
    if (!g) {
      const pInfo = s.projectKey ? projByKey.get(s.projectKey) : null;
      g = {
        key,
        name: s.projectKey ? pInfo?.name || s.projectName || path.basename(s.projectPath || s.cwd || "") : "",
        path: s.projectKey ? pInfo?.path || s.projectPath || "" : "",
        isUngrouped: !s.projectKey,
        inAllowedRoots: Boolean(pInfo?.inAllowedRoots),
        branch: pInfo?.branch || "",
        totalCount: 0,
        recentCount: 0,
        runningCount: 0,
        lastActiveMs: 0,
        items: [],
      };
      groupMap.set(key, g);
    }
    const ts = Number(s.mtimeMs) || Date.parse(s.updatedAt || 0) || 0;
    g.totalCount += 1;
    if (ts >= recentCutoffMs) g.recentCount += 1;
    if (s.status === "running" || s.status === "waiting") g.runningCount += 1;
    if (ts > g.lastActiveMs) g.lastActiveMs = ts;
    g.items.push(s);
  }

  const sortedGroups = Array.from(groupMap.values()).sort((a, b) => {
    if (a.isUngrouped !== b.isUngrouped) return a.isUngrouped ? 1 : -1;
    if ((a.runningCount > 0) !== (b.runningCount > 0)) return a.runningCount > 0 ? -1 : 1;
    if (b.lastActiveMs !== a.lastActiveMs) return b.lastActiveMs - a.lastActiveMs;
    return b.totalCount - a.totalCount;
  });

  // Apply explicit projectFilter(s) if set (supports single or multi-select)
  const projList = parseSessionFilterValues(projectFilters ?? projectFilter, { splitComma: false });
  let matching = afterQuery;
  if (projList.length > 0) {
    const matchers = projList.map((rawProj) => {
      if (rawProj === "__ungrouped__") return { ungrouped: true };
      return {
        ungrouped: false,
        targetKey: normalizeCanonicalKey(rawProj),
        lowerFilter: rawProj.toLowerCase(),
      };
    });
    matching = afterQuery.filter((s) =>
      matchers.some((m) => {
        if (m.ungrouped) return !s.projectKey;
        if (s.projectKey && s.projectKey === m.targetKey) return true;
        if (s.cwd && normalizeCanonicalKey(s.cwd) === m.targetKey) return true;
        const bn = s.projectName || (s.cwd ? path.basename(s.cwd) : "");
        return Boolean(bn && bn.toLowerCase() === m.lowerFilter);
      })
    );
  }

  const safeOffset = Math.max(0, Number(offset) || 0);
  const cleanView = String(view || "legacy").trim().toLowerCase();
  let selected = [];
  let hasMore = false;
  const loadedByGroup = new Map();

  if (cleanView === "projects" && projList.length === 0 && !qLower) {
    // Windowed project-partitioned loading:
    // - Named projects: all active/running + up to `perProject` (5) sessions within `recentDays` (7d)
    // - Ungrouped sessions: default `ungroupedLimit` (20) most recent
    const maxPerProj = Math.max(1, Number(perProject) || 5);
    const maxUngrouped = Math.max(1, Number(ungroupedLimit) || 20);

    for (const g of sortedGroups) {
      let picked = [];
      if (g.isUngrouped) {
        picked = g.items.slice(0, maxUngrouped);
      } else {
        const pickedIds = new Set();
        for (const s of g.items) {
          if (s.status === "running" || s.status === "waiting") {
            picked.push(s);
            pickedIds.add(s.id);
          }
        }
        let recentTaken = 0;
        for (const s of g.items) {
          if (pickedIds.has(s.id)) continue;
          const ts = Number(s.mtimeMs) || Date.parse(s.updatedAt || 0) || 0;
          if (ts < recentCutoffMs) break;
          if (recentTaken >= maxPerProj) break;
          picked.push(s);
          pickedIds.add(s.id);
          recentTaken += 1;
        }
      }
      loadedByGroup.set(g.key, picked.length);
      if (picked.length < g.totalCount) hasMore = true;
      selected.push(...picked);
    }
  } else if (cleanView === "recent" || cleanView === "projects") {
    const pageLimit = Math.max(1, Number(limit) || (qLower ? 60 : 20));
    selected = matching.slice(safeOffset, safeOffset + pageLimit);
    hasMore = safeOffset + selected.length < matching.length;
    for (const s of selected) {
      const k = s.projectKey || "__ungrouped__";
      loadedByGroup.set(k, (loadedByGroup.get(k) || 0) + 1);
    }
  } else {
    // Legacy compatibility mode (no pagination params passed by API/tests)
    const effectiveLimit = Number(limit) > 0 ? Number(limit) : 0;
    selected = effectiveLimit > 0 ? matching.slice(safeOffset, safeOffset + effectiveLimit) : matching;
    hasMore = effectiveLimit > 0 && safeOffset + selected.length < matching.length;
    for (const s of selected) {
      const k = s.projectKey || "__ungrouped__";
      loadedByGroup.set(k, (loadedByGroup.get(k) || 0) + 1);
    }
  }

  const projectGroups = sortedGroups.map((g) => {
    const loadedCount = loadedByGroup.get(g.key) || 0;
    return {
      key: g.key,
      name: g.name,
      path: g.path,
      isUngrouped: g.isUngrouped,
      inAllowedRoots: g.inAllowedRoots,
      branch: g.branch,
      totalCount: g.totalCount,
      recentCount: g.recentCount,
      loadedCount,
      runningCount: g.runningCount,
      hasMore: loadedCount < g.totalCount,
      lastActiveAt: g.lastActiveMs ? new Date(g.lastActiveMs).toISOString() : "",
    };
  });

  return {
    sessions: selected,
    totalMatching: matching.length,
    offset: safeOffset,
    hasMore,
    nextOffset: safeOffset + selected.length,
    stats: {
      totalCount: baseList.length,
      filteredTotal: matching.length,
      engineCounts,
      projectGroups,
      recentDays: Math.max(1, Number(recentDays) || 7),
      perProject: Math.max(1, Number(perProject) || 5),
      ungroupedLimit: Math.max(1, Number(ungroupedLimit) || 20),
    },
  };
}
