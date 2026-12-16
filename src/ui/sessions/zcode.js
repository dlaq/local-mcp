import { existsSync } from "node:fs";
import path from "node:path";

import { readZCodeProjectIndexMap } from "../../agents/projects.js";
import { listArmedEngineSessions, readArmedZCodeSession } from "../../agents/zcode-inbox.js";
import {
  ACTIVE_MTIME_WINDOW_MS,
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  foldTimelineItems,
  getSqliteSync,
  normalizeToolStep,
  stripInjectedXml,
  summarizeTitle,
  withSummaryCache,
} from "./io-cache.js";

function isHiddenZCodeMessage(m) {
  return Boolean(
    m?.metadata?.runtimeMessage ||
      m?.visibility === "model-only" ||
      m?.metadata?.visibility === "model-only" ||
      m?.semantics?.uiVisibility === "hidden" ||
      m?.semantics?.kind === "system_reminder" ||
      m?.semantics?.kind === "timeline_event"
  );
}

function buildZCodeSessionRecord({
  row,
  idx = 0,
  needFull = false,
  dbPath,
  previewStmt,
  msgsStmt,
  partsStmt,
  zcodeIdx,
  effectiveInboxRoot,
  collabCtx,
  now,
}) {
  const sid = String(row.id || "").trim();
  const fullId = `zcode:${sid}`;
  const idxMeta = zcodeIdx.get(sid);
  const rawDir = String(row.directory || "").trim();
  const cwd = rawDir && !/[\\/]draft-[a-f0-9-]+$/i.test(rawDir) ? rawDir : idxMeta?.cwd || rawDir;
  const updatedMs = Number(row.time_updated) || Number(row.time_created) || now;

  const base = withSummaryCache(`zcode:${dbPath}:${sid}`, updatedMs, needFull, () => {
    const ageMs = now - updatedMs;
    const zcodeTerminalDone = row.last_outcome != null;
    const status = !zcodeTerminalDone && ageMs < ACTIVE_MTIME_WINDOW_MS ? "running" : "ready";
    let title = summarizeTitle(row.title || "");
    let preview = "";

    if (needFull || idx < 24) {
      const recentParts = previewStmt.all(sid);
      for (const item of recentParts) {
        try {
          const m = JSON.parse(item.mdata || "{}");
          const p = JSON.parse(item.pdata || "{}");
          if (isHiddenZCodeMessage(m) || p?.synthetic) continue;
          if (p?.type === "text" && typeof p.text === "string") {
            const clean = stripInjectedXml(p.text);
            if (clean) {
              preview = clean.replace(/\s+/g, " ").slice(0, 140);
              break;
            }
          }
        } catch {}
      }
    }

    let timeline;
    let model = "";
    let contextTokens = 0;
    if (needFull) {
      const rawItems = [];
      const msgRows = msgsStmt.all(sid);
      const partRows = partsStmt.all(sid);
      const partsByMsg = new Map();
      for (const pr of partRows) {
        const list = partsByMsg.get(pr.message_id) || [];
        list.push(pr);
        partsByMsg.set(pr.message_id, list);
      }
      for (const mr of msgRows) {
        let mObj = null;
        try { mObj = JSON.parse(mr.data || "{}"); } catch {}
        if (!mObj || isHiddenZCodeMessage(mObj)) continue;
        const resolvedModel =
          mObj.modelId || mObj.modelID || mObj.model?.modelId || mObj.model?.modelID || mObj.modelSelection?.modelId;
        if (resolvedModel) model = String(resolvedModel);
        const tIn = Number(mObj.tokens?.input || 0) + Number(mObj.tokens?.cache?.read || 0);
        if (tIn > 0) contextTokens = tIn;
        const role = mObj.role;
        const mTime = mObj.time?.created ? new Date(Number(mObj.time.created)).toISOString() : "";
        const mParts = partsByMsg.get(mr.id) || [];
        const isZCodeToolPart = (p) =>
          p?.type === "tool" ||
          p?.type === "tool-call" ||
          p?.type === "tool_use" ||
          p?.type === "tool_call" ||
          p?.type === "function_call" ||
          p?.type === "mcp_tool_use" ||
          (typeof p?.type === "string" && /(?:tool[-_]call|tool[-_]use|function[-_]call)$/i.test(p.type));
        const hasTools = mParts.some((pr) => {
          try { return isZCodeToolPart(JSON.parse(pr.data || "{}")); } catch { return false; }
        });

        for (const pr of mParts) {
          let pObj = null;
          try { pObj = JSON.parse(pr.data || "{}"); } catch {}
          if (!pObj || pObj.synthetic) continue;
          if (role === "user" && pObj.type === "text" && typeof pObj.text === "string") {
            const clean = stripInjectedXml(pObj.text);
            if (clean) {
              if (!title) title = summarizeTitle(clean);
              rawItems.push({ kind: "user", text: clean, time: mTime });
            }
          } else if (role === "assistant") {
            if ((pObj.type === "reasoning" || pObj.type === "thinking") && typeof pObj.text === "string" && pObj.text) {
              rawItems.push({ kind: "thinking", text: pObj.text, time: mTime });
            } else if (pObj.type === "text" && typeof pObj.text === "string") {
              const clean = stripInjectedXml(pObj.text);
              if (clean) {
                rawItems.push({ kind: "assistant", text: clean, isStageReply: hasTools, time: mTime });
              }
            } else if (isZCodeToolPart(pObj)) {
              const state = pObj.state || {};
              const step = normalizeToolStep(
                {
                  id: pObj.callID || pObj.callId || pObj.id || pr.id,
                  name: pObj.tool || pObj.name || pObj.function?.name || pObj.type || "tool",
                  arguments: state.input ?? pObj.input ?? pObj.arguments ?? pObj.args ?? pObj.function?.arguments ?? {},
                  output: state.output ?? pObj.output ?? pObj.result ?? "",
                  isError: state.status === "error" || Boolean(pObj.isError || pObj.error),
                  time: mTime,
                },
                cwd
              );
              rawItems.push({ kind: "tool", ...step });
            }
          }
        }
      }
      timeline = foldTimelineItems(rawItems, {
        maxItems: 0,
        sessionStatus: status,
        cwd,
        collabCtx,
        currentSessionId: fullId,
      });
    }

    if (!title) {
      title = cwd ? `${path.basename(cwd)} · ${sid.slice(0, 12)}` : `ZCode ${sid.slice(0, 12)}`;
    }

    const usage =
      model || contextTokens > 0
        ? { ...(model ? { model } : {}), ...(contextTokens > 0 ? { contextTokens } : {}) }
        : undefined;

    return buildSessionSummary({
      engine: "zcode",
      sessionId: sid,
      title,
      cwd,
      status,
      mtimeMs: updatedMs,
      sourcePath: dbPath,
      sourceMtimeMs: updatedMs,
      preview,
      usage,
      canReply: false,
      canStop: false,
      timeline,
      extra: zcodeTerminalDone ? { _logTerminalDone: true } : undefined,
    });
  });

  const armed = effectiveInboxRoot ? readArmedZCodeSession(sid, { inboxRoot: effectiveInboxRoot }) : null;
  return {
    ...base,
    inboxArmed: Boolean(armed),
    ...(armed ? { watcherPid: armed.pid } : {}),
  };
}

export function scanZCodeSessions(homeDir, detailTargetId = "", { inboxRoot, collabCtx = null } = {}) {
  const dbPath = path.join(homeDir, ".zcode", "cli", "db", "db.sqlite");
  if (!existsSync(dbPath)) return [];
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return [];
  const effectiveInboxRoot = inboxRoot !== undefined ? inboxRoot : path.join(homeDir, ".zcode", "mesh-inbox");

  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT id, directory, title, time_created, time_updated, last_outcome FROM session WHERE parent_id IS NULL AND time_deleted IS NULL AND time_archived IS NULL ORDER BY time_updated DESC LIMIT ?"
      )
      .all(MAX_SESSIONS_PER_ENGINE);

    const previewStmt = db.prepare(
      "SELECT p.data AS pdata, m.data AS mdata FROM part p JOIN message m ON p.message_id = m.id WHERE p.session_id = ? ORDER BY m.sequence DESC, p.sequence DESC LIMIT 12"
    );
    const msgsStmt = db.prepare(
      "SELECT id, sequence, data FROM message WHERE session_id = ? ORDER BY sequence ASC"
    );
    const partsStmt = db.prepare(
      "SELECT id, message_id, sequence, data FROM part WHERE session_id = ? ORDER BY sequence ASC"
    );

    const zcodeIdx = readZCodeProjectIndexMap(homeDir);
    const now = Date.now();
    return rows.map((row, idx) =>
      buildZCodeSessionRecord({
        row,
        idx,
        needFull: detailTargetId === `zcode:${String(row.id || "").trim()}`,
        dbPath,
        previewStmt,
        msgsStmt,
        partsStmt,
        zcodeIdx,
        effectiveInboxRoot,
        collabCtx,
        now,
      })
    );
  } catch (err) {
    console.error(`[ZCode] Failed to scan ${dbPath}:`, err instanceof Error ? err.message : String(err));
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

export function loadZCodeSessionDetail(homeDir, sessionId, existingMeta = null, { inboxRoot, collabCtx = null } = {}) {
  const cleanId = String(sessionId || "").trim();
  const dbPath = path.join(homeDir, ".zcode", "cli", "db", "db.sqlite");
  const sqlite = cleanId && existsSync(dbPath) ? getSqliteSync() : null;
  if (sqlite?.DatabaseSync) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("SELECT id, directory, title, time_created, time_updated, last_outcome FROM session WHERE id = ?")
        .get(cleanId);
      if (row) {
        const effectiveInboxRoot = inboxRoot !== undefined ? inboxRoot : path.join(homeDir, ".zcode", "mesh-inbox");
        return buildZCodeSessionRecord({
          row,
          idx: 0,
          needFull: true,
          dbPath,
          previewStmt: db.prepare(
            "SELECT p.data AS pdata, m.data AS mdata FROM part p JOIN message m ON p.message_id = m.id WHERE p.session_id = ? ORDER BY m.sequence DESC, p.sequence DESC LIMIT 12"
          ),
          msgsStmt: db.prepare("SELECT id, sequence, data FROM message WHERE session_id = ? ORDER BY sequence ASC"),
          partsStmt: db.prepare("SELECT id, message_id, sequence, data FROM part WHERE session_id = ? ORDER BY sequence ASC"),
          zcodeIdx: readZCodeProjectIndexMap(homeDir),
          effectiveInboxRoot,
          collabCtx,
          now: Date.now(),
        });
      }
    } catch (err) {
      console.error(`[ZCode] Failed to load detail for ${cleanId}:`, err instanceof Error ? err.message : String(err));
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }
  return existingMeta || null;
}

export function scanZCodeSessionIds(homeDir, maxItems) {
  const out = [];
  const dbPath = path.join(homeDir, ".zcode", "cli", "db", "db.sqlite");
  const sqlite = existsSync(dbPath) ? getSqliteSync() : null;
  if (sqlite?.DatabaseSync) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          "SELECT id, time_updated, time_created FROM session WHERE parent_id IS NULL AND time_deleted IS NULL AND time_archived IS NULL ORDER BY time_updated DESC LIMIT ?"
        )
        .all(maxItems);
      for (const row of rows) {
        const sid = String(row.id || "").trim();
        if (!sid) continue;
        const ts = Number(row.time_updated) || Number(row.time_created) || Date.now();
        out.push({ engine: "zcode", sessionId: sid, updatedAt: new Date(ts).toISOString() });
      }
    } catch {} finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }
  const armed = listArmedEngineSessions("zcode", { homeDir });
  for (const a of armed) {
    if (a?.session) {
      out.push({ engine: "zcode", sessionId: a.session, updatedAt: new Date(a.heartbeatAt || Date.now()).toISOString() });
    }
  }
  return out.slice(0, maxItems);
}
