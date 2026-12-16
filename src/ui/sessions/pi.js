import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { sanitizeSensitiveText } from "../../agents/store.js";
import {
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  foldTimelineItems,
  normalizeToolStep,
  summarizeTitle,
} from "./io-cache.js";

function collectPiSessionFiles(rootDir, depth = 0, out = []) {
  if (!existsSync(rootDir) || depth > 2) return out;
  let entries = [];
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      collectPiSessionFiles(full, depth + 1, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      try {
        const st = statSync(full);
        out.push({ full, name: ent.name, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  return out;
}

function parsePiTextBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
}

function parsePiSessionFile(fileInfo, { withTimeline = false, cwdFilter = "", collabCtx = null } = {}) {
  let raw = "";
  try {
    raw = readFileSync(fileInfo.full, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  let sessionId = fileInfo.name.replace(/\.jsonl$/i, "");
  let cwd = cwdFilter || "";
  let title = "";
  let preview = "";
  let model = "";
  let contextTokens = 0;
  const rawItems = [];

  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec?.type === "session") {
      if (rec.id) sessionId = String(rec.id);
      if (rec.cwd && !cwd) cwd = String(rec.cwd);
    } else if (rec?.type === "session_info" && rec.name) {
      title = String(rec.name);
    } else if (rec?.type === "message" && rec.message) {
      const msg = rec.message;
      const ts = rec.timestamp || "";
      if (msg.model) model = String(msg.model);
      const tok = Number(msg.usage?.input || 0) + Number(msg.usage?.cacheRead || 0);
      if (tok > 0) contextTokens = tok;

      if (msg.role === "user") {
        const txt = sanitizeSensitiveText(parsePiTextBlocks(msg.content)).trim();
        if (txt) {
          if (!title) title = txt;
          preview = txt.replace(/\s+/g, " ").slice(0, 140);
          if (withTimeline) rawItems.push({ kind: "user", text: txt, time: ts });
        }
      } else if (msg.role === "assistant") {
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        for (const blk of blocks) {
          if (blk?.type === "thinking" && blk.thinking && withTimeline) {
            rawItems.push({ kind: "thinking", text: sanitizeSensitiveText(blk.thinking), time: ts });
          } else if (blk?.type === "text" && blk.text) {
            const txt = sanitizeSensitiveText(blk.text);
            preview = txt.replace(/\s+/g, " ").slice(0, 140);
            if (withTimeline) rawItems.push({ kind: "assistant", text: txt, time: ts });
          } else if (blk?.type === "toolCall" && blk.name && withTimeline) {
            rawItems.push({
              kind: "tool",
              ...normalizeToolStep(
                { id: blk.id || "", name: blk.name, arguments: blk.arguments || {}, output: "", time: ts },
                cwd
              ),
            });
          }
        }
      } else if (msg.role === "toolResult" && withTimeline) {
        const txt = sanitizeSensitiveText(parsePiTextBlocks(msg.content));
        rawItems.push({
          kind: "tool",
          ...normalizeToolStep(
            {
              id: msg.toolCallId || "",
              name: msg.toolName || "tool",
              arguments: {},
              output: txt,
              isError: Boolean(msg.isError),
              time: ts,
            },
            cwd
          ),
        });
      }
    }
  }

  const summary = buildSessionSummary({
    engine: "pi",
    sessionId,
    title: summarizeTitle(title, `Pi ${sessionId.slice(0, 8)}`),
    cwd,
    status: "ready",
    mtimeMs: fileInfo.mtimeMs,
    sourcePath: fileInfo.full,
    sourceMtimeMs: fileInfo.mtimeMs,
    sourceSize: fileInfo.size,
    preview,
    ...(model || contextTokens > 0
      ? { usage: { ...(model ? { model } : {}), ...(contextTokens > 0 ? { contextTokens } : {}) } }
      : {}),
    canReply: false,
    canStop: false,
  });

  if (!withTimeline) return summary;
  return {
    ...summary,
    timeline: foldTimelineItems(rawItems, {
      maxItems: 0,
      sessionStatus: "ready",
      cwd,
      collabCtx,
      currentSessionId: `pi:${sessionId}`,
    }),
  };
}

export function scanPiSessions(homeDir, detailTargetId = "", { collabCtx = null } = {}) {
  const root = path.join(homeDir, ".pi", "agent", "sessions");
  const files = collectPiSessionFiles(root)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_SESSIONS_PER_ENGINE);

  return files
    .map((f) => {
      const prelim = parsePiSessionFile(f, { withTimeline: false });
      if (!prelim) return null;
      if (detailTargetId && detailTargetId === prelim.id) {
        return parsePiSessionFile(f, { withTimeline: true, collabCtx });
      }
      return prelim;
    })
    .filter(Boolean);
}

export function scanPiSessionIds(homeDir, maxItems = 200) {
  const root = path.join(homeDir, ".pi", "agent", "sessions");
  return collectPiSessionFiles(root)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxItems)
    .map((f) => {
      const prelim = parsePiSessionFile(f, { withTimeline: false });
      return prelim
        ? { engine: "pi", sessionId: prelim.sessionId, updatedAt: prelim.updatedAt }
        : { engine: "pi", sessionId: f.name.replace(/\.jsonl$/i, ""), updatedAt: new Date(f.mtimeMs).toISOString() };
    });
}
