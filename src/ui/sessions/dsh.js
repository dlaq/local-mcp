import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { isUuid } from "../../agents/providers/bin-resolve.js";
import { sanitizeSensitiveText } from "../../agents/store.js";
import { buildFastDshIndexEntries } from "../session-index.js";
import { convertDshExtraEvent, enrichToolStepWithOutput, extractExitCode } from "../tool-normalizer.js";
import {
  ACTIVE_MTIME_WINDOW_MS,
  DAY_MS,
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  extractAttachmentsFromContentBlocks,
  extractAttachmentsFromTextMetadata,
  extractContentText,
  foldTimelineItems,
  mergeNormalizedAttachments,
  normalizeToolStep,
  streamBufferLines,
  stripInjectedXml,
  summarizeTitle,
  withSummaryCache,
} from "./io-cache.js";

const DSH_IGNORED_USER_SOURCES = new Set([
  "agent-instructions",
  "runtime-context",
  "skill-catalog",
  "time-context",
  "dsh-session-title-llm",
  "user-approval",
]);

export function parseSingleDshZstd(homeDir, candidate, { needFull = false, collabCtx = null } = {}) {
  const cacheRoot = path.join(homeDir, ".dsh", "storages", "session_projcache", "sessions");
  const fullId = `dsh:${candidate.sessionId}`;
  const canDecompress = typeof zlib.zstdDecompressSync === "function";
  return withSummaryCache(`dsh:${candidate.zstdFile}`, candidate.mtimeMs, needFull, () => {
    let cwd = "";
    let openTurn = false;
    let title = "";
    for (const cacheName of [`${candidate.sessionId}.json`, `${candidate.dirName || candidate.sessionId}.json`]) {
      const cacheFile = path.join(cacheRoot, cacheName);
      if (existsSync(cacheFile)) {
        try {
          const meta = JSON.parse(readFileSync(cacheFile, "utf8"));
          cwd = String(meta?.record?.identity?.cwd || cwd || "");
          openTurn = meta?.record?.rows?.turnBoundary?.val?.openTurnStartSeq != null;
          const cachedTitle = meta?.record?.rows?.title?.val?.title || meta?.record?.rows?.sessionTitle?.val?.title;
          if (cachedTitle) title = summarizeTitle(cachedTitle);
          break;
        } catch {}
      }
    }

    let preview = "";
    let model = "";
    let contextTokens = 0;
    let contextWindow = 0;
    let waitingApproval = false;
    let sawAssistantMessage = false;
    const rawItems = [];
    const toolMap = new Map();
    let currentTurnStartMs = 0;

    const sizeLimit = needFull ? 64 * 1024 * 1024 : 3 * 1024 * 1024;
    let sizeLimitExceeded = false;
    let parseError = null;
    if (canDecompress && candidate.size > sizeLimit) {
      sizeLimitExceeded = true;
    } else if (canDecompress && candidate.size > 0 && candidate.size <= sizeLimit) {
      try {
        const rawBuf = zlib.zstdDecompressSync(readFileSync(candidate.zstdFile), {
          maxOutputLength: needFull ? 128 * 1024 * 1024 : 8 * 1024 * 1024,
        });
        streamBufferLines(rawBuf, (line) => {
          try {
            const obj = JSON.parse(line);
            const t = obj.time ? new Date(obj.time).toISOString() : "";
            if (obj.type === "session" && !cwd && obj.cwd) {
              cwd = String(obj.cwd);
            } else if (obj.type === "session/title" && obj.data?.title) {
              title = summarizeTitle(obj.data.title);
            } else if (obj.type === "turn/start") {
              openTurn = true;
              currentTurnStartMs = Number(obj.time) || 0;
            } else if (obj.type === "turn/end") {
              openTurn = false;
              waitingApproval = false;
              if (obj.data?.model) model = String(obj.data.model);
              const tu = obj.data?.usage;
              if (tu && typeof tu === "object") {
                const tok = Number(tu.inputTokens || tu.input_tokens || tu.totalTokens || tu.total_tokens || 0);
                if (tok > 0) contextTokens = tok;
                const cw = Number(tu.contextWindow || tu.context_window || 0);
                if (cw > 0) contextWindow = cw;
              }
              if (needFull && currentTurnStartMs > 0 && Number(obj.time) > currentTurnStartMs) {
                rawItems.push({
                  kind: "turn_duration",
                  durationMs: Number(obj.time) - currentTurnStartMs,
                  time: t,
                });
              }
              currentTurnStartMs = 0;
            } else if (obj.type === "approval/asked") {
              waitingApproval = true;
              if (needFull) {
                const evItem = convertDshExtraEvent(obj, { cwd, toolMap, sanitize: sanitizeSensitiveText });
                if (evItem) rawItems.push(evItem);
              }
            } else if (obj.type === "approval/decided") {
              waitingApproval = false;
              if (needFull) convertDshExtraEvent(obj, { cwd, toolMap, sanitize: sanitizeSensitiveText });
            } else if ((obj.type === "command/run" || obj.type === "command/done" || obj.type === "todo/write") && needFull) {
              const evItem = convertDshExtraEvent(obj, { cwd, toolMap, sanitize: sanitizeSensitiveText });
              if (evItem) rawItems.push(evItem);
            } else if (obj.type === "user/message" && obj.data) {
              const srcKind = String(obj.data?.source?.kind || "user");
              if (DSH_IGNORED_USER_SOURCES.has(srcKind)) return;
              const txt = extractContentText(obj.data.content) || String(obj.data.content || "");
              const clean = stripInjectedXml(txt);
              const attachments = mergeNormalizedAttachments(
                extractAttachmentsFromContentBlocks(obj.data.content),
                extractAttachmentsFromContentBlocks(obj.data.attachments || obj.data.media),
                extractAttachmentsFromTextMetadata(txt)
              );
              if (clean || attachments.length > 0) {
                if (!title) title = summarizeTitle(clean || attachments.map((a) => a.name).join(", "));
                preview = (clean || attachments.map((a) => a.name).join(", ")).replace(/\s+/g, " ").slice(0, 140);
                if (needFull) {
                  rawItems.push({
                    kind: "user",
                    text: clean,
                    ...(attachments.length > 0 ? { attachments } : {}),
                    time: t,
                  });
                }
              }
            } else if (obj.type === "assistant/message" && obj.data?.message) {
              sawAssistantMessage = true;
              if (obj.data.message.model) model = String(obj.data.message.model);
              const mu = obj.data.message.usage || obj.data.message?.source?.replayState?.response?.usage;
              if (mu && typeof mu === "object") {
                const tok = Number(mu.inputTokens || mu.input_tokens || mu.prompt_tokens || mu.totalTokens || 0);
                if (tok > 0) contextTokens = tok;
              }
              const content = obj.data.message.content ?? obj.data.message;
              if (Array.isArray(content)) {
                const isInlineToolBlock = (b) =>
                  b?.type === "tool-call" ||
                  b?.type === "tool_use" ||
                  b?.type === "tool_call" ||
                  b?.type === "function_call" ||
                  b?.type === "function-call" ||
                  b?.type === "server_tool_use" ||
                  b?.type === "mcp_tool_use" ||
                  (typeof b?.type === "string" && /(?:tool[-_]call|tool[-_]use|function[-_]call)$/i.test(b.type));
                const hasToolCalls =
                  obj.data.message?.source?.replayState?.response?.stopReason === "toolUse" ||
                  content.some(isInlineToolBlock);
                for (const block of content) {
                  if ((block?.type === "thinking" || block?.type === "reasoning") && needFull) {
                    const th = block.thinking || block.text || "";
                    if (th) rawItems.push({ kind: "thinking", text: th, time: t });
                  } else if (block?.type === "text" && typeof block.text === "string") {
                    const clean = stripInjectedXml(block.text);
                    if (clean) {
                      preview = clean.replace(/\s+/g, " ").slice(0, 140);
                      if (needFull) {
                        rawItems.push({
                          kind: "assistant",
                          text: clean,
                          isStageReply: hasToolCalls,
                          time: t,
                        });
                      }
                    }
                  } else if (needFull && isInlineToolBlock(block)) {
                    const callId = String(block.callId || block.toolCallId || block.id || "");
                    if (!callId || !toolMap.has(callId)) {
                      const step = normalizeToolStep(
                        {
                          id: callId,
                          name: block.name || block.toolName || block.function?.name || block.type || "tool",
                          arguments: block.arguments ?? block.args ?? block.input ?? block.function?.arguments ?? "",
                          time: t,
                        },
                        cwd
                      );
                      const toolItem = { kind: "tool", ...step };
                      rawItems.push(toolItem);
                      if (callId) toolMap.set(callId, toolItem);
                    }
                  }
                }
              } else {
                const txt = extractContentText(content);
                const clean = stripInjectedXml(txt);
                if (clean) {
                  preview = clean.replace(/\s+/g, " ").slice(0, 140);
                  if (needFull) rawItems.push({ kind: "assistant", text: clean, time: t });
                }
              }
            } else if (obj.type === "tool/call" && needFull) {
              const callId = String(obj.data?.callId || "");
              if (!callId || !toolMap.has(callId)) {
                const step = normalizeToolStep(
                  {
                    id: callId,
                    name: obj.data?.name || "tool",
                    arguments: obj.data?.arguments || "",
                    time: t,
                  },
                  cwd
                );
                const toolItem = { kind: "tool", ...step };
                rawItems.push(toolItem);
                if (callId) toolMap.set(callId, toolItem);
              }
            } else if (obj.type === "job/settled" && needFull) {
              const callId = String(obj.data?.toolCall?.callId || obj.data?.toolCall?.rootCallId || "");
              const target = callId ? toolMap.get(callId) : null;
              if (target) {
                const dur =
                  Number(obj.data?.finishedAt) > Number(obj.data?.startedAt)
                    ? Math.round(Number(obj.data.finishedAt) - Number(obj.data.startedAt))
                    : 0;
                const code = extractExitCode("", String(obj.data?.detail || ""));
                if (dur > 0) target.durationMs = dur;
                if (code !== null) {
                  target.exitCode = code;
                  target.stats = { ...(target.stats || {}), exitCode: code };
                  if (code !== 0) target.status = "error";
                }
              }
            } else if (obj.type === "tool/result" && needFull) {
              const callId = String(obj.data?.message?.toolCallId || obj.data?.message?.source?.callId || "");
              const target = callId ? toolMap.get(callId) : null;
              if (target) {
                const outTxt = extractContentText(obj.data?.message?.content);
                enrichToolStepWithOutput(target, outTxt, {
                  isError: Boolean(obj.data?.message?.isError),
                  sanitize: sanitizeSensitiveText,
                });
              }
            }
          } catch {}
        });
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
    }

    const ageMs = Date.now() - candidate.mtimeMs;
    const dshTerminalDone = !openTurn && !waitingApproval && Boolean(preview || sawAssistantMessage);
    const status =
      waitingApproval && ageMs < DAY_MS
        ? "waiting"
        : openTurn && ageMs < ACTIVE_MTIME_WINDOW_MS
        ? "running"
        : "ready";
    if (!title) {
      const shortId = (candidate.sessionId.startsWith("session-") ? candidate.sessionId.slice("session-".length) : candidate.sessionId).slice(0, 8);
      title = cwd ? `${path.basename(cwd)} · ${shortId}` : `DSH ${shortId}`;
    }

    const usage =
      model || contextTokens > 0 || contextWindow > 0
        ? {
            ...(model ? { model } : {}),
            ...(contextTokens > 0 ? { contextTokens } : {}),
            ...(contextWindow > 0 ? { contextWindow } : {}),
          }
        : undefined;

    return buildSessionSummary({
      engine: "dsh",
      sessionId: candidate.sessionId,
      title,
      cwd,
      status,
      mtimeMs: candidate.mtimeMs,
      sourcePath: candidate.zstdFile,
      sourceMtimeMs: candidate.mtimeMs,
      sourceSize: candidate.size || 0,
      preview,
      usage,
      canReply: false,
      canStop: status === "running",
      timeline: needFull
        ? foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: status, cwd, collabCtx, currentSessionId: fullId })
        : undefined,
      extra: {
        ...(dshTerminalDone ? { _logTerminalDone: true } : {}),
        ...(sizeLimitExceeded ? { sizeLimitExceeded: true } : {}),
        ...(parseError ? { parseError } : {}),
      },
    });
  });
}

export function loadDshSessionDetail(homeDir, sessionId, existingMeta = null, { collabCtx = null } = {}) {
  let zstdFile = existingMeta?._dshMeta?.zstdFile || existingMeta?.sourcePath || "";
  let size = existingMeta?._dshMeta?.size || existingMeta?.sourceSize || 0;
  let mtimeMs = existingMeta?.mtimeMs || 0;
  if (!zstdFile || !existsSync(zstdFile)) {
    const found = buildFastDshIndexEntries(homeDir, { limit: MAX_SESSIONS_PER_ENGINE }).find((x) => x.sessionId === sessionId);
    if (!found?._dshMeta?.zstdFile) return existingMeta || null;
    zstdFile = found._dshMeta.zstdFile;
    size = found._dshMeta.size;
    mtimeMs = found.mtimeMs;
  } else {
    try {
      const st = statSync(zstdFile);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {}
  }
  return parseSingleDshZstd(homeDir, { sessionId, dirName: sessionId, zstdFile, size, mtimeMs }, { needFull: true, collabCtx });
}

export function scanDshSessions(homeDir, detailTargetId = "") {
  const entries = buildFastDshIndexEntries(homeDir, { limit: MAX_SESSIONS_PER_ENGINE });
  if (!entries.length) return [];

  return entries.map((entry, idx) => {
    const needFull = detailTargetId === entry.id;
    const missingCache = !entry._dshMeta?.hasCache;
    if (needFull || (missingCache && idx < 16)) {
      const parsed = parseSingleDshZstd(
        homeDir,
        {
          sessionId: entry.sessionId,
          dirName: entry._dshMeta?.dirName || entry.sessionId,
          zstdFile: entry._dshMeta.zstdFile,
          size: entry._dshMeta.size,
          mtimeMs: entry.mtimeMs,
        },
        { needFull }
      );
      if (parsed) return { ...parsed, _dshMeta: entry._dshMeta };
    }
    return entry;
  });
}

export function scanDshSessionIds(homeDir, maxItems) {
  const sessRoot = path.join(homeDir, ".dsh", "sessions");
  if (!existsSync(sessRoot)) return [];
  const items = [];
  try {
    for (const wsSlug of readdirSync(sessRoot)) {
      const wsDir = path.join(sessRoot, wsSlug);
      let wst;
      try { wst = statSync(wsDir); } catch { continue; }
      if (!wst.isDirectory()) continue;
      for (const sDirName of readdirSync(wsDir)) {
        if (!sDirName.startsWith("session-") && !isUuid(sDirName)) continue;
        const zstdFile = path.join(wsDir, sDirName, "session.v4.jsonl.zstd");
        try {
          const zst = statSync(zstdFile);
          items.push({ sessionId: sDirName, mtimeMs: zst.mtimeMs });
        } catch {}
      }
    }
  } catch {
    return [];
  }
  return items
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxItems)
    .map((item) => ({ engine: "dsh", sessionId: item.sessionId, updatedAt: new Date(item.mtimeMs).toISOString() }));
}
