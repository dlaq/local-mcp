import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { sanitizeSensitiveText } from "../../agents/store.js";
import { listArmedEngineSessions, readArmedEngineSession } from "../../agents/zcode-inbox.js";
import { isPlaceholderModelName } from "../copy.js";
import {
  enrichToolStepWithOutput,
  extractAskQuestionsPayload,
  extractCollabHintsFromCall,
  parseInboundCollabHeader,
} from "../tool-normalizer.js";
import {
  ACTIVE_MTIME_WINDOW_MS,
  DEFAULT_DETAIL_PAGE_LIMIT,
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  extractAttachmentsFromContentBlocks,
  extractAttachmentsFromTextMetadata,
  extractContentText,
  foldTimelineItems,
  loadJsonlSessionOptimized,
  mergeNormalizedAttachments,
  normalizeToolStep,
  readJsonLinesWindow,
  streamJsonLines,
  stripInjectedXml,
  summarizeTitle,
  withSummaryCache,
} from "./io-cache.js";

function createClaudeState({ filePath, sessionId, needFull = false, collabCtx = null, headMeta = null, existingMeta = null } = {}) {
  return {
    filePath,
    sessionId,
    needFull,
    collabCtx,
    existingMeta,
    cwd: headMeta?.cwd || existingMeta?.cwd || "",
    customTitle: headMeta?.customTitle || "",
    firstPrompt: headMeta?.firstPrompt || "",
    inboundCollabHint: headMeta?.inboundCollabHint || null,
    preview: "",
    lastTurnRole: "",
    model: "",
    contextTokens: 0,
    outputTokens: 0,
    rawItems: [],
    toolMap: new Map(),
    outboundCollabHints: [],
    seenOutRefs: new Set(),
    pendingAskCall: null,
    pendingPlanCall: null,
  };
}

function processClaudeLine(line, state, isTailOrFull = true) {
  if (!line) return;
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  if (!state.cwd && obj.cwd) state.cwd = String(obj.cwd);
  if (obj.type === "custom-title" && obj.customTitle) state.customTitle = String(obj.customTitle);
  if (!state.firstPrompt && obj.type === "user" && obj.message?.content) {
    const txt = extractContentText(obj.message.content);
    if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(txt);
    const clean = summarizeTitle(txt);
    if (clean) state.firstPrompt = clean;
  }
  if (!isTailOrFull) return;

  const time = obj.timestamp || "";
  if (obj.type === "user" && obj.message) {
    const content = obj.message.content;
    if (Array.isArray(content)) {
      for (const c of content) {
        const isResultBlock =
          c?.type === "tool_result" ||
          c?.type === "server_tool_result" ||
          c?.type === "web_search_tool_result" ||
          c?.type === "mcp_tool_result" ||
          c?.type === "tool_call_result" ||
          c?.type === "function_call_output" ||
          (typeof c?.type === "string" && /(?:tool_result|call_output)$/i.test(c.type));
        const refId = String(c?.tool_use_id || c?.call_id || "");
        if (isResultBlock && refId) {
          if (state.pendingAskCall && state.pendingAskCall.id === refId) {
            state.pendingAskCall = null;
          }
          if (state.pendingPlanCall && state.pendingPlanCall.id === refId) {
            state.pendingPlanCall = null;
          }
          if (state.needFull) {
            const target = state.toolMap.get(refId);
            if (target) {
              const rawOut = c.content ?? c.output ?? c.result ?? "";
              const outStr = extractContentText(rawOut) || (typeof rawOut === "string" ? rawOut : JSON.stringify(rawOut));
              enrichToolStepWithOutput(target, outStr, {
                isError: Boolean(c.is_error || c.error),
                sanitize: sanitizeSensitiveText,
              });
            }
          }
        }
      }
    }
    const isToolResultOnly =
      Array.isArray(content) &&
      content.length > 0 &&
      content.every(
        (c) =>
          c?.type === "tool_result" ||
          c?.type === "server_tool_result" ||
          c?.type === "mcp_tool_result" ||
          (typeof c?.type === "string" && /(?:tool_result|call_output)$/i.test(c.type))
      );
    if (!isToolResultOnly) {
      const rawTxt = extractContentText(content);
      const txt = stripInjectedXml(rawTxt);
      const userAttachments = mergeNormalizedAttachments(
        extractAttachmentsFromContentBlocks(content),
        extractAttachmentsFromTextMetadata(rawTxt)
      );
      if (txt || userAttachments.length > 0) {
        state.lastTurnRole = "user";
        state.pendingAskCall = null;
        state.pendingPlanCall = null;
        state.preview = (txt || userAttachments.map((a) => a.name).join(", ")).replace(/\s+/g, " ").slice(0, 140);
        if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(txt);
        if (state.needFull) {
          state.rawItems.push({
            kind: "user",
            text: txt,
            ...(userAttachments.length > 0 ? { attachments: userAttachments } : {}),
            time,
          });
        }
      }
    }
  } else if (obj.type === "assistant" && obj.message) {
    if (obj.message.model && !isPlaceholderModelName(obj.message.model)) {
      state.model = String(obj.message.model);
    }
    const u = obj.message.usage;
    if (u && typeof u === "object") {
      const inTok =
        Number(u.input_tokens || 0) +
        Number(u.cache_read_input_tokens || 0) +
        Number(u.cache_creation_input_tokens || 0);
      if (inTok > 0) state.contextTokens = inTok;
      if (Number(u.output_tokens || 0) > 0) state.outputTokens = Number(u.output_tokens);
    }
    const content = obj.message.content;
    if (Array.isArray(content)) {
      const isClaudeToolUseBlock = (b) =>
        b?.type === "tool_use" ||
        b?.type === "server_tool_use" ||
        b?.type === "mcp_tool_use" ||
        b?.type === "tool_call" ||
        b?.type === "function_call" ||
        (typeof b?.type === "string" && /(?:tool_use|tool_call|function_call)$/i.test(b.type));
      const hasToolUse = content.some(isClaudeToolUseBlock);
      for (const block of content) {
        if ((block?.type === "thinking" || block?.type === "redacted_thinking") && (block.thinking || block.text) && state.needFull) {
          state.rawItems.push({ kind: "thinking", text: block.thinking || block.text, time });
        } else if (isClaudeToolUseBlock(block)) {
          const toolName = block.name || block.tool_name || block.function?.name || block.type || "tool";
          const toolArgs = block.input ?? block.arguments ?? block.args ?? block.function?.arguments ?? {};
          const lowTool = String(toolName).trim().toLowerCase();
          const callId = String(block.id || block.call_id || "").trim();
          if (lowTool === "askuserquestion" || lowTool === "ask_user_question" || lowTool === "ask_question") {
            state.pendingAskCall = { id: callId, name: toolName, args: toolArgs, time };
          } else if (lowTool === "exitplanmode" || lowTool === "exit_plan_mode") {
            state.pendingPlanCall = { id: callId, name: toolName, args: toolArgs, time };
          }
          state.lastTurnRole = "tool_use";
          if (state.outboundCollabHints.length < 12) {
            for (const cHint of extractCollabHintsFromCall(toolName, toolArgs)) {
              if (state.outboundCollabHints.length >= 12) break;
              if (cHint?.targetRef && !state.seenOutRefs.has(cHint.targetRef)) {
                state.seenOutRefs.add(cHint.targetRef);
                state.outboundCollabHints.push(cHint);
              }
            }
          }
          if (state.needFull) {
            const step = normalizeToolStep(
              {
                id: block.id || block.call_id || "",
                name: toolName,
                arguments: toolArgs,
                time,
              },
              state.cwd
            );
            const toolItem = { kind: "tool", ...step };
            state.rawItems.push(toolItem);
            if (toolItem.id) state.toolMap.set(toolItem.id, toolItem);
          }
        } else if (block?.type === "text" && block.text) {
          const clean = stripInjectedXml(block.text);
          if (clean) {
            state.lastTurnRole = "assistant";
            state.preview = clean.replace(/\s+/g, " ").slice(0, 140);
            if (state.needFull) {
              state.rawItems.push({
                kind: "assistant",
                text: clean,
                isStageReply: hasToolUse,
                time,
              });
            }
          }
        }
      }
    } else if (typeof content === "string") {
      const clean = stripInjectedXml(content);
      if (clean) {
        state.lastTurnRole = "assistant";
        state.preview = clean.replace(/\s+/g, " ").slice(0, 140);
        if (state.needFull) state.rawItems.push({ kind: "assistant", text: clean, time });
      }
    }
  }
}

function resolveClaudeStatus(state, mtimeMs) {
  const ageMs = Date.now() - mtimeMs;
  const claudeTerminalDone = state.lastTurnRole === "assistant" && !state.pendingAskCall && !state.pendingPlanCall;
  let status = "ready";
  let pendingQuestion = null;
  let pendingPermission = null;

  if (state.pendingAskCall && ageMs < 86_400_000) {
    const parsedAsk = extractAskQuestionsPayload(state.pendingAskCall.args, {
      sanitize: sanitizeSensitiveText,
    });
    if (parsedAsk && parsedAsk.questions.length > 0) {
      status = "waiting";
      pendingQuestion = {
        engine: "claude",
        toolName: state.pendingAskCall.name || "AskUserQuestion",
        stepId: state.pendingAskCall.id || "",
        time: state.pendingAskCall.time || "",
        questions: parsedAsk.questions,
      };
    }
  } else if (state.pendingPlanCall && ageMs < 86_400_000) {
    status = "waiting";
    pendingPermission = {
      engine: "claude",
      requestId: `claude_plan:${state.pendingPlanCall.id || state.sessionId}`,
      interactionType: "plan_approval",
      kind: "plan_approval",
      title: "Approve plan and start execution?",
      allowDenyInstruction: true,
      options: [
        { optionId: "allow_once", kind: "allow_once", allow: true, labelKey: "planApprove", name: "Approve Plan" },
        { optionId: "deny", kind: "reject_once", allow: false, labelKey: "planReject", name: "Request Changes" },
      ],
    };
  } else if (ageMs < ACTIVE_MTIME_WINDOW_MS && (state.lastTurnRole === "user" || state.lastTurnRole === "tool_use")) {
    status = "running";
  }
  return { status, claudeTerminalDone, pendingQuestion, pendingPermission };
}

function finalizeClaudeState(state, { mtimeMs, size = 0, foldedTimeline } = {}) {
  const fullId = `claude:${state.sessionId}`;
  const { status, claudeTerminalDone, pendingQuestion, pendingPermission } = resolveClaudeStatus(state, mtimeMs);
  const title =
    summarizeTitle(state.customTitle) ||
    state.firstPrompt ||
    state.existingMeta?.title ||
    (state.cwd ? `${path.basename(state.cwd)} · ${state.sessionId.slice(0, 8)}` : `Claude ${state.sessionId.slice(0, 8)}`);

  const rawModel = state.model || state.existingMeta?.usage?.model || "";
  const effModel = isPlaceholderModelName(rawModel) ? "" : rawModel;
  const effCtx = state.contextTokens || state.existingMeta?.usage?.contextTokens || 0;
  const effOut = state.outputTokens || state.existingMeta?.usage?.outputTokens || 0;

  const usage =
    effModel || effCtx > 0 || effOut > 0
      ? {
          ...(effModel ? { model: effModel } : {}),
          ...(effCtx > 0 ? { contextTokens: effCtx } : {}),
          ...(effCtx > 0 ? { contextWindow: 200000 } : {}),
          ...(effOut > 0 ? { outputTokens: effOut } : {}),
        }
      : undefined;

  return buildSessionSummary({
    engine: "claude",
    sessionId: state.sessionId,
    title,
    cwd: state.cwd,
    status,
    mtimeMs,
    sourcePath: state.filePath,
    sourceMtimeMs: mtimeMs,
    sourceSize: size,
    preview: state.preview,
    usage,
    canReply: true,
    canStop: false,
    timeline: state.needFull
      ? foldedTimeline !== undefined
        ? foldedTimeline
        : foldTimelineItems(state.rawItems, {
            maxItems: 0,
            sessionStatus: status,
            cwd: state.cwd,
            collabCtx: state.collabCtx,
            currentSessionId: fullId,
          })
      : undefined,
    extra: {
      ...(pendingQuestion ? { pendingQuestion } : {}),
      ...(pendingPermission ? { pendingPermission } : {}),
      ...(claudeTerminalDone ? { _logTerminalDone: true } : {}),
      ...(state.inboundCollabHint?.fromRef ? { inboundCollabHint: state.inboundCollabHint } : {}),
      ...(state.outboundCollabHints.length > 0 ? { outboundCollabHints: state.outboundCollabHints } : {}),
    },
  });
}

export function parseSingleClaudeJsonl(f, { sessionId, needFull = false, collabCtx = null } = {}) {
  return withSummaryCache(`claude:${f.full}`, f.mtimeMs, needFull, () => {
    const state = createClaudeState({ filePath: f.full, sessionId, needFull, collabCtx });
    let resolvedMtime = Number(f.mtimeMs) || 0;
    let resolvedSize = Number(f.size) || 0;

    if (needFull) {
      const st = streamJsonLines(f.full, (line) => processClaudeLine(line, state, true));
      if (st.mtimeMs) resolvedMtime = st.mtimeMs;
      if (st.size >= 0) resolvedSize = st.size;
    } else {
      const win = readJsonLinesWindow(f.full, {
        headBytes: 32768,
        tailBytes: 49152,
      });
      if (win.mtimeMs) resolvedMtime = win.mtimeMs;
      if (win.size >= 0) resolvedSize = win.size;
      for (const line of win.headLines) processClaudeLine(line, state, false);
      for (const line of win.tailLines) processClaudeLine(line, state, true);
    }

    return finalizeClaudeState(state, { mtimeMs: resolvedMtime, size: resolvedSize });
  });
}

export function loadClaudeSessionDetail(
  homeDir,
  sessionId,
  existingMeta = null,
  { collabCtx = null, tailOnly = false, tailLimit = DEFAULT_DETAIL_PAGE_LIMIT, allowIncremental = true } = {}
) {
  let filePath = existingMeta?.sourcePath || "";
  if (filePath && !existsSync(filePath)) filePath = "";
  if (!filePath) {
    const projectsRoot = path.join(homeDir, ".claude", "projects");
    if (existsSync(projectsRoot)) {
      try {
        for (const proj of readdirSync(projectsRoot)) {
          const candidate = path.join(projectsRoot, proj, `${sessionId}.jsonl`);
          if (existsSync(candidate)) {
            filePath = candidate;
            break;
          }
        }
      } catch {}
    }
  }
  if (!filePath) return null;
  try {
    const base = loadJsonlSessionOptimized({
      cacheKey: `claude:${filePath}`,
      filePath,
      tailOnly,
      tailLimit,
      allowIncremental,
      headBytes: 65536,
      createHeadMeta: () => ({
        cwd: existingMeta?.cwd || "",
        customTitle: "",
        firstPrompt: "",
        inboundCollabHint: null,
        done: false,
      }),
      extractHeadLine: (line, headMeta) => {
        try {
          const obj = JSON.parse(line);
          if (!headMeta.cwd && obj.cwd) headMeta.cwd = String(obj.cwd);
          if (obj.type === "custom-title" && obj.customTitle) headMeta.customTitle = String(obj.customTitle);
          if (!headMeta.firstPrompt && obj.type === "user" && obj.message?.content) {
            const txt = extractContentText(obj.message.content);
            if (!headMeta.inboundCollabHint) headMeta.inboundCollabHint = parseInboundCollabHeader(txt);
            const clean = summarizeTitle(txt);
            if (clean) headMeta.firstPrompt = clean;
          }
          if (headMeta.cwd && (headMeta.customTitle || headMeta.firstPrompt)) headMeta.done = true;
        } catch {}
      },
      createParserState: (headMeta) =>
        createClaudeState({ filePath, sessionId, needFull: true, collabCtx, headMeta, existingMeta }),
      processLine: (line, state) => processClaudeLine(line, state, true),
      resolveStatus: (state, st) => resolveClaudeStatus(state, st.mtimeMs).status,
      getFoldOptions: (state, status) => ({
        sessionStatus: status,
        cwd: state.cwd,
        collabCtx,
        currentSessionId: `claude:${sessionId}`,
      }),
      finalizeSession: (state, { st, foldedTimeline }) =>
        finalizeClaudeState(state, { mtimeMs: st.mtimeMs, size: st.size, foldedTimeline }),
    });
    if (!base) return null;
    const claudeInboxRoot = path.join(homeDir, ".local-mcp", "mesh-inbox", "claude");
    const armed = readArmedEngineSession("claude", sessionId, { inboxRoot: claudeInboxRoot });
    return {
      ...base,
      inboxArmed: Boolean(armed),
      ...(armed?.pid ? { watcherPid: armed.pid } : {}),
    };
  } catch {
    return null;
  }
}

export function scanClaudeSessions(homeDir, detailTargetId = "", { collabCtx = null } = {}) {
  const projectsRoot = path.join(homeDir, ".claude", "projects");
  if (!existsSync(projectsRoot)) return [];
  const candidates = [];
  try {
    for (const proj of readdirSync(projectsRoot)) {
      const pDir = path.join(projectsRoot, proj);
      let st;
      try { st = statSync(pDir); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const f of readdirSync(pDir)) {
        if (!f.endsWith(".jsonl")) continue;
        const full = path.join(pDir, f);
        try {
          const fst = statSync(full);
          if (fst.size > 0) candidates.push({ full, name: f, mtimeMs: fst.mtimeMs, size: fst.size });
        } catch {}
      }
    }
  } catch {
    return [];
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const claudeInboxRoot = path.join(homeDir, ".local-mcp", "mesh-inbox", "claude");
  return candidates.slice(0, MAX_SESSIONS_PER_ENGINE).map((f) => {
    const sessionId = f.name.replace(/\.jsonl$/i, "");
    const fullId = `claude:${sessionId}`;
    const needFull = detailTargetId === fullId;
    const armed = readArmedEngineSession("claude", sessionId, { inboxRoot: claudeInboxRoot });
    const base = parseSingleClaudeJsonl(f, { sessionId, needFull, collabCtx: needFull ? collabCtx : null });
    return {
      ...base,
      inboxArmed: Boolean(armed),
      ...(armed?.pid ? { watcherPid: armed.pid } : {}),
    };
  });
}

export function scanClaudeSessionIds(homeDir, maxItems) {
  const projectsRoot = path.join(homeDir, ".claude", "projects");
  const items = [];
  if (existsSync(projectsRoot)) {
    try {
      for (const proj of readdirSync(projectsRoot)) {
        const pDir = path.join(projectsRoot, proj);
        let st;
        try { st = statSync(pDir); } catch { continue; }
        if (!st.isDirectory()) continue;
        for (const f of readdirSync(pDir)) {
          if (!f.endsWith(".jsonl")) continue;
          const full = path.join(pDir, f);
          try {
            const fst = statSync(full);
            if (fst.size > 0) {
              items.push({ sessionId: f.replace(/\.jsonl$/i, ""), mtimeMs: fst.mtimeMs });
            }
          } catch {}
        }
      }
    } catch {}
  }
  const armed = listArmedEngineSessions("claude", { homeDir });
  for (const a of armed) {
    if (a?.session) items.push({ sessionId: a.session, mtimeMs: a.heartbeatAt || Date.now() });
  }
  return items
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxItems)
    .map((item) => ({ engine: "claude", sessionId: item.sessionId, updatedAt: new Date(item.mtimeMs).toISOString() }));
}
