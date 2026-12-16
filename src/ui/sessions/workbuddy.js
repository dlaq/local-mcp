import { existsSync } from "node:fs";
import path from "node:path";

import {
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  getSqliteSync,
  summarizeTitle,
} from "./io-cache.js";

export function scanWorkBuddySessions(homeDir) {
  const dbPath = path.join(homeDir, ".workbuddy", "workbuddy.db");
  if (!existsSync(dbPath)) return [];
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return [];
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT id, cwd, title, custom_title, status, updated_at, created_at FROM sessions WHERE deleted_at IS NULL AND cwd != '' ORDER BY updated_at DESC LIMIT ?"
      )
      .all(MAX_SESSIONS_PER_ENGINE);
    const now = Date.now();
    return rows.map((row) => {
      const sid = String(row.id || "").trim();
      const cwd = String(row.cwd || "").trim();
      const updatedMs = Number(row.updated_at) || Number(row.created_at) || now;
      const isWorkingFlag = /running|working|pending/i.test(String(row.status || ""));
      const ageMs = now - updatedMs;
      const wbStatus = isWorkingFlag && ageMs < 15 * 60_000 ? "running" : "ready";
      return buildSessionSummary({
        engine: "workbuddy",
        sessionId: sid,
        title: summarizeTitle(row.custom_title || row.title || "", cwd ? `${path.basename(cwd)} · ${sid.slice(0, 8)}` : `WorkBuddy ${sid.slice(0, 8)}`),
        cwd,
        status: wbStatus,
        mtimeMs: updatedMs,
        sourcePath: dbPath,
        sourceMtimeMs: updatedMs,
        preview: summarizeTitle(row.title || "", ""),
        canReply: true,
        canStop: false,
        extra: {
          source: "workbuddy_sqlite",
          ...(!isWorkingFlag ? { _logTerminalDone: true } : {}),
        },
      });
    });
  } catch {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

export function scanWorkBuddySessionIds(homeDir, maxItems) {
  const dbPath = path.join(homeDir, ".workbuddy", "workbuddy.db");
  if (!existsSync(dbPath)) return [];
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return [];
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT id, updated_at, created_at FROM sessions WHERE deleted_at IS NULL AND cwd != '' ORDER BY updated_at DESC LIMIT ?"
      )
      .all(maxItems);
    return rows
      .map((row) => {
        const sid = String(row.id || "").trim();
        if (!sid) return null;
        const ts = Number(row.updated_at) || Number(row.created_at) || Date.now();
        return { engine: "workbuddy", sessionId: sid, updatedAt: new Date(ts).toISOString() };
      })
      .filter(Boolean);
  } catch {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}
