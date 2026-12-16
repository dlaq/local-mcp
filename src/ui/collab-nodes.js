import { parseInboundCollabHeader } from "./tool-normalizer.js";

function shortSessionLabel(engine, sessionId) {
  const eng = String(engine || "").trim();
  const sid = String(sessionId || "").trim();
  if (eng && sid) return `${eng}:${sid.slice(0, 8)}`;
  return sid ? sid.slice(0, 12) : eng || "agent";
}

function summarizeText(raw, maxLen = 64) {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}...` : clean;
}

function mapRemoteTaskStatus(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "working" || s === "running" || s === "in_progress") return "running";
  if (s === "input_required" || s === "waiting") return "waiting";
  if (s === "failed" || s === "error" || s === "cancelled" || s === "declined") return "error";
  if (s === "completed" || s === "done" || s === "ok") return "ok";
  return "";
}

/**
 * Build a fast cross-session lookup index and sidebar collaboration badges
 * from discovered sessions, agentHub tasks, and registered agents.
 */
export function buildSessionCollaborationContext({ sessions = [], tasks = [], registered = [] } = {}) {
  const sessionsById = new Map();
  const sessionsBySid = new Map();
  const shortIndex = new Map();
  const registeredByAgentId = new Map();
  const tasksById = new Map();

  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s?.id) continue;
    const entry = {
      id: s.id,
      sessionId: s.sessionId || s.id,
      engine: String(s.engine || "").toLowerCase(),
      title: s.title || s.sessionId || s.id,
      status: s.status || "ready",
      updatedAt: s.updatedAt || "",
      mtimeMs: Number(s.mtimeMs) || Date.parse(s.updatedAt || 0) || 0,
    };
    sessionsById.set(entry.id, entry);
    if (entry.sessionId && !sessionsBySid.has(entry.sessionId)) {
      sessionsBySid.set(entry.sessionId, entry);
    }
    const shortPref = `${entry.engine}:${entry.sessionId.slice(0, 8)}`.toLowerCase();
    if (!shortIndex.has(shortPref)) shortIndex.set(shortPref, entry);
    if (entry.engine === "antigravity") {
      const agPref = `ag:${entry.sessionId.slice(0, 8)}`.toLowerCase();
      if (!shortIndex.has(agPref)) shortIndex.set(agPref, entry);
    }
  }

  for (const r of Array.isArray(registered) ? registered : []) {
    if (!r?.agentId) continue;
    registeredByAgentId.set(String(r.agentId).toLowerCase(), r);
  }

  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t?.taskId) continue;
    tasksById.set(String(t.taskId), t);
  }

  function resolveSessionRef(rawRef, hintEngine = "") {
    const ref = String(rawRef || "").trim();
    const engHint = String(hintEngine || "").trim().toLowerCase();
    if (!ref) return null;

    if (sessionsById.has(ref)) {
      return { ...sessionsById.get(ref), canNavigate: true };
    }
    if (sessionsBySid.has(ref)) {
      return { ...sessionsBySid.get(ref), canNavigate: true };
    }
    if (engHint && sessionsById.has(`${engHint}:${ref}`)) {
      return { ...sessionsById.get(`${engHint}:${ref}`), canNavigate: true };
    }

    const lowerRef = ref.toLowerCase();
    if (shortIndex.has(lowerRef)) {
      return { ...shortIndex.get(lowerRef), canNavigate: true };
    }

    const colonIdx = ref.indexOf(":");
    if (colonIdx > 0) {
      const pfxEngine = ref.slice(0, colonIdx).toLowerCase();
      const pfxSid = ref.slice(colonIdx + 1).trim();
      const normEngine = pfxEngine === "ag" ? "antigravity" : pfxEngine;
      if (sessionsById.has(`${normEngine}:${pfxSid}`)) {
        return { ...sessionsById.get(`${normEngine}:${pfxSid}`), canNavigate: true };
      }
      if (pfxSid.length >= 6) {
        for (const s of sessionsById.values()) {
          if (s.engine === normEngine && s.sessionId.toLowerCase().startsWith(pfxSid.toLowerCase())) {
            return { ...s, canNavigate: true };
          }
        }
      }
    }

    const reg = registeredByAgentId.get(lowerRef);
    if (reg) {
      const regEngine = String(reg.engine || engHint || "custom").toLowerCase();
      const targetSid = String(reg.targetId || "").trim();
      if (targetSid && sessionsById.has(`${regEngine}:${targetSid}`)) {
        return { ...sessionsById.get(`${regEngine}:${targetSid}`), canNavigate: true };
      }
      if (targetSid && sessionsBySid.has(targetSid)) {
        return { ...sessionsBySid.get(targetSid), canNavigate: true };
      }
      return {
        id: targetSid ? `${regEngine}:${targetSid}` : `agent:${reg.agentId}`,
        sessionId: targetSid || reg.agentId,
        engine: regEngine,
        title: reg.agentId,
        status: reg.status === "busy" ? "running" : "ready",
        canNavigate: false,
      };
    }

    return null;
  }

  // Build sidebar collaboration summaries per session from hub tasks + scanned session hints
  const collabSummaryBySession = new Map();
  const recordedEdgeKeys = new Set();
  const ensureSummary = (sid) => {
    let cur = collabSummaryBySession.get(sid);
    if (!cur) {
      cur = { dispatchedCount: 0, runningCount: 0, receivedCount: 0, peers: [], _peerIds: new Set() };
      collabSummaryBySession.set(sid, cur);
    }
    return cur;
  };

  const recordEdge = ({ fromResolved, fromRaw = "", fromEngine = "", toResolved, toRaw = "", toEngine = "", toFallbackTitle = "", status = "ok", dedupeKey = "" }) => {
    const taskUiState = mapRemoteTaskStatus(status) || "ok";
    const isRunning = taskUiState === "running" || taskUiState === "waiting";
    const toPeerKey = toResolved?.id || toRaw;
    const fromPeerKey = fromResolved?.id || fromRaw;
    if (dedupeKey && recordedEdgeKeys.has(dedupeKey)) return;
    if (dedupeKey) recordedEdgeKeys.add(dedupeKey);

    if (fromResolved?.canNavigate && fromResolved.id !== toResolved?.id) {
      const outEdge = `out:${fromResolved.id}->${toPeerKey}`;
      const isHint = !dedupeKey;
      if (!isHint || !recordedEdgeKeys.has(outEdge)) {
        recordedEdgeKeys.add(outEdge);
        const sum = ensureSummary(fromResolved.id);
        sum.dispatchedCount += 1;
        if (isRunning) sum.runningCount += 1;
        if (toPeerKey && !sum._peerIds.has(toPeerKey) && sum.peers.length < 4) {
          sum._peerIds.add(toPeerKey);
          sum.peers.push({
            id: toResolved?.id || "",
            title: toResolved?.title || toFallbackTitle || toRaw,
            engine: toResolved?.engine || toEngine || "custom",
            direction: "outbound",
            status: taskUiState,
          });
        }
      }
    }

    if (toResolved?.canNavigate && toResolved.id !== fromResolved?.id) {
      const inEdge = `in:${toResolved.id}<-${fromPeerKey}`;
      const isHint = !dedupeKey;
      if (!isHint || !recordedEdgeKeys.has(inEdge)) {
        recordedEdgeKeys.add(inEdge);
        const sum = ensureSummary(toResolved.id);
        sum.receivedCount += 1;
        if (fromPeerKey && !sum._peerIds.has(fromPeerKey) && sum.peers.length < 4) {
          sum._peerIds.add(fromPeerKey);
          sum.peers.push({
            id: fromResolved?.id || "",
            title: fromResolved?.title || fromRaw,
            engine: fromResolved?.engine || fromEngine || "",
            direction: "inbound",
            status: taskUiState,
          });
        }
      }
    }
  };

  for (const t of Array.isArray(tasks) ? tasks : []) {
    const fromRaw = String(t.fromSession || t.fromAgent || "").trim();
    const toRaw = t.sessionId ? `${t.engine || "custom"}:${t.sessionId}` : String(t.targetAgent || "").trim();
    const fromResolved = fromRaw && fromRaw !== "web-ui" && fromRaw !== "external" ? resolveSessionRef(fromRaw) : null;
    const toResolved = toRaw ? resolveSessionRef(toRaw, t.engine) : null;
    const isRealCrossSession = Boolean(
      (fromResolved && toResolved && fromResolved.id !== toResolved.id) ||
        (fromRaw && fromRaw !== "web-ui" && fromRaw !== "external" && toResolved)
    );
    if (!isRealCrossSession) continue;

    recordEdge({
      fromResolved,
      fromRaw,
      toResolved,
      toRaw,
      toEngine: t.engine,
      toFallbackTitle: t.title,
      status: t.status,
      dedupeKey: t.taskId ? `task:${t.taskId}` : "",
    });
  }

  // Fallback for historical/offline sessions scanned from disk
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s?.id) continue;
    const toResolved = { ...s, canNavigate: true };
    const inHint = s.inboundCollabHint?.fromRef ? s.inboundCollabHint : null;
    if (inHint?.fromRef) {
      const fromResolved = resolveSessionRef(inHint.fromRef, inHint.fromEngine);
      recordEdge({
        fromResolved,
        fromRaw: inHint.fromRef,
        fromEngine: inHint.fromEngine || "",
        toResolved,
        toRaw: s.id,
        toEngine: s.engine || "",
        toFallbackTitle: s.title || s.id,
        status: s.status,
      });
    }
    for (const outHint of Array.isArray(s.outboundCollabHints) ? s.outboundCollabHints : []) {
      if (!outHint?.targetRef) continue;
      const peerResolved = resolveSessionRef(outHint.targetRef, outHint.peerEngine);
      if (peerResolved?.id === s.id) continue;
      recordEdge({
        fromResolved: toResolved,
        fromRaw: s.id,
        fromEngine: s.engine || "",
        toResolved: peerResolved,
        toRaw: outHint.targetRef,
        toEngine: outHint.peerEngine || "",
        toFallbackTitle: outHint.targetRef,
        status: peerResolved?.status || s.status,
      });
    }
  }

  const subagentParentByChild = new Map();
  const subagentsByParent = new Map();
  const linkSubagent = (parentEntry, childEntry) => {
    if (!parentEntry?.id || !childEntry?.id || parentEntry.id === childEntry.id) return;
    if (!subagentParentByChild.has(childEntry.id)) {
      subagentParentByChild.set(childEntry.id, {
        parentId: parentEntry.id,
        parentTitle: parentEntry.title || parentEntry.sessionId || parentEntry.id,
        parentEngine: parentEntry.engine || "",
      });
    }
    let childMap = subagentsByParent.get(parentEntry.id);
    if (!childMap) {
      childMap = new Map();
      subagentsByParent.set(parentEntry.id, childMap);
    }
    if (!childMap.has(childEntry.id)) {
      childMap.set(childEntry.id, {
        id: childEntry.id,
        sessionId: childEntry.sessionId || childEntry.id,
        engine: childEntry.engine || "",
        title: childEntry.title || childEntry.sessionId || childEntry.id,
        status: childEntry.status || "ready",
        updatedAt: childEntry.updatedAt || "",
        mtimeMs: Number(childEntry.mtimeMs) || 0,
      });
    }
  };

  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s?.id) continue;
    const childEntry = sessionsById.get(s.id) || s;
    const inHint = s.inboundCollabHint?.fromRef ? s.inboundCollabHint : null;
    if (inHint?.isSubagent && inHint.fromRef) {
      const parentResolved = resolveSessionRef(inHint.fromRef, inHint.fromEngine || s.engine);
      if (parentResolved?.canNavigate && parentResolved.id !== s.id) {
        linkSubagent(parentResolved, childEntry);
      }
    } else if (s.isSubagent && s.parentSessionId) {
      const parentResolved = resolveSessionRef(s.parentSessionId, s.parentEngine || s.engine);
      if (parentResolved?.canNavigate && parentResolved.id !== s.id) {
        linkSubagent(parentResolved, childEntry);
      }
    }
    for (const outHint of Array.isArray(s.outboundCollabHints) ? s.outboundCollabHints : []) {
      if (!outHint?.isSubagent || !outHint?.targetRef) continue;
      const childResolved = resolveSessionRef(outHint.targetRef, outHint.peerEngine || s.engine);
      if (childResolved?.canNavigate && childResolved.id !== s.id) {
        linkSubagent(childEntry, childResolved);
      }
    }
  }

  for (const [parentId, childMap] of subagentsByParent.entries()) {
    const items = Array.from(childMap.values())
      .sort((a, b) => {
        const aAct = a.status === "running" || a.status === "waiting" ? 1 : 0;
        const bAct = b.status === "running" || b.status === "waiting" ? 1 : 0;
        if (aAct !== bAct) return bAct - aAct;
        return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      })
      .map(({ mtimeMs: _ignoreMtime, ...rest }) => rest);
    const runningSubagentCount = items.filter((c) => c.status === "running" || c.status === "waiting").length;
    const sum = ensureSummary(parentId);
    sum.subagents = items.slice(0, 24);
    sum.subagentCount = items.length;
    sum.runningSubagentCount = runningSubagentCount;
    if (runningSubagentCount > sum.runningCount) {
      sum.runningCount = runningSubagentCount;
    }
  }

  for (const [sid, sum] of collabSummaryBySession.entries()) {
    delete sum._peerIds;
    collabSummaryBySession.set(sid, sum);
  }

  return {
    sessionsById,
    sessionsBySid,
    tasksById,
    registeredByAgentId,
    resolveSessionRef,
    collabSummaryBySession,
    subagentParentByChild,
    subagentsByParent,
  };
}

/**
 * Merge repeated cross-session dispatch / notify / result polling steps within
 * a single turn's process group into unified collaboration nodes.
 */
export function mergeCollabStepsInTurn(steps, collabCtx = null, { currentSessionId = "" } = {}) {
  const inputSteps = Array.isArray(steps) ? steps : [];
  if (!inputSteps.length) return [];

  const taskToPeer = new Map();
  const groupByPeer = new Map();
  const out = [];

  for (const step of inputSteps) {
    if (!step || step.stepKind !== "tool" || !step.collab) {
      out.push(step);
      continue;
    }

    const baseCollab = step.collab;
    const calls =
      Array.isArray(baseCollab.extraCalls) && baseCollab.extraCalls.length > 0
        ? [baseCollab, ...baseCollab.extraCalls]
        : [baseCollab];
    const baseStepId = step.stepId || step.id || "";
    const baseId = step.id || step.stepId || "";

    for (let callIdx = 0; callIdx < calls.length; callIdx += 1) {
      const c = calls[callIdx];
      if (!c) continue;
      const effId = calls.length > 1 && baseId ? `${baseId}__p${callIdx + 1}` : baseId;
      const effStepId = calls.length > 1 && baseStepId ? `${baseStepId}__p${callIdx + 1}` : baseStepId;

      const taskRecord = c.taskId && collabCtx?.tasksById ? collabCtx.tasksById.get(c.taskId) : null;
      const effectiveEngine = c.engine || taskRecord?.engine || "";
      const effectiveSid = c.sessionId || taskRecord?.sessionId || "";
      const effectiveTarget =
        (effectiveSid && effectiveEngine ? `${effectiveEngine}:${effectiveSid}` : "") ||
        c.targetRef ||
        taskRecord?.targetAgent ||
        "";
      const effectiveFrom = c.fromRef || "";
      const primaryRef = c.direction === "inbound" ? effectiveFrom || effectiveTarget : effectiveTarget || effectiveFrom;

      let resolved = collabCtx?.resolveSessionRef ? collabCtx.resolveSessionRef(primaryRef, effectiveEngine) : null;
      if (!resolved && effectiveSid && collabCtx?.resolveSessionRef) {
        resolved = collabCtx.resolveSessionRef(effectiveSid, effectiveEngine);
      }

      let peerKey = "";
      if (c.taskId && taskToPeer.has(c.taskId)) {
        peerKey = taskToPeer.get(c.taskId);
      } else if (resolved?.id) {
        peerKey = `sess:${resolved.id}`;
      } else if (effectiveSid) {
        peerKey = `sess:${effectiveEngine || "agent"}:${effectiveSid}`;
      } else if (primaryRef) {
        peerKey = `ref:${primaryRef.toLowerCase()}`;
      } else if (c.taskId) {
        peerKey = `task:${c.taskId}`;
      } else {
        peerKey = `role:${(c.title || step.name || "agent").toLowerCase()}`;
      }

      if (c.taskId) {
        taskToPeer.set(c.taskId, peerKey);
      }

      let bucket = groupByPeer.get(peerKey);
      if (!bucket) {
        const peerId = resolved?.canNavigate && resolved.id !== currentSessionId ? resolved.id : "";
        const peerSessionId = resolved?.sessionId || effectiveSid || "";
        const peerEngine = resolved?.engine || effectiveEngine || (c.actionKind === "subagent" ? "subagent" : "");
        const peerTitle =
          (resolved?.title && resolved.title !== resolved.sessionId ? resolved.title : "") ||
          c.title ||
          (taskRecord?.title && !String(taskRecord.title).startsWith("Task ") ? taskRecord.title : "") ||
          resolved?.title ||
          shortSessionLabel(peerEngine, peerSessionId) ||
          primaryRef ||
          step.name;

        bucket = {
          stepKind: "collab",
          id: effId,
          stepId: effStepId,
          name: "agent_collab",
          canonicalName: "agent_collab",
          category: "agent",
          variant: "agent",
          title: peerTitle,
          target: peerTitle,
          summary: peerTitle,
          suffix: "",
          stats: {},
          diffAdded: 0,
          diffRemoved: 0,
          exitCode: null,
          durationMs: 0,
          status: step.status === "error" ? "error" : step.status === "running" ? "running" : "ok",
          isDiff: false,
          time: step.time || "",
          _events: [],
          _actions: new Set(),
          _directions: new Set(),
          _collab: {
            peerKey,
            direction: c.direction || "outbound",
            peerId,
            peerSessionId,
            peerEngine,
            peerTitle,
            peerAgentLabel: primaryRef || shortSessionLabel(peerEngine, peerSessionId),
            taskId: c.taskId || "",
            status: "ok",
            canNavigate: Boolean(peerId),
            callCount: 0,
            dispatchCount: 0,
            notifyCount: 0,
            pollCount: 0,
            promptPreview: c.promptPreview || "",
            resultPreview: "",
          },
        };
        groupByPeer.set(peerKey, bucket);
        out.push(bucket);
      }

      const meta = bucket._collab;
      meta.callCount += 1;
      if (c.actionKind === "dispatch" || c.actionKind === "subagent") meta.dispatchCount += 1;
      else if (c.actionKind === "notify") meta.notifyCount += 1;
      else if (c.actionKind === "result") meta.pollCount += 1;
      if (c.actionKind) bucket._actions.add(c.actionKind);
      if (c.direction) bucket._directions.add(c.direction);

      if (!meta.taskId && c.taskId) meta.taskId = c.taskId;
      if (!meta.peerId && resolved?.canNavigate && resolved.id !== currentSessionId) {
        meta.peerId = resolved.id;
        meta.canNavigate = true;
      }
      if (!meta.peerEngine && (resolved?.engine || effectiveEngine)) {
        meta.peerEngine = resolved?.engine || effectiveEngine;
      }
      if (resolved?.title && (!meta.peerTitle || meta.peerTitle === meta.peerAgentLabel || meta.peerTitle === c.title)) {
        meta.peerTitle = resolved.title;
        bucket.title = resolved.title;
        bucket.target = resolved.title;
        bucket.summary = resolved.title;
      }
      if (!meta.promptPreview && c.promptPreview) meta.promptPreview = c.promptPreview;
      if (step.durationMs > 0) bucket.durationMs += step.durationMs;
      if (step.time) bucket.time = step.time;

      if (step.outputPreview && (c.actionKind === "result" || c.actionKind === "subagent" || c.actionKind === "inbox")) {
        meta.resultPreview = summarizeText(step.outputPreview, 140);
      }

      bucket._events.push({
        stepId: effStepId,
        name: step.name || "agent_collab",
        actionKind: c.actionKind || "collab",
        summary: c.title || c.targetRef || step.summary || step.name || "",
        status: step.status || "ok",
        durationMs: step.durationMs || 0,
        time: step.time || "",
        inputPreview: c.callInputPreview || step.inputPreview || "",
        outputPreview: step.outputPreview || "",
      });

      // Update live remote status
      const liveTaskStatus = taskRecord ? mapRemoteTaskStatus(taskRecord.status) : "";
      const outStatus = mapRemoteTaskStatus(c.remoteTaskStatus);
      const childLiveStatus =
        resolved?.status === "waiting"
          ? "waiting"
          : resolved?.status === "running"
          ? "running"
          : "";
      if (liveTaskStatus) {
        meta.status = liveTaskStatus;
      } else if (outStatus) {
        meta.status = outStatus;
      } else if (childLiveStatus && (c.isSubagentDispatch || (meta.dispatchCount > 0 && meta.pollCount === 0))) {
        meta.status = childLiveStatus;
      } else if (step.status === "running") {
        meta.status = "running";
      } else if (step.status === "error") {
        meta.status = "error";
      } else {
        meta.status = "ok";
      }
      bucket.status = meta.status === "waiting" ? "running" : meta.status;
    }
  }

  for (const node of out) {
    if (node?.stepKind !== "collab") continue;
    const meta = node._collab;
    if (node._directions.has("inbound") && node._directions.has("outbound")) {
      meta.direction = "roundtrip";
    } else if (node._directions.has("inbound")) {
      meta.direction = "inbound";
    } else if (meta.notifyCount > 0 && meta.dispatchCount > 0) {
      meta.direction = "roundtrip";
    }
    const events = node._events;
    const rawDetailSize = events.reduce(
      (sum, ev) => sum + Buffer.byteLength(ev.inputPreview || "", "utf8") + Buffer.byteLength(ev.outputPreview || "", "utf8"),
      0
    );
    node.collab = {
      ...meta,
      events,
    };
    node.stats = {
      callCount: meta.callCount,
      pollCount: meta.pollCount,
      notifyCount: meta.notifyCount,
      dispatchCount: meta.dispatchCount,
    };
    if (meta.callCount > 1) {
      node.suffix = `${meta.callCount} calls`;
    }
    node.payloadBytes = rawDetailSize;
    node.hasDetail = events.some((ev) => Boolean(ev.inputPreview || ev.outputPreview));
    delete node._events;
    delete node._actions;
    delete node._directions;
    delete node._collab;
  }

  return out;
}
