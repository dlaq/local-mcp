import { mergeCollabStepsInTurn } from "./collab-nodes.js";
import { normalizeToolStep, parseInboundCollabHeader } from "./tool-normalizer.js";

function defaultStripXml(raw) {
  return String(raw || "").trim();
}

function defaultSanitize(raw) {
  return String(raw || "");
}

function stripInlineMarkdownForHeadline(text) {
  return String(text || "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)/gm, "")
    .trim();
}

function summarizeThinkingPreview(text, stripXml = defaultStripXml) {
  const clean = stripInlineMarkdownForHeadline(stripXml(text));
  if (!clean) return "";
  const firstLine = clean.split(/\r?\n/).find((l) => l.trim()) || clean;
  return firstLine.trim().slice(0, 120);
}

function summarizeCommentaryPreview(text) {
  const clean = stripInlineMarkdownForHeadline(text).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > 140 ? `${clean.slice(0, 137)}...` : clean;
}

function cleanStepIdToken(raw) {
  return String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_.-]/g, "_")
    .slice(0, 72);
}

function resolveInboundCollab(parsedHeader, collabCtx) {
  if (!parsedHeader) return null;
  const fromRef = parsedHeader.fromRef || parsedHeader.replyTo || "";
  const resolved = fromRef && collabCtx?.resolveSessionRef ? collabCtx.resolveSessionRef(fromRef) : null;
  const taskRec = parsedHeader.taskId && collabCtx?.tasksById ? collabCtx.tasksById.get(parsedHeader.taskId) : null;
  const senderEngine =
    resolved?.engine ||
    (fromRef.includes(":") ? fromRef.split(":")[0].toLowerCase() : "") ||
    (taskRec?.fromAgent?.includes(":") ? taskRec.fromAgent.split(":")[0].toLowerCase() : "");
  const senderTitle =
    (resolved?.title && resolved.title !== resolved.sessionId ? resolved.title : "") ||
    fromRef ||
    taskRec?.fromAgent ||
    "Agent";

  return {
    taskId: parsedHeader.taskId || "",
    fromRef,
    replyTo: parsedHeader.replyTo || "",
    fromId: resolved?.canNavigate ? resolved.id : "",
    fromEngine: senderEngine === "ag" ? "antigravity" : senderEngine,
    fromTitle: senderTitle,
    canNavigate: Boolean(resolved?.canNavigate && resolved?.id),
    isApprovalNotice: Boolean(parsedHeader.isApprovalNotice),
  };
}

function sliceStepsPreservingCollab(items, limit = 48) {
  if (!Array.isArray(items) || items.length <= limit) return items;
  const tailStart = Math.max(0, items.length - limit);
  const tail = items.slice(tailStart);
  const seen = new Set(tail);
  const seenIds = new Set(tail.map((s) => s?.stepId || s?.id).filter(Boolean));
  const earlyCollabs = [];
  for (let i = 0; i < tailStart; i += 1) {
    const st = items[i];
    if (st?.stepKind !== "collab") continue;
    const sid = st.stepId || st.id;
    if (seen.has(st) || (sid && seenIds.has(sid))) continue;
    seen.add(st);
    if (sid) seenIds.add(sid);
    earlyCollabs.push(st);
  }
  return earlyCollabs.length > 0 ? [...earlyCollabs, ...tail] : tail;
}

/**
 * Fold raw chronological timeline items into DSH / Codex turn-level process groups
 * with unified stage replies, merged cross-session collaboration nodes, and stable stepIds.
 */
export function foldTimelineItems(rawItems, opts = {}) {
  const maxItems = typeof opts === "number" ? opts : opts.maxItems !== undefined ? opts.maxItems : 48;
  const sessionStatus = typeof opts === "object" && opts ? opts.sessionStatus || "ready" : "ready";
  const cwd = typeof opts === "object" && opts ? opts.cwd || "" : "";
  const collabCtx = typeof opts === "object" && opts ? opts.collabCtx || null : null;
  const currentSessionId = typeof opts === "object" && opts ? opts.currentSessionId || "" : "";
  const stripXml = typeof opts === "object" && typeof opts?.stripInjectedXml === "function" ? opts.stripInjectedXml : defaultStripXml;
  const sanitize = typeof opts === "object" && typeof opts?.sanitize === "function" ? opts.sanitize : defaultSanitize;

  // Partition raw items into turns bounded by user messages
  const turns = [];
  let currentTurn = { user: null, items: [], explicitDurationMs: 0 };

  for (const item of Array.isArray(rawItems) ? rawItems : []) {
    if (!item) continue;
    if (item.kind === "turn_duration" && Number.isFinite(item.durationMs) && item.durationMs > 0) {
      currentTurn.explicitDurationMs = Math.max(currentTurn.explicitDurationMs, Math.round(item.durationMs));
      continue;
    }
    if (item.kind === "user") {
      if (currentTurn.user || currentTurn.items.length > 0) {
        turns.push(currentTurn);
      }
      currentTurn = { user: item, items: [], explicitDurationMs: 0 };
      continue;
    }
    currentTurn.items.push(item);
  }
  if (currentTurn.user || currentTurn.items.length > 0) {
    turns.push(currentTurn);
  }

  const folded = [];
  const usedStepIds = new Set();
  let groupOrdinal = Math.max(0, Number(opts?.groupOrdinalOffset) || 0);

  const assignUniqueStepId = (preferred, fallbackPrefix) => {
    const clean = cleanStepIdToken(preferred);
    if (clean && !usedStepIds.has(clean)) {
      usedStepIds.add(clean);
      return clean;
    }
    let candidate = clean ? `${clean}_${fallbackPrefix}` : fallbackPrefix;
    let salt = 1;
    while (usedStepIds.has(candidate)) {
      candidate = `${fallbackPrefix}_${salt++}`;
    }
    usedStepIds.add(candidate);
    return candidate;
  };

  const forceNotLastTurn = Boolean(typeof opts === "object" && opts?.forceNotLastTurn);

  for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
    const turn = turns[tIdx];
    const isLastTurn = !forceNotLastTurn && tIdx === turns.length - 1;
    const hasNextUserTurn = forceNotLastTurn || !isLastTurn;
    const isTurnActive = Boolean(isLastTurn && (sessionStatus === "running" || sessionStatus === "waiting"));

    if (turn.user) {
      let cleanUserText = stripXml(turn.user.text || "");
      const userAttachments =
        Array.isArray(turn.user.attachments) && turn.user.attachments.length > 0 ? turn.user.attachments : [];
      const userQuotes =
        Array.isArray(turn.user.quotes) && turn.user.quotes.length > 0 ? turn.user.quotes : [];
      if (userQuotes.length > 0 && cleanUserText) {
        for (const q of userQuotes) {
          const token = String(q?.token || "").trim();
          if (!token) continue;
          const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          cleanUserText = cleanUserText.replace(new RegExp(`[ \\t]*${escaped}[ \\t]*`, "g"), " ");
        }
        cleanUserText = cleanUserText
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n[ \t]+/g, "\n")
          .replace(/[ \t]{2,}/g, " ")
          .replace(/^\s*\n+|\n+\s*$/g, "")
          .trim();
      }
      if (cleanUserText || userAttachments.length > 0 || userQuotes.length > 0) {
        const parsedInbound = parseInboundCollabHeader(cleanUserText);
        const displayText = parsedInbound ? stripXml(parsedInbound.bodyText) || cleanUserText : cleanUserText;
        const inboundCollab = parsedInbound
          ? resolveInboundCollab(parsedInbound, collabCtx)
          : turn.user.inboundCollab
          ? resolveInboundCollab(turn.user.inboundCollab, collabCtx)
          : null;
        const prev = folded[folded.length - 1];
        const sameAttachments =
          (!prev?.attachments?.length && userAttachments.length === 0) ||
          (prev?.attachments?.length === userAttachments.length &&
            userAttachments.every(
              (a, idx) => prev.attachments[idx]?.path === a?.path && prev.attachments[idx]?.url === a?.url
            ));
        const sameQuotes =
          (!prev?.quotes?.length && userQuotes.length === 0) ||
          (prev?.quotes?.length === userQuotes.length &&
            userQuotes.every((q, idx) => prev.quotes[idx]?.text === q?.text));
        if (!prev || prev.kind !== "user" || prev.text !== displayText || !sameAttachments || !sameQuotes) {
          const userTruncated = displayText.length > 8000;
          folded.push({
            kind: "user",
            text: userTruncated ? displayText.slice(0, 8000) : displayText,
            ...(userAttachments.length > 0 ? { attachments: userAttachments } : {}),
            ...(userQuotes.length > 0 ? { quotes: userQuotes } : {}),
            ...(userTruncated ? { truncated: true, originalChars: displayText.length } : {}),
            ...(inboundCollab ? { inboundCollab } : {}),
            time: turn.user.time || "",
          });
        }
      }
    }

    // Separate process items vs concluding final assistant reply in this turn
    const turnItems = turn.items;
    let lastNonAssistantIdx = -1;
    for (let i = turnItems.length - 1; i >= 0; i -= 1) {
      const k = turnItems[i]?.kind;
      if (k === "tool" || k === "thinking" || k === "thought") {
        lastNonAssistantIdx = i;
        break;
      }
    }

    const processRaw = [];
    const finalReplies = [];

    for (let i = 0; i < turnItems.length; i += 1) {
      const it = turnItems[i];
      if (!it) continue;
      if (it.kind === "thinking" || it.kind === "thought") {
        const cleanThink = stripXml(it.text || "");
        if (!cleanThink) continue;
        processRaw.push({ kind: "thinking", text: cleanThink, time: it.time || it.timestamp || "" });
        continue;
      }
      if (it.kind === "tool") {
        processRaw.push(it);
        continue;
      }
      if (it.kind === "assistant") {
        const cleanText = stripXml(it.text || "");
        if (!cleanText) continue;
        const hasLaterProcess = i < lastNonAssistantIdx;
        const treatAsStage =
          hasLaterProcess ||
          Boolean(it.isStageReply && (isTurnActive || lastNonAssistantIdx > i || turnItems.slice(i + 1).some((x) => x?.kind === "assistant")));
        if (treatAsStage) {
          processRaw.push({ kind: "commentary", text: cleanText, time: it.time || "" });
        } else {
          finalReplies.push({ kind: "assistant", text: cleanText, isStageReply: false, time: it.time || "" });
        }
      }
    }

    const hasFinalOutput = finalReplies.length > 0;
    const rawSteps = [];
    let groupStartTime = "";
    let groupEndTime = "";

    for (const pItem of processRaw) {
      const itemTime = pItem.time || pItem.timestamp || "";
      if (!groupStartTime && itemTime) groupStartTime = itemTime;
      if (itemTime) groupEndTime = itemTime;

      if (pItem.kind === "thinking") {
        const prevStep = rawSteps[rawSteps.length - 1];
        if (prevStep && prevStep.stepKind === "thinking") {
          prevStep.text = `${prevStep.text}\n\n${pItem.text}`.slice(0, 64000);
          prevStep.preview = summarizeThinkingPreview(prevStep.text, stripXml);
          prevStep.hasDetail = prevStep.text.length > 180;
          prevStep.payloadBytes = Buffer.byteLength(prevStep.text, "utf8");
        } else {
          const textVal = pItem.text.slice(0, 64000);
          rawSteps.push({
            stepKind: "thinking",
            text: textVal,
            preview: summarizeThinkingPreview(textVal, stripXml),
            hasDetail: textVal.length > 180,
            payloadBytes: Buffer.byteLength(textVal, "utf8"),
            time: itemTime,
          });
        }
      } else if (pItem.kind === "commentary") {
        const prevStep = rawSteps[rawSteps.length - 1];
        if (prevStep && prevStep.stepKind === "commentary") {
          prevStep.text = `${prevStep.text}\n\n${pItem.text}`.slice(0, 64000);
          prevStep.preview = summarizeCommentaryPreview(prevStep.text);
        } else {
          const textVal = pItem.text.slice(0, 64000);
          rawSteps.push({
            stepKind: "commentary",
            text: textVal,
            preview: textVal.slice(0, 520),
            headline: summarizeCommentaryPreview(textVal),
            hasDetail: textVal.length > 220,
            payloadBytes: Buffer.byteLength(textVal, "utf8"),
            time: itemTime,
          });
        }
      } else if (pItem.kind === "tool") {
        rawSteps.push(pItem.stepKind === "tool" ? { ...pItem } : normalizeToolStep(pItem, cwd, { sanitize }));
      }
    }

    if (rawSteps.length > 0) {
      const mergedSteps = mergeCollabStepsInTurn(rawSteps, collabCtx, { currentSessionId });
      const currentGroupIdx = groupOrdinal++;

      for (let sIdx = 0; sIdx < mergedSteps.length; sIdx += 1) {
        const st = mergedSteps[sIdx];
        const prefix =
          st.stepKind === "thinking"
            ? `g${currentGroupIdx}_think_${sIdx}`
            : st.stepKind === "commentary"
            ? `g${currentGroupIdx}_note_${sIdx}`
            : st.stepKind === "collab"
            ? `g${currentGroupIdx}_collab_${sIdx}`
            : `g${currentGroupIdx}_step_${sIdx}`;
        st.stepId = assignUniqueStepId(st.stepId || st.id, prefix);
        if (!st.id && st.stepKind === "tool") st.id = st.stepId;
      }

      const opSteps = mergedSteps.filter((s) => s.stepKind === "tool" || s.stepKind === "collab");
      const collabSteps = mergedSteps.filter((s) => s.stepKind === "collab");
      const thinkingSteps = mergedSteps.filter((s) => s.stepKind === "thinking");
      const commentarySteps = mergedSteps.filter((s) => s.stepKind === "commentary");

      // Silent recovered-error denoising
      for (let i = 0; i < opSteps.length; i += 1) {
        if (opSteps[i].status === "error") {
          const laterOk = opSteps.slice(i + 1).some((t) => t.status === "ok");
          if (laterOk || (hasFinalOutput && sessionStatus !== "error")) {
            opSteps[i].recovered = true;
          }
        }
      }

      const catMap = new Map();
      for (const t of opSteps) {
        const cat = t.category || t.variant || "others";
        catMap.set(cat, (catMap.get(cat) || 0) + 1);
      }
      const categories = Array.from(catMap.entries())
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count);

      let durationMs = turn.explicitDurationMs;
      if (!durationMs && groupStartTime && groupEndTime) {
        const delta = Date.parse(groupEndTime) - Date.parse(groupStartTime);
        if (Number.isFinite(delta) && delta >= 1000 && delta < 7_200_000) {
          durationMs = delta;
        }
      }
      if (!durationMs) {
        durationMs = opSteps.reduce((acc, t) => acc + (t.durationMs || 0), 0);
      }

      const lastStep = mergedSteps[mergedSteps.length - 1];
      const latestSummary =
        lastStep.stepKind === "tool" || lastStep.stepKind === "collab"
          ? { variant: lastStep.variant || "others", text: lastStep.summary || lastStep.target || "" }
          : lastStep.stepKind === "commentary"
          ? { variant: "commentary", text: lastStep.headline || summarizeCommentaryPreview(lastStep.text || lastStep.preview || "") }
          : { variant: "thinking", text: lastStep.preview || "" };

      const unrecoveredError = opSteps.some((t) => t.status === "error" && !t.recovered);
      const isLiveGroup = Boolean(isTurnActive);
      const settled = Boolean(!isTurnActive && (hasFinalOutput || hasNextUserTurn));

      if (isLiveGroup && !hasFinalOutput && lastStep && (lastStep.stepKind === "tool" || lastStep.stepKind === "collab") && !lastStep.outputPreview && lastStep.status === "ok") {
        lastStep.status = "running";
      }

      const slicedSteps = sliceStepsPreservingCollab(mergedSteps, 48);
      const slicedOps = sliceStepsPreservingCollab(opSteps, 48);
      const omittedStepsCount = Math.max(0, mergedSteps.length - slicedSteps.length);

      folded.push({
        kind: "process_group",
        count: opSteps.length,
        collabCount: collabSteps.length,
        stepCount: mergedSteps.length,
        thinkingCount: thinkingSteps.length,
        commentaryCount: commentarySteps.length,
        categories,
        durationMs,
        active: isLiveGroup,
        settled,
        hasNextUserTurn,
        hasFinalOutput,
        unrecoveredError,
        latestSummary,
        ...(omittedStepsCount > 0 ? { stepsTruncated: true, omittedStepsCount } : {}),
        steps: slicedSteps,
        tools: slicedOps,
        time: groupEndTime || groupStartTime || "",
      });
    }

    for (const ans of finalReplies) {
      const prev = folded[folded.length - 1];
      if (prev && prev.kind === "assistant" && prev.text === ans.text) continue;
      const ansTruncated = ans.text.length > 8000;
      folded.push({
        kind: "assistant",
        text: ansTruncated ? ans.text.slice(0, 8000) : ans.text,
        ...(ansTruncated ? { truncated: true, originalChars: ans.text.length } : {}),
        isStageReply: false,
        time: ans.time || "",
      });
    }
  }

  return maxItems > 0 ? folded.slice(-maxItems) : folded;
}
