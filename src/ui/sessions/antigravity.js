import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { readAntigravityWorkspaceMap } from "../../agents/projects.js";
import { isUuid } from "../../agents/providers/bin-resolve.js";
import { sanitizeSensitiveText } from "../../agents/store.js";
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
  SUMMARY_CACHE,
  buildSessionSummary,
  extractAttachmentsFromContentBlocks,
  extractAttachmentsFromTextMetadata,
  extractQuotesFromTextMetadata,
  foldTimelineItems,
  loadJsonlSessionOptimized,
  mergeNormalizedAttachments,
  normalizeToolStep,
  readJsonLinesWindow,
  streamJsonLines,
  stripInjectedXml,
  stripResolvedQuoteTokens,
  summarizeTitle,
  withSummaryCache,
} from "./io-cache.js";

function isAskQuestionToolCall(tc) {
  if (!tc || typeof tc !== "object") return false;
  const name = String(tc.name || "").trim().toLowerCase();
  const type = String(tc.type || "").trim().toLowerCase();
  return (
    name === "ask_question" ||
    name === "cortex_step_type_ask_question" ||
    type === "cortex_step_type_ask_question"
  );
}

function isClosedAskStatus(val) {
  return /^(?:cancel(?:led|ed)?|error|failed)$/i.test(String(val || "").trim());
}

function extractAntigravitySystemMessageMeta(e) {
  if (!e || e.source !== "SYSTEM" || e.type !== "SYSTEM_MESSAGE") return null;
  const raw = String(e.content || "");
  if (!raw) return null;
  const innerMatch = raw.match(/<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i);
  const body = innerMatch ? innerMatch[1] : raw;
  const msgMatch = body.match(/^\[Message\]\s+timestamp=[^\n]*?\bsender=([^\s\n]+)\s+priority=[^\s\n]+\s+content=([\s\S]*)$/m);
  if (!msgMatch) return null;
  const sender = String(msgMatch[1] || "").trim();
  if (!sender) return null;
  const content = String(msgMatch[2] || "").trim();
  return {
    sender,
    isSystem: sender.toLowerCase() === "system",
    isParentUuid: isUuid(sender),
    content,
  };
}

export function extractAntigravitySystemUserMessage(e) {
  const meta = extractAntigravitySystemMessageMeta(e);
  return meta && meta.isSystem ? meta.content : "";
}

const isRunningToken = (val) => /^(?:running|pending|in_progress)$/i.test(String(val || "").trim());
const isWaitingToken = (val) => /(?:wait|pending_confirmation|requires_confirmation|pending_approval)/i.test(String(val || "").trim());

const MAX_OUTBOUND_COLLAB_HINTS = 12;
const ANTIGRAVITY_COLLAB_LINE_RE = /mesh\.mjs|agent_dispatch|agent_notify|agent_result|send_message|invoke_subagent|spawn_agent|send_input|wait_agent|"task"/i;

const EMPTY_ENTRY_TOOLS = Object.freeze([]);

function extractAntigravityEntryTools(e) {
  if (!e || typeof e !== "object") return EMPTY_ENTRY_TOOLS;
  if (e.type === "USER_INPUT" || e.type === "TOOL_RESPONSE" || e.source === "TOOL") {
    return EMPTY_ENTRY_TOOLS;
  }
  if (
    Array.isArray(e.tool_calls) &&
    !e.function_calls &&
    !e.tool_uses &&
    !e.tool_call &&
    !e.function_call
  ) {
    return e.tool_calls;
  }
  if (
    e.type === "PLANNER_RESPONSE" &&
    !e.tool_calls &&
    !e.function_calls &&
    !e.tool_uses &&
    !e.tool_call &&
    !e.function_call
  ) {
    return EMPTY_ENTRY_TOOLS;
  }
  const list = [];
  if (Array.isArray(e.tool_calls) && e.tool_calls.length > 0) list.push(...e.tool_calls);
  if (Array.isArray(e.function_calls) && e.function_calls.length > 0) list.push(...e.function_calls);
  if (Array.isArray(e.tool_uses) && e.tool_uses.length > 0) list.push(...e.tool_uses);
  if (e.tool_call && typeof e.tool_call === "object") list.push(e.tool_call);
  if (e.function_call && typeof e.function_call === "object") list.push(e.function_call);
  if (list.length > 0) return list;

  if (e.type === "CORTEX_STEP_TYPE_ASK_QUESTION") {
    return [
      {
        id: e.id || e.step_id || `ask_${e.step_index ?? ""}`,
        name: "ask_question",
        status: e.status || "",
        args: e.args ?? e.arguments ?? e.ask_question ?? e.payload ?? e,
      },
    ];
  }
  if (
    e.type === "TOOL_CALL" ||
    e.type === "FUNCTION_CALL" ||
    (typeof e.type === "string" &&
      /^CORTEX_STEP_TYPE_/i.test(e.type) &&
      e.type !== "CORTEX_STEP_TYPE_USER_INPUT" &&
      e.type !== "CORTEX_STEP_TYPE_PLANNER_RESPONSE" &&
      (e.name || e.tool_name || e.args !== undefined || e.arguments !== undefined || e.payload !== undefined))
  ) {
    return [
      {
        id: e.tool_call_id || e.call_id || e.id || e.step_id || `step_${e.step_index ?? ""}`,
        name: e.name || e.tool_name || String(e.type).replace(/^CORTEX_STEP_TYPE_/i, "").toLowerCase(),
        status: e.status || "",
        args: e.args ?? e.arguments ?? e.input ?? e.payload ?? "",
      },
    ];
  }
  return EMPTY_ENTRY_TOOLS;
}

function collectAntigravityOutboundHints(entryTools, target) {
  if (!Array.isArray(entryTools) || entryTools.length === 0) return;
  if (!Array.isArray(target?.outboundCollabHints)) return;
  const seen = target.seenOutRefs || (target.seenOutRefs = new Set());
  for (const tc of entryTools) {
    if (target.outboundCollabHints.length >= MAX_OUTBOUND_COLLAB_HINTS) break;
    const hints = extractCollabHintsFromCall(tc?.name || "tool", tc?.args ?? tc?.arguments ?? "");
    for (const cHint of hints) {
      if (target.outboundCollabHints.length >= MAX_OUTBOUND_COLLAB_HINTS) break;
      if (cHint?.targetRef && !seen.has(cHint.targetRef)) {
        seen.add(cHint.targetRef);
        target.outboundCollabHints.push(cHint);
      }
    }
    const rawOut = String(tc?.output ?? tc?.result ?? "");
    if (rawOut && rawOut.includes("conversationId")) {
      const m = rawOut.match(/"conversationId"\s*:\s*"([a-zA-Z0-9_-]{8,})"/);
      if (m && target.outboundCollabHints.length < MAX_OUTBOUND_COLLAB_HINTS) {
        const ref = `antigravity:${m[1]}`;
        if (!seen.has(ref)) {
          seen.add(ref);
          target.outboundCollabHints.push({ targetRef: ref, peerEngine: "antigravity", isSubagent: true });
        }
      }
    }
  }
}

function createAntigravityState({ wsInfo, id, logFile, needFull = false, collabCtx = null, headMeta = null, existingMeta = null } = {}) {
  const initialOutHints = Array.isArray(headMeta?.outboundCollabHints) ? [...headMeta.outboundCollabHints] : [];
  return {
    wsInfo,
    id,
    logFile,
    needFull,
    collabCtx,
    title: headMeta?.title || "",
    inboundCollabHint: headMeta?.inboundCollabHint || null,
    existingMeta,
    last: null,
    preview: "",
    model: "",
    contextTokens: 0,
    outputTokens: 0,
    totalOutputTokens: 0,
    rawItems: [],
    toolMap: new Map(),
    pendingToolIds: new Set(),
    pendingAskCall: null,
    outboundCollabHints: initialOutHints,
    seenOutRefs: new Set(initialOutHints.map((h) => h?.targetRef).filter(Boolean)),
  };
}

function processAntigravityLine(line, state) {
  if (!line) return;
  let e;
  try { e = JSON.parse(line); } catch { return; }
  state.last = e;
  const time = e.created_at || e.timestamp || "";
  const isDirectUser = e.source === "USER" || e.source === "USER_EXPLICIT" || e.type === "USER_INPUT";
  const sysMeta = isDirectUser ? null : extractAntigravitySystemMessageMeta(e);
  const systemUserContent = sysMeta?.isSystem ? sysMeta.content : "";
  const subagentParentContent = sysMeta?.isParentUuid ? sysMeta.content : "";
  const subagentInbound = sysMeta?.isParentUuid
    ? {
        taskId: "",
        fromRef: `antigravity:${sysMeta.sender}`,
        replyTo: `antigravity:${sysMeta.sender}`,
        isSubagent: true,
        bodyText: stripInjectedXml(subagentParentContent),
      }
    : null;
  if (subagentInbound && !state.inboundCollabHint) {
    state.inboundCollabHint = subagentInbound;
  }
  const userContent = isDirectUser ? String(e.content || "") : systemUserContent;
  const userAttachments = isDirectUser
    ? mergeNormalizedAttachments(
        Array.isArray(e.media) ? e.media : [],
        extractAttachmentsFromTextMetadata(e.content)
      )
    : [];
  const userQuotes = isDirectUser ? extractQuotesFromTextMetadata(e.content) : [];
  if (!state.title && (userContent || subagentParentContent || userAttachments.length > 0 || userQuotes.length > 0 || (e.type === "GENERIC" && e.source === "USER"))) {
    const titleSource = userContent || subagentParentContent || e.content || "";
    if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(titleSource);
    const cleanedTitleSource = userQuotes.length > 0 ? stripResolvedQuoteTokens(stripInjectedXml(titleSource), userQuotes) : titleSource;
    const titleFallback =
      userAttachments.length > 0
        ? userAttachments.map((a) => a.name).join(", ")
        : userQuotes.length > 0
        ? userQuotes[0].text
        : "";
    state.title = summarizeTitle(cleanedTitleSource, titleFallback);
  }
  if (e.model) state.model = String(e.model);
  const inTok = Number(e.input_tokens || 0) + Number(e.cache_read_tokens || 0);
  if (inTok > 0) state.contextTokens = inTok;
  const outTok = Number(e.output_tokens || 0);
  if (outTok > 0) {
    state.outputTokens = outTok;
    state.totalOutputTokens += outTok;
  }
  if (userContent || subagentParentContent || userAttachments.length > 0 || userQuotes.length > 0 || e.type === "PLANNER_RESPONSE" || e.type === "CORTEX_STEP_TYPE_ASK_QUESTION") {
    const rawPreviewSrc = userContent || subagentParentContent || e.content || "";
    const strippedPreview = stripInjectedXml(rawPreviewSrc);
    const c = (userQuotes.length > 0 ? stripResolvedQuoteTokens(strippedPreview, userQuotes) : strippedPreview)
      .replace(/\*\*|__|`/g, "")
      .replace(/^#+\s*/gm, "");
    if (c) state.preview = c.replace(/\s+/g, " ").trim().slice(0, 140);
    else if (userAttachments.length > 0) {
      state.preview = userAttachments.map((a) => a.name).join(", ").slice(0, 140);
    } else if (userQuotes.length > 0) {
      state.preview = userQuotes[0].text.replace(/\s+/g, " ").trim().slice(0, 140);
    }
  }

  const isAskStepEntry = e.type === "CORTEX_STEP_TYPE_ASK_QUESTION";
  const entryTools = extractAntigravityEntryTools(e);
  collectAntigravityOutboundHints(entryTools, state);

  if (isDirectUser || systemUserContent || subagentInbound) {
    if (state.pendingAskCall?.id) {
      state.pendingToolIds.delete(state.pendingAskCall.id);
    }
    state.pendingAskCall = null;
  } else if (e.type === "TASK_COMPLETE") {
    state.pendingToolIds.clear();
    state.pendingAskCall = null;
  } else if (e.type === "PLANNER_RESPONSE" || isAskStepEntry) {
    for (const tc of entryTools) {
      const tcId = String(tc?.id || "").trim();
      if (tcId) {
        const tcStat = String(tc?.status || "").trim().toUpperCase();
        if (tcStat === "DONE" || tcStat === "COMPLETED" || tcStat === "ERROR" || tcStat === "CANCELLED" || tcStat === "CANCELED") {
          state.pendingToolIds.delete(tcId);
        } else {
          state.pendingToolIds.add(tcId);
        }
      }
    }
    const askTc = [...entryTools]
      .reverse()
      .find((tc) => isAskQuestionToolCall(tc) && !isClosedAskStatus(tc?.status));
    if (askTc && !(isAskStepEntry && isClosedAskStatus(e.status))) {
      state.pendingAskCall = {
        id: String(askTc?.id || "").trim(),
        name: String(askTc?.name || "ask_question").trim() || "ask_question",
        args: askTc?.args ?? askTc?.arguments ?? e.args ?? e.arguments ?? "",
        promptFallback: String(e.content || ""),
        time,
      };
    } else {
      if (state.pendingAskCall?.id) {
        state.pendingToolIds.delete(state.pendingAskCall.id);
      }
      state.pendingAskCall = null;
    }
  } else if (e.type === "TOOL_RESPONSE" || e.source === "TOOL") {
    const rawOut = String(e.output ?? e.content ?? "");
    if (rawOut && rawOut.includes("conversationId") && Array.isArray(state.outboundCollabHints) && state.outboundCollabHints.length < MAX_OUTBOUND_COLLAB_HINTS) {
      const m = rawOut.match(/"conversationId"\s*:\s*"([a-zA-Z0-9_-]{8,})"/);
      if (m) {
        const ref = `antigravity:${m[1]}`;
        if (!state.seenOutRefs.has(ref)) {
          state.seenOutRefs.add(ref);
          state.outboundCollabHints.push({ targetRef: ref, peerEngine: "antigravity", isSubagent: true });
        }
      }
    }
    const tcId = String(e.tool_call_id || "").trim();
    if (tcId) {
      if (isRunningToken(e.status)) {
        state.pendingToolIds.add(tcId);
      } else {
        state.pendingToolIds.delete(tcId);
        if (state.pendingAskCall && state.pendingAskCall.id && tcId === state.pendingAskCall.id) {
          state.pendingAskCall = null;
        }
      }
    } else if (state.pendingAskCall && !state.pendingAskCall.id && (!e.name || isAskQuestionToolCall({ name: e.name }))) {
      state.pendingAskCall = null;
    }
  }

  if (!state.needFull) return;
  if (isDirectUser || systemUserContent || subagentInbound) {
    const itemText = subagentInbound ? subagentParentContent : userContent;
    if (itemText || userAttachments.length > 0 || userQuotes.length > 0) {
      state.rawItems.push({
        kind: "user",
        text: itemText,
        ...(userAttachments.length > 0 ? { attachments: userAttachments } : {}),
        ...(userQuotes.length > 0 ? { quotes: userQuotes } : {}),
        ...(subagentInbound ? { inboundCollab: subagentInbound } : {}),
        time,
      });
    }
  } else if (e.type === "PLANNER_RESPONSE" || isAskStepEntry || entryTools.length > 0) {
    if (e.thought || e.thinking) {
      state.rawItems.push({ kind: "thinking", text: e.thought || e.thinking, time });
    }
    if (e.content) {
      state.rawItems.push({
        kind: "assistant",
        text: e.content,
        isStageReply: entryTools.length > 0,
        time,
      });
    }
    for (const tc of entryTools) {
      const step = normalizeToolStep(
        {
          id: tc?.id || tc?.call_id || tc?.tool_call_id || "",
          name: tc?.name || tc?.tool_name || tc?.function?.name || "tool",
          arguments: tc?.args ?? tc?.arguments ?? tc?.input ?? tc?.parameters ?? tc?.function?.arguments ?? "",
          time,
        },
        state.wsInfo?.cwd || ""
      );
      const toolItem = { kind: "tool", ...step };
      state.rawItems.push(toolItem);
      if (toolItem.id) state.toolMap.set(toolItem.id, toolItem);
    }
  } else if (
    (e.type === "TOOL_RESPONSE" || e.type === "FUNCTION_RESPONSE" || e.source === "TOOL") &&
    (e.tool_call_id || e.call_id || e.function_call_id)
  ) {
    const target = state.toolMap.get(String(e.tool_call_id || e.call_id || e.function_call_id));
    if (target) {
      enrichToolStepWithOutput(target, e.content ?? e.output ?? e.response ?? "", {
        isError: Boolean(e.is_error || e.status === "ERROR"),
        sanitize: sanitizeSensitiveText,
      });
    }
  }
}

function resolveAntigravityStatus(state, mtimeMs) {
  const ageMs = Date.now() - mtimeMs;
  const last = state.last;
  const lastToolCalls = Array.isArray(last?.tool_calls) ? last.tool_calls : [];
  const hasRunningToolStep = Boolean(
    state.pendingToolIds.size > 0 ||
      isRunningToken(last?.status) ||
      lastToolCalls.some((tc) => isRunningToken(tc?.status))
  );
  const hasWaitingToolStep = Boolean(
    isWaitingToken(last?.status) || lastToolCalls.some((tc) => isWaitingToken(tc?.status))
  );
  const agTerminalDone = Boolean(
    !hasWaitingToolStep &&
      last &&
      (last.type === "TASK_COMPLETE" ||
        (last.type === "PLANNER_RESPONSE" &&
          lastToolCalls.length === 0 &&
          last.status === "DONE" &&
          !hasRunningToolStep))
  );
  let status = "ready";
  let pendingQuestion = null;
  if (last) {
    if (state.pendingAskCall && ageMs < 86_400_000) {
      status = "waiting";
      const parsedAsk = extractAskQuestionsPayload(state.pendingAskCall.args, {
        sanitize: sanitizeSensitiveText,
        fallbackPrompt: stripInjectedXml(state.pendingAskCall.promptFallback || ""),
      });
      if (parsedAsk && parsedAsk.questions.length > 0) {
        pendingQuestion = {
          toolName: state.pendingAskCall.name || "ask_question",
          stepId: state.pendingAskCall.id || "",
          time: state.pendingAskCall.time || "",
          questions: parsedAsk.questions,
        };
        if (!state.preview || last.type === "CORTEX_STEP_TYPE_ASK_QUESTION" || !String(last.content || "").trim()) {
          const firstQ = parsedAsk.questions[0]?.question || "";
          if (firstQ) state.preview = firstQ.replace(/\s+/g, " ").trim().slice(0, 140);
        }
      }
    } else if (hasWaitingToolStep && ageMs < 86_400_000) {
      status = "waiting";
    } else if (ageMs < ACTIVE_MTIME_WINDOW_MS && (!agTerminalDone || hasRunningToolStep)) {
      status = "running";
    }
  }
  return { status, agTerminalDone, pendingQuestion };
}

function finalizeAntigravityState(state, { mtimeMs, size = 0, foldedTimeline } = {}) {
  const { status, agTerminalDone, pendingQuestion } = resolveAntigravityStatus(state, mtimeMs);
  const resolvedCwd = state.wsInfo?.cwd || state.existingMeta?.cwd || "";
  const title = state.title || state.existingMeta?.title || summarizeTitle(state.preview, `会话 ${state.id.slice(0, 8)}`);
  const effModel = state.model || state.existingMeta?.usage?.model || "";
  const effContext = state.contextTokens || state.existingMeta?.usage?.contextTokens || 0;
  const effOutput = state.outputTokens || state.existingMeta?.usage?.outputTokens || 0;
  const effTotal = state.totalOutputTokens > 0
    ? Math.max(effContext + state.totalOutputTokens, state.existingMeta?.usage?.totalTokens || 0)
    : state.existingMeta?.usage?.totalTokens || 0;
  const usage =
    effModel || effContext > 0 || effOutput > 0
      ? {
          ...(effModel ? { model: effModel } : {}),
          ...(effContext > 0 ? { contextTokens: effContext } : {}),
          ...(effOutput > 0 ? { outputTokens: effOutput } : {}),
          ...(effTotal > 0 ? { totalTokens: effTotal } : {}),
        }
      : undefined;

  return buildSessionSummary({
    engine: "antigravity",
    sessionId: state.id,
    title,
    cwd: resolvedCwd,
    projectName: state.wsInfo?.projectName || state.existingMeta?.projectName,
    status,
    mtimeMs,
    sourcePath: state.logFile,
    sourceMtimeMs: mtimeMs,
    sourceSize: size,
    preview: state.preview,
    usage,
    canReply: true,
    canStop: status === "running" || status === "waiting",
    timeline: state.needFull
      ? foldedTimeline !== undefined
        ? foldedTimeline
        : foldTimelineItems(state.rawItems, {
            maxItems: 0,
            sessionStatus: status,
            cwd: resolvedCwd,
            collabCtx: state.collabCtx,
            currentSessionId: `antigravity:${state.id}`,
          })
      : undefined,
    extra: {
      ...(pendingQuestion ? { pendingQuestion } : {}),
      ...(agTerminalDone ? { _logTerminalDone: true } : {}),
      ...(state.inboundCollabHint?.fromRef ? { inboundCollabHint: state.inboundCollabHint } : {}),
      ...(state.outboundCollabHints.length > 0 ? { outboundCollabHints: state.outboundCollabHints } : {}),
    },
  });
}

export function parseAntigravityEntries(linesOrStream, { wsInfo, id, logFile, mtimeMs, size = 0, needFull = false, collabCtx = null } = {}) {
  const state = createAntigravityState({ wsInfo, id, logFile, needFull, collabCtx });

  let resolvedMtime = mtimeMs;
  let resolvedSize = size;
  if (typeof linesOrStream === "function") {
    const st = linesOrStream((line) => processAntigravityLine(line, state));
    if (st?.mtimeMs) resolvedMtime = st.mtimeMs;
    if (st?.size >= 0) resolvedSize = st.size;
  } else {
    for (const line of linesOrStream.headLines || []) {
      if (state.title && !ANTIGRAVITY_COLLAB_LINE_RE.test(line)) continue;
      try {
        const obj = JSON.parse(line);
        const isDirectUser = obj.source === "USER" || obj.source === "USER_EXPLICIT" || obj.type === "USER_INPUT";
        const sysMeta = isDirectUser ? null : extractAntigravitySystemMessageMeta(obj);
        const sysUser = sysMeta?.isSystem || sysMeta?.isParentUuid ? sysMeta.content : "";
        if (sysMeta?.isParentUuid && !state.inboundCollabHint) {
          state.inboundCollabHint = {
            taskId: "",
            fromRef: `antigravity:${sysMeta.sender}`,
            replyTo: `antigravity:${sysMeta.sender}`,
            isSubagent: true,
            bodyText: stripInjectedXml(sysMeta.content),
          };
        }
        if (!state.title && (isDirectUser || sysUser || (obj.type === "GENERIC" && obj.source === "USER"))) {
          const srcTxt = sysUser || obj.content || "";
          if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(srcTxt);
          state.title = summarizeTitle(srcTxt);
        }
        collectAntigravityOutboundHints(extractAntigravityEntryTools(obj), state);
      } catch {}
    }
    for (const line of linesOrStream.tailLines || []) {
      processAntigravityLine(line, state);
    }
  }

  return finalizeAntigravityState(state, { mtimeMs: resolvedMtime, size: resolvedSize });
}

function parseSingleAntigravityDir(d, wsInfo, needFull = false, { collabCtx = null } = {}) {
  return withSummaryCache(`ag:${d.logFile}`, d.mtimeMs, needFull, () => {
    if (needFull) {
      return parseAntigravityEntries((onLine) => streamJsonLines(d.logFile, onLine), {
        wsInfo,
        id: d.id,
        logFile: d.logFile,
        mtimeMs: d.mtimeMs,
        size: d.size || 0,
        needFull: true,
        collabCtx,
      });
    }
    const win = readJsonLinesWindow(d.logFile, {
      headBytes: 131072,
      tailBytes: 65536,
    });
    return parseAntigravityEntries(win, {
      wsInfo,
      id: d.id,
      logFile: d.logFile,
      mtimeMs: win.mtimeMs || d.mtimeMs,
      size: win.size || d.size || 0,
      needFull: false,
      collabCtx,
    });
  });
}

export function loadAntigravitySessionDetail(
  homeDir,
  sessionId,
  existingMeta = null,
  { collabCtx = null, tailOnly = false, tailLimit = DEFAULT_DETAIL_PAGE_LIMIT, allowIncremental = true } = {}
) {
  const full = path.join(homeDir, ".gemini", "antigravity", "brain", sessionId);
  const logCompact = path.join(full, ".system_generated", "logs", "transcript.jsonl");
  const logFull = path.join(full, ".system_generated", "logs", "transcript_full.jsonl");
  const logFile =
    existingMeta?.sourcePath && existsSync(existingMeta.sourcePath)
      ? existingMeta.sourcePath
      : existsSync(logCompact)
      ? logCompact
      : existsSync(logFull)
      ? logFull
      : "";
  if (!logFile) return null;
  try {
    const wsInfo = existingMeta?.cwd
      ? { cwd: existingMeta.cwd, projectName: existingMeta.projectName || path.basename(existingMeta.cwd) }
      : readAntigravityWorkspaceMap(homeDir).get(sessionId);
    return loadJsonlSessionOptimized({
      cacheKey: `ag:${logFile}`,
      filePath: logFile,
      tailOnly,
      tailLimit,
      allowIncremental,
      headBytes: 32768,
      createHeadMeta: () => ({ title: "", inboundCollabHint: null, done: false }),
      extractHeadLine: (line, headMeta) => {
        try {
          const obj = JSON.parse(line);
          const isDirectUser = obj.source === "USER" || obj.source === "USER_EXPLICIT" || obj.type === "USER_INPUT";
          const sysMeta = isDirectUser ? null : extractAntigravitySystemMessageMeta(obj);
          const sysUser = sysMeta?.isSystem || sysMeta?.isParentUuid ? sysMeta.content : "";
          if (sysMeta?.isParentUuid && !headMeta.inboundCollabHint) {
            headMeta.inboundCollabHint = {
              taskId: "",
              fromRef: `antigravity:${sysMeta.sender}`,
              replyTo: `antigravity:${sysMeta.sender}`,
              isSubagent: true,
              bodyText: stripInjectedXml(sysMeta.content),
            };
          }
          if (!headMeta.title && (isDirectUser || sysUser || (obj.type === "GENERIC" && obj.source === "USER"))) {
            const srcTxt = sysUser || obj.content || "";
            if (!headMeta.inboundCollabHint) headMeta.inboundCollabHint = parseInboundCollabHeader(srcTxt);
            headMeta.title = summarizeTitle(srcTxt);
            if (headMeta.title) headMeta.done = true;
          }
        } catch {}
      },
      createParserState: (headMeta) =>
        createAntigravityState({ wsInfo, id: sessionId, logFile, needFull: true, collabCtx, headMeta, existingMeta }),
      processLine: processAntigravityLine,
      resolveStatus: (state, st) => resolveAntigravityStatus(state, st.mtimeMs).status,
      getFoldOptions: (state, status) => ({
        sessionStatus: status,
        cwd: state.wsInfo?.cwd || state.existingMeta?.cwd || "",
        collabCtx,
        currentSessionId: `antigravity:${sessionId}`,
      }),
      finalizeSession: (state, { st, foldedTimeline }) =>
        finalizeAntigravityState(state, { mtimeMs: st.mtimeMs, size: st.size, foldedTimeline }),
    });
  } catch {
    return null;
  }
}

const ANTIGRAVITY_DIR_CACHE = new Map();

function statQuiet(filePath) {
  try {
    return statSync(filePath, { throwIfNoEntry: false }) || null;
  } catch {
    return null;
  }
}

export function scanAntigravitySessions(homeDir, detailTargetId = "") {
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  if (!existsSync(brainDir)) return [];
  let dirs = [];
  try {
    const names = readdirSync(brainDir).filter((name) => isUuid(name));
    let dirCache = ANTIGRAVITY_DIR_CACHE.get(brainDir);
    if (!dirCache) {
      dirCache = new Map();
      if (ANTIGRAVITY_DIR_CACHE.size > 8) ANTIGRAVITY_DIR_CACHE.clear();
      ANTIGRAVITY_DIR_CACHE.set(brainDir, dirCache);
    }
    const seen = new Set();
    for (const name of names) {
      seen.add(name);
      const full = path.join(brainDir, name);
      const cached = dirCache.get(name);
      let logFile = "";
      let mtimeMs = 0;
      let size = 0;

      if (cached && cached.logFile) {
        const st = statQuiet(cached.logFile);
        if (st) {
          logFile = cached.logFile;
          mtimeMs = st.mtimeMs;
          size = st.size || 0;
        }
      } else if (cached && cached.logFile === "") {
        const dirSt = statQuiet(full);
        if (dirSt && dirSt.mtimeMs === cached.dirMtimeMs) {
          continue;
        }
      }

      if (!logFile) {
        const logCompact = path.join(full, ".system_generated", "logs", "transcript.jsonl");
        let st = statQuiet(logCompact);
        if (st) {
          logFile = logCompact;
          mtimeMs = st.mtimeMs;
          size = st.size || 0;
        } else {
          const logFull = path.join(full, ".system_generated", "logs", "transcript_full.jsonl");
          st = statQuiet(logFull);
          if (st) {
            logFile = logFull;
            mtimeMs = st.mtimeMs;
            size = st.size || 0;
          }
        }
        if (logFile) {
          dirCache.set(name, { logFile, dirMtimeMs: 0 });
        } else {
          const dirSt = statQuiet(full);
          dirCache.set(name, { logFile: "", dirMtimeMs: dirSt ? dirSt.mtimeMs : 0 });
          continue;
        }
      }

      dirs.push({ id: name, full, logFile, mtimeMs, size });
    }
    if (dirCache.size > seen.size) {
      for (const key of dirCache.keys()) {
        if (!seen.has(key)) dirCache.delete(key);
      }
    }
    dirs = dirs.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_SESSIONS_PER_ENGINE);
  } catch {
    return [];
  }

  const wsMap = readAntigravityWorkspaceMap(homeDir);
  return dirs.map((d, idx) => {
    const wsInfo = wsMap.get(d.id);
    const needFull = detailTargetId === `antigravity:${d.id}`;
    if (!needFull && idx >= 48) {
      const hit = SUMMARY_CACHE.get(`ag:${d.logFile}`);
      if (hit && hit.mtimeMs === d.mtimeMs) {
        return { ...hit.summary };
      }
      const resolvedCwd = wsInfo?.cwd || "";
      return buildSessionSummary({
        engine: "antigravity",
        sessionId: d.id,
        title: wsInfo?.projectName ? `${wsInfo.projectName} · ${d.id.slice(0, 8)}` : `会话 ${d.id.slice(0, 8)}`,
        cwd: resolvedCwd,
        projectName: wsInfo?.projectName,
        status: "ready",
        mtimeMs: d.mtimeMs,
        sourcePath: d.logFile,
        sourceMtimeMs: d.mtimeMs,
        sourceSize: d.size,
        preview: "",
        canReply: true,
        canStop: false,
      });
    }
    return parseSingleAntigravityDir(d, wsInfo, needFull);
  });
}

export function scanAntigravitySessionIds(homeDir, maxItems) {
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  if (!existsSync(brainDir)) return [];
  try {
    return readdirSync(brainDir)
      .filter((name) => isUuid(name))
      .map((name) => {
        const full = path.join(brainDir, name);
        try {
          const st = statSync(full);
          return st.isDirectory() ? { sessionId: name, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, maxItems)
      .map((item) => ({ engine: "antigravity", sessionId: item.sessionId, updatedAt: new Date(item.mtimeMs).toISOString() }));
  } catch {
    return [];
  }
}
