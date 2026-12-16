import { randomBytes } from "node:crypto";
import { TERMINAL_TASK_STATUSES } from "../agents/store.js";
import {
  WORKFLOW_PRESETS,
  buildWorkflowPresetInstruction,
  normalizeWorkflowPresetId,
  parseSlashPresetCommand,
} from "../agents/workflow-presets.js";
import { openUiDb } from "../ui/ui-db.js";
import {
  DEFAULT_CHAIN_HARD_LIMIT,
  DEFAULT_CHAIN_SOFT_LIMIT,
  buildArbitrationPrompt,
  computeDispatchHash,
  evaluateChainBudget,
  parseArbitrationVerdict,
  selectBypassArbiter,
} from "./arbitration.js";
import { buildRoomAnchorUri, normalizeRoomAlias, parseRoomAnchorUri } from "./db.js";
import {
  BUILTIN_TRIGGER_KEYS,
  TRIGGER_TYPES,
  buildDefaultRoomTriggers,
  deliverOutboundWebhook,
  evaluateScheduleProbe,
  matchKeywordRegexSlash,
  matchMentionOrMasterTrigger,
  matchTaskLifecycleTrigger,
  parseMessageMentions,
  verifyInboundWebhook,
} from "./triggers.js";

function summarizeLine(raw, maxLen = 160) {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}...` : clean;
}

export function createRoomService({
  uiDb = null,
  config = null,
  agentHub = null,
  peerGateway = null,
  peerStore = null,
  sessionCtl = null,
  audit = null,
  onEvent = null,
  fetchFn = globalThis.fetch,
  execProbeFn = undefined,
  enableScheduleTimer = true,
  scheduleTickMs = 15_000,
} = {}) {
  let activeDb = uiDb?.rooms ? uiDb : null;
  let ownsDb = false;
  if (!activeDb) {
    activeDb = openUiDb(":memory:");
    ownsDb = true;
  }
  const repo = activeDb.rooms;

  const taskBindings = new Map();
  const handledTerminalTasks = new Set();
  const scheduleLastRunMs = new Map();
  let closed = false;
  let scheduleTimer = null;

  function emit(ev) {
    if (closed || typeof onEvent !== "function") return;
    try {
      onEvent({ ...ev, time: new Date().toISOString() });
    } catch {}
  }

  function getSelfDeviceInfo() {
    const selfInfo = peerStore?.getSelfInfo?.() || peerGateway?.getSelfDeviceInfo?.() || null;
    return {
      deviceId: String(selfInfo?.deviceId || config?.state?.deviceId || "local"),
      deviceLabel: String(selfInfo?.displayName || config?.state?.serverName || "Local"),
    };
  }

  function resolveDeviceLabel(deviceId, fallback = "") {
    const self = getSelfDeviceInfo();
    const clean = String(deviceId || "").trim();
    if (!clean || clean === self.deviceId) return self.deviceLabel;
    const peer = peerStore?.getPeer?.(clean) || peerGateway?.listPeers?.()?.find((p) => p.deviceId === clean) || null;
    return String(peer?.alias || peer?.hostname || fallback || clean);
  }

  function enrichRoomSummary(room) {
    if (!room) return null;
    const self = getSelfDeviceInfo();
    const members = repo.listMembers(room.id);
    const triggers = repo.listTriggers(room.id);
    const recentMsgs = repo.listMessages(room.id, { limit: 1 });
    const lastMessage = recentMsgs[recentMsgs.length - 1] || null;
    const masterMember =
      members.find((m) => m.id === room.masterMemberId) ||
      members.find((m) => m.role === "master") ||
      members[0] ||
      null;
    const deviceIds = new Set(members.map((m) => m.deviceId || self.deviceId));
    const deviceCount = Math.max(deviceIds.size, members.length > 0 ? 1 : 0);
    const runningCount = members.filter((m) => m.status === "running" || m.status === "waiting").length;
    const activeChain = room.activeChainId ? repo.getChain(room.activeChainId) : null;

    return {
      ...room,
      memberCount: members.length,
      deviceCount,
      runningCount,
      telemetryBadge: `[${deviceCount} DEV · ${members.length} BOT]`,
      masterAlias: masterMember?.alias || "",
      masterDisplayName: masterMember?.displayName || "",
      masterEngine: masterMember?.engine || "",
      masterDeviceLabel: masterMember?.deviceLabel || "",
      triggerCount: triggers.length,
      enabledTriggerCount: triggers.filter((t) => t.enabled).length,
      activeChain: activeChain
        ? {
            chainId: activeChain.chainId,
            stepCount: activeChain.stepCount,
            softLimit: activeChain.softLimit,
            hardLimit: activeChain.hardLimit,
            status: activeChain.status,
            lastVerdict: activeChain.lastVerdict,
          }
        : null,
      lastMessage: lastMessage
        ? {
            seq: lastMessage.seq,
            anchorUri: lastMessage.anchorUri,
            senderAlias: lastMessage.senderAlias,
            senderKind: lastMessage.senderKind,
            kind: lastMessage.kind,
            summary: lastMessage.summary,
            createdAt: lastMessage.createdAt,
          }
        : null,
    };
  }

  function listRooms() {
    return repo.listRooms().map(enrichRoomSummary);
  }

  function getRoomDetail(roomId, { limit = 100 } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) return null;
    const members = repo.listMembers(room.id);
    const messages = repo.listMessages(room.id, { limit });
    const triggers = repo.listTriggers(room.id);
    const activeChains = repo.listActiveChains(room.id);
    return {
      room: enrichRoomSummary(room),
      members,
      messages,
      triggers,
      activeChains,
    };
  }

  function createRoom({
    title,
    mode = "locked_master",
    orchestratorOnly = false,
    chainSoftLimit = DEFAULT_CHAIN_SOFT_LIMIT,
    chainHardLimit = DEFAULT_CHAIN_HARD_LIMIT,
    cwd = "",
    members = [],
  } = {}) {
    const room = repo.createRoom({
      title,
      mode,
      orchestratorOnly,
      chainSoftLimit,
      chainHardLimit,
      cwd,
    });
    const defaults = buildDefaultRoomTriggers(room.id, {
      softLimit: room.chainSoftLimit,
      hardLimit: room.chainHardLimit,
    });
    for (const trg of defaults) {
      repo.createTrigger(trg);
    }
    const createdMembers = [];
    for (const m of Array.isArray(members) ? members : []) {
      const added = bindExistingSessionMember(room.id, m);
      createdMembers.push(added);
    }
    const detail = getRoomDetail(room.id);
    emit({ type: "room_updated", roomId: room.id, action: "created" });
    return detail;
  }

  function updateRoom(roomId, patch = {}) {
    const room = repo.getRoom(roomId);
    if (!room) return null;
    const nextPatch = { ...patch };
    if (patch.masterMemberId !== undefined) {
      const targetId = String(patch.masterMemberId || "").trim();
      const members = repo.listMembers(room.id);
      const target = members.find((m) => m.id === targetId || m.alias.toLowerCase() === targetId.toLowerCase());
      if (target) {
        nextPatch.masterMemberId = target.id;
        for (const m of members) {
          if (m.id === target.id && m.role !== "master") {
            repo.updateMember(m.id, { role: "master" });
          } else if (m.id !== target.id && m.role === "master") {
            repo.updateMember(m.id, { role: "worker" });
          }
        }
      }
    }
    const updated = repo.updateRoom(room.id, nextPatch);
    if (patch.chainSoftLimit !== undefined || patch.chainHardLimit !== undefined) {
      const arbiterTrg = repo.listTriggers(room.id).find((t) => t.builtinKey === BUILTIN_TRIGGER_KEYS.SOFT_ARBITER);
      if (arbiterTrg) {
        repo.updateTrigger(arbiterTrg.id, {
          name: `${updated.chainSoftLimit} 步主控阶段仲裁`,
          config: {
            ...arbiterTrg.config,
            softLimit: updated.chainSoftLimit,
            hardLimit: updated.chainHardLimit,
          },
        });
      }
    }
    emit({ type: "room_updated", roomId: room.id, action: "updated" });
    return getRoomDetail(room.id);
  }

  async function deleteRoom(roomId) {
    const id = String(roomId || "").trim();
    if (!id) return false;
    const room = repo.getRoom(id);
    if (!room) return false;
    const activeChains = repo.listActiveChains(room.id);
    for (const ch of activeChains) {
      repo.updateChain(ch.chainId, { status: "killed", lastVerdict: "DELETED" });
    }
    const members = repo.listMembers(room.id);
    const self = getSelfDeviceInfo();
    for (const m of members) {
      const tid = m.currentTaskId;
      if (tid) {
        taskBindings.delete(tid);
        const isRemote = Boolean(m.deviceId && m.deviceId !== self.deviceId && peerGateway);
        try {
          if (isRemote) {
            await peerGateway.callTool(
              "agent_result",
              { device: m.deviceId, task_id: tid, action: "cancel", message: "Room deleted" },
              { kind: "secret-key" }
            );
          } else if (agentHub?.getOrUpdateResult) {
            await agentHub.getOrUpdateResult({ task_id: tid, action: "cancel", message: "Room deleted" });
          }
        } catch {}
      }
    }
    for (const [tid, binding] of taskBindings.entries()) {
      if (binding?.roomId === room.id) taskBindings.delete(tid);
    }
    const ok = repo.deleteRoom(room.id);
    if (ok) {
      emit({ type: "room_deleted", roomId: room.id });
      emit({ type: "room_updated", roomId: room.id, action: "deleted" });
    }
    return ok;
  }

  function bindExistingSessionMember(roomId, input = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const self = getSelfDeviceInfo();
    let engine = String(input.engine || "").trim();
    let sessionId = String(input.sessionId || "").trim();
    let sessionKey = String(input.sessionKey || "").trim();
    if (sessionKey && (!engine || !sessionId)) {
      const idx = sessionKey.indexOf(":");
      if (idx > 0) {
        engine = engine || sessionKey.slice(0, idx);
        sessionId = sessionId || sessionKey.slice(idx + 1);
      }
    }
    if (!sessionKey && engine && sessionId) {
      sessionKey = `${engine}:${sessionId}`;
    }
    const deviceId = String(input.deviceId || self.deviceId).trim() || self.deviceId;
    const isRemoteMember = Boolean(deviceId && deviceId !== self.deviceId);
    const deviceLabel = resolveDeviceLabel(deviceId, input.deviceLabel || "");
    const existingMembers = repo.listMembers(room.id);
    const shouldBeMaster = Boolean(input.setAsMaster || input.role === "master" || (!room.masterMemberId && existingMembers.length === 0));
    const role = shouldBeMaster ? "master" : input.role === "arbiter" ? "arbiter" : "worker";
    const defaultAlias = input.alias || input.displayName || (engine ? `${engine}-${(sessionId || "node").slice(0, 6)}` : "bot");

    const member = repo.addMember({
      roomId: room.id,
      alias: defaultAlias,
      displayName: String(input.displayName || defaultAlias).trim(),
      kind: "bound_session",
      role,
      deviceId,
      deviceLabel,
      engine: engine || "auto",
      sessionId,
      sessionKey,
      model: String(input.model || "").trim(),
      cwd: String(input.cwd || (isRemoteMember ? "" : room.cwd) || "").trim(),
      status: String(input.status || "ready"),
      policyAcked: true,
      restrictedSandbox: Boolean(input.restrictedSandbox),
    });

    if (shouldBeMaster) {
      for (const prev of existingMembers) {
        if (prev.role === "master") repo.updateMember(prev.id, { role: "worker" });
      }
      repo.updateRoom(room.id, { masterMemberId: member.id });
    }
    emit({ type: "room_updated", roomId: room.id, action: "member_added", memberId: member.id });
    return member;
  }

  async function addMemberFromTemplate(roomId, input = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const tpl = repo.getTemplate(input.templateId || input.templateSlug || "");
    if (!tpl) throw new Error(`Bot template not found: ${input.templateId || input.templateSlug || ""}`);

    const self = getSelfDeviceInfo();
    const deviceId = String(input.deviceId || self.deviceId).trim() || self.deviceId;
    const isRemoteMember = Boolean(deviceId && deviceId !== self.deviceId);
    const deviceLabel = resolveDeviceLabel(deviceId, input.deviceLabel || "");
    const existingMembers = repo.listMembers(room.id);
    const shouldBeMaster = Boolean(input.setAsMaster || input.role === "master" || (!room.masterMemberId && existingMembers.length === 0));
    const role = shouldBeMaster ? "master" : input.role === "arbiter" ? "arbiter" : "worker";
    const effectiveCwd = isRemoteMember
      ? String(input.cwd || tpl.sandboxRoot || "").trim()
      : String(input.cwd || tpl.sandboxRoot || room.cwd || config?.state?.allowedRoots?.[0] || "").trim();
    const sandboxRoots = [
      ...(tpl.sandboxRoot ? [tpl.sandboxRoot] : []),
      ...(Array.isArray(tpl.mountBoundaries) ? tpl.mountBoundaries : []),
    ];

    let member = repo.addMember({
      roomId: room.id,
      alias: input.alias || tpl.slug || tpl.name,
      displayName: String(input.displayName || tpl.name).trim(),
      kind: "template_session",
      role,
      deviceId,
      deviceLabel,
      engine: tpl.engine || "auto",
      templateId: tpl.id,
      model: String(input.model || tpl.defaultModel || "").trim(),
      cwd: effectiveCwd,
      sandboxRoots,
      policyAckToken: tpl.policyAckToken || "",
      policyAcked: !tpl.policyAckToken,
      restrictedSandbox:
        input.restrictedSandbox !== undefined ? Boolean(input.restrictedSandbox) : Boolean(tpl.restrictedSandbox),
      status: "ready",
    });

    if (shouldBeMaster) {
      for (const prev of existingMembers) {
        if (prev.role === "master") repo.updateMember(prev.id, { role: "worker" });
      }
      repo.updateRoom(room.id, { masterMemberId: member.id });
    }

    const instantiateNow = input.instantiateNow === true || Boolean(String(input.initialPrompt || "").trim());
    if (instantiateNow) {
      const bootLines = [
        `[BOT TEMPLATE BOOTSTRAP: ${tpl.name} (${tpl.slug})]`,
        `Room: ${room.title} (${room.id}) | Alias: @${member.alias} | Role: ${member.role}`,
        ...(tpl.sandboxRoot ? [`Sandbox Root: ${tpl.sandboxRoot}`] : []),
        ...(sandboxRoots.length > 0 ? [`Mount Boundaries: ${sandboxRoots.join(", ")}`] : []),
        ...(tpl.rolePrompt ? [`Role Directive:\n${tpl.rolePrompt}`] : []),
        ...(tpl.policyMd ? [`POLICY.md:\n${tpl.policyMd}`] : []),
        ...(tpl.policyAckToken ? [`POLICY_ACK Sentinel: confirm compliance by echoing \`${tpl.policyAckToken}\`.`] : []),
        String(input.initialPrompt || "Confirm workspace readiness and stand by for room assignments.").trim(),
      ];
      try {
        const res = await dispatchRawToMember({
          room,
          member,
          prompt: bootLines.join("\n\n"),
          forceNewSession: true,
          senderAlias: "system",
          title: `[${room.title}] @${member.alias}`,
          effort: tpl.defaultEffort || "",
        });
        if (res?.sessionId) {
          member = repo.updateMember(member.id, {
            sessionId: res.sessionId,
            sessionKey: `${res.engine || member.engine}:${res.sessionId}`,
            engine: res.engine || member.engine,
            currentTaskId: res.taskId || "",
            status: res.terminal ? "ready" : "running",
          });
        }
      } catch (err) {
        member = repo.updateMember(member.id, {
          status: "error",
          telemetry: { lastError: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    emit({ type: "room_updated", roomId: room.id, action: "member_added", memberId: member.id });
    return member;
  }

  function updateMember(roomId, memberId, patch = {}) {
    const room = repo.getRoom(roomId);
    if (!room) return null;
    const member = repo.getMember(memberId);
    if (!member || member.roomId !== room.id) return null;
    const updated = repo.updateMember(member.id, patch);
    if (patch.role === "master" || patch.setAsMaster || patch.setMaster) {
      updateRoom(room.id, { masterMemberId: member.id });
    } else {
      emit({ type: "room_updated", roomId: room.id, action: "member_updated", memberId: member.id });
    }
    return repo.getMember(member.id) || updated;
  }

  function removeMember(roomId, memberId) {
    const member = repo.getMember(memberId);
    if (!member || member.roomId !== roomId) return false;
    const ok = repo.removeMember(memberId);
    if (ok) emit({ type: "room_updated", roomId, action: "member_removed", memberId });
    return ok;
  }

  function getMasterMember(roomId) {
    const room = repo.getRoom(roomId);
    if (!room) return null;
    const members = repo.listMembers(room.id);
    if (room.masterMemberId) {
      const explicit = members.find((m) => m.id === room.masterMemberId);
      if (explicit) return explicit;
    }
    return members.find((m) => m.role === "master") || members[0] || null;
  }

  function buildTaskEnvelope({ room, member, prompt, anchorUri, senderAlias, masterAlias, isMasterTarget, tpl = null }) {
    const lines = [
      `[Room ${room.id} (${room.title}) | Anchor ${anchorUri} | Master @${masterAlias || "none"} | From @${senderAlias || "human"} | You @${member.alias}]`,
    ];
    if (isMasterTarget && room.orchestratorOnly) {
      lines.push(
        `[ORCHESTRATOR_ONLY=true] Act strictly as room orchestrator: decompose tasks, delegate hands-on work via @<alias> or agent_dispatch(room_id="${room.id}"), verify worker outputs, and synthesize final results.`
      );
    }
    if (tpl?.policyMd) {
      lines.push(`[POLICY.md]\n${tpl.policyMd}`);
    }
    const capEval = evaluateMemberCapabilityPolicy(member);
    if (member.policyAckToken && !member.policyAcked) {
      lines.push(
        `[POLICY_ACK REQUIRED] Include token \`${member.policyAckToken}\` in your reply to unlock ${
          member.restrictedSandbox ? "restricted sandbox read-only mode" : "full enabled local capabilities (read/write/shell/agents)"
        }.`
      );
    } else if (capEval.capabilityTier === "full") {
      lines.push(`[POLICY_ACKED // FULL CAPABILITY] Policy verified; full enabled local capabilities are unlocked unless restrictedSandbox is enabled.`);
    } else {
      lines.push(`[RESTRICTED SANDBOX] Member is explicitly scoped to read-only sandbox mode.`);
    }
    lines.push(
      `[Context Recall & Async Ask] Fetch room history via agent_notify(action="room_read", anchor="${anchorUri}"). Reply via agent_notify(action="room_post", room_id="${room.id}", message="..."). When user confirmation is required, call agent_notify(action="ask_user", room_id="${room.id}", title="...", options=[...]) asynchronously instead of blocking.`
    );
    lines.push("", String(prompt || "").trim());
    return lines.join("\n");
  }

  async function dispatchRawToMember({
    room,
    member,
    prompt,
    preset = "",
    forceNewSession = false,
    senderAlias = "human",
    title = "",
    effort = "",
  }) {
    const self = getSelfDeviceInfo();
    const isRemote = Boolean(member.deviceId && member.deviceId !== self.deviceId && peerGateway);
    const effectiveCwd = isRemote
      ? String(member.cwd || "").trim()
      : member.cwd || room.cwd || config?.state?.allowedRoots?.[0] || process.cwd();
    const hasSession = Boolean(member.sessionId && !forceNewSession);
    const targetArg = hasSession
      ? member.sessionKey || `${member.engine}:${member.sessionId}`
      : member.engine || "auto";

    if (isRemote) {
      const remoteRes = await peerGateway.callTool(
        "agent_dispatch",
        {
          device: member.deviceId,
          target: targetArg,
          engine: member.engine || undefined,
          prompt,
          cwd: effectiveCwd || undefined,
          new_session: !hasSession,
          model: member.model || undefined,
          effort: effort || undefined,
          preset: preset || undefined,
          title: title || `[${room.title}] @${member.alias}`,
          from_agent: `room:${room.id}:${senderAlias}`,
        },
        { kind: "secret-key" }
      );
      if (remoteRes?.isError) {
        const errText = remoteRes?.content?.[0]?.text || "Remote peer dispatch failed.";
        throw new Error(errText);
      }
      const sc = remoteRes?.structuredContent || {};
      const taskObj = sc.task || {};
      return {
        ok: true,
        remote: true,
        taskId: String(taskObj.taskId || `remote_${randomBytes(5).toString("hex")}`),
        engine: String(taskObj.engine || member.engine || ""),
        sessionId: String(taskObj.sessionId || member.sessionId || ""),
        status: String(taskObj.status || "working"),
        summary: String(taskObj.result?.summary || taskObj.statusMessage || ""),
        terminal: TERMINAL_TASK_STATUSES.has(taskObj.status),
      };
    }

    if (!agentHub?.dispatchTask) {
      throw new Error("AgentHub is unavailable for local room dispatch.");
    }
    const res = await agentHub.dispatchTask(
      {
        target: targetArg,
        engine: member.engine || "auto",
        prompt,
        cwd: effectiveCwd,
        new_session: !hasSession,
        model: member.model || "",
        effort: effort || "",
        preset: preset || "",
        title: title || `[${room.title}] @${member.alias}`,
        from_agent: `room:${room.id}:${senderAlias}`,
      },
      { caller: { id: `room:${room.id}:${senderAlias}` } }
    );
    const taskObj = res?.task || {};
    return {
      ok: true,
      remote: false,
      taskId: String(taskObj.taskId || ""),
      engine: String(taskObj.engine || member.engine || ""),
      sessionId: String(taskObj.sessionId || member.sessionId || ""),
      status: String(taskObj.status || "working"),
      summary: String(taskObj.result?.summary || taskObj.statusMessage || ""),
      terminal: TERMINAL_TASK_STATUSES.has(taskObj.status),
      rawTask: taskObj,
    };
  }

  async function dispatchMemberTask({
    room,
    member,
    prompt,
    anchorUri,
    parentSeq = 0,
    chainId = "",
    chainStep = 0,
    senderAlias = "human",
    preset = "",
    isArbitration = false,
    isBypassArbiter = false,
    rawPromptAlreadyFormatted = false,
  }) {
    const master = getMasterMember(room.id);
    const tpl = member.templateId ? repo.getTemplate(member.templateId) : null;
    const isMasterTarget = Boolean(master && master.id === member.id);
    const envelope = rawPromptAlreadyFormatted
      ? prompt
      : buildTaskEnvelope({
          room,
          member,
          prompt,
          anchorUri,
          senderAlias,
          masterAlias: master?.alias || "",
          isMasterTarget,
          tpl,
        });

    const startedAt = Date.now();
    repo.updateMember(member.id, {
      status: "running",
      telemetry: {
        phase: isArbitration ? "arbitrating" : "running",
        startedAt,
        lastAnchor: anchorUri,
      },
    });
    repo.updateRoom(room.id, {
      status: isArbitration ? "arbitrating" : "running",
      ...(chainId ? { activeChainId: chainId } : {}),
    });

    try {
      const dispatchRes = await dispatchRawToMember({
        room,
        member,
        prompt: envelope,
        preset,
        senderAlias,
        title: isArbitration
          ? `[${room.title}] Arbiter @${member.alias}`
          : `[${room.title}] @${member.alias}`,
        effort: tpl?.defaultEffort || "",
      });

      const updatedMember = repo.updateMember(member.id, {
        ...(dispatchRes.sessionId
          ? {
              sessionId: dispatchRes.sessionId,
              sessionKey: `${dispatchRes.engine || member.engine}:${dispatchRes.sessionId}`,
            }
          : {}),
        ...(dispatchRes.engine ? { engine: dispatchRes.engine } : {}),
        currentTaskId: dispatchRes.taskId || "",
        status: dispatchRes.terminal ? "ready" : "running",
      });

      if (dispatchRes.taskId) {
        taskBindings.set(dispatchRes.taskId, {
          roomId: room.id,
          memberId: member.id,
          chainId,
          chainStep,
          parentSeq,
          anchorUri,
          isArbitration,
          isBypassArbiter,
          startedAt,
        });
      }

      emit({
        type: "room_updated",
        roomId: room.id,
        action: "member_dispatched",
        memberId: member.id,
        taskId: dispatchRes.taskId,
      });

      if (dispatchRes.terminal && dispatchRes.taskId) {
        const fullTask = agentHub?.store?.getTask?.(dispatchRes.taskId) || {
          taskId: dispatchRes.taskId,
          status: dispatchRes.status,
          engine: dispatchRes.engine,
          sessionId: dispatchRes.sessionId,
          statusMessage: dispatchRes.summary,
          result: { summary: dispatchRes.summary },
        };
        queueMicrotask(() => {
          void handleTaskTerminal(fullTask).catch(() => {});
        });
      }

      return { ok: true, member: updatedMember, ...dispatchRes };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      repo.updateMember(member.id, {
        status: "error",
        currentTaskId: "",
        telemetry: { phase: "error", lastError: errMsg },
      });
      const errRecord = repo.appendMessage({
        roomId: room.id,
        parentSeq,
        senderKind: "system",
        senderId: member.id,
        senderAlias: member.alias,
        senderEngine: member.engine,
        senderSessionKey: member.sessionKey,
        role: "system",
        kind: "result",
        content: `Dispatch to @${member.alias} failed: ${errMsg}`,
        summary: `Dispatch failed: ${summarizeLine(errMsg, 100)}`,
        chainId,
        chainStep,
        status: "error",
      });
      emit({ type: "room_message", roomId: room.id, message: errRecord });
      emit({ type: "room_updated", roomId: room.id, action: "dispatch_error", memberId: member.id });
      return { ok: false, error: errMsg, member };
    }
  }

  async function fireOutboundWebhooks(roomId, eventName, payload) {
    const triggers = repo
      .listTriggers(roomId)
      .filter((t) => t.enabled && t.triggerType === "webhook");
    for (const trg of triggers) {
      const dir = String(trg.config?.direction || "outbound").toLowerCase();
      if (dir !== "outbound" && dir !== "both") continue;
      const events = Array.isArray(trg.config?.events) ? trg.config.events : [];
      if (events.length > 0 && !events.includes(eventName) && !events.includes("*")) continue;
      const res = await deliverOutboundWebhook(trg, { event: eventName, roomId, ...payload }, { fetchFn });
      repo.recordTriggerFire(trg.id, {
        status: res.ok ? "fired" : "error",
        error: res.error || (res.ok ? "" : `HTTP ${res.status}`),
        increment: res.ok,
      });
      emit({ type: "room_trigger_fired", roomId, triggerId: trg.id, ok: res.ok });
    }
  }

  async function runChainArbiterOrBreaker({
    room,
    chain,
    budgetEval,
    parentSeq,
    excludeMemberIds = [],
  }) {
    const members = repo.listMembers(room.id);
    const master = getMasterMember(room.id);
    const recentMsgs = repo.listMessagesByChain(room.id, chain.chainId);

    if (budgetEval.decision === "hard_cap_trip") {
      repo.updateChain(chain.chainId, {
        stepCount: budgetEval.nextStep,
        dispatchHashes: budgetEval.history,
        status: "tripped",
        lastVerdict: "TRIP_BREAKER",
      });
      repo.updateRoom(room.id, { status: "tripped" });
      const breakerMsg = repo.appendMessage({
        roomId: room.id,
        parentSeq,
        senderKind: "system",
        senderId: "breaker",
        senderAlias: "CIRCUIT-BREAKER",
        role: "system",
        kind: "breaker",
        content: `[HARD CAP TRIPPED] ${budgetEval.reason} Automatic relay halted for human review.`,
        summary: budgetEval.reason,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        status: "tripped",
        meta: { decision: "hard_cap_trip", hardLimit: budgetEval.hardLimit },
      });
      emit({ type: "room_message", roomId: room.id, message: breakerMsg });
      emit({ type: "room_updated", roomId: room.id, action: "breaker_tripped" });
      return { halted: true, mode: "hard_cap_trip", message: breakerMsg };
    }

    if (budgetEval.decision === "oscillation_bypass") {
      const bypassArbiter = selectBypassArbiter(members, {
        excludeMemberIds,
        masterMemberId: master?.id || "",
      });
      repo.updateChain(chain.chainId, {
        stepCount: budgetEval.nextStep,
        dispatchHashes: budgetEval.history,
        arbiterCount: chain.arbiterCount + 1,
        status: bypassArbiter ? "arbitrating" : "tripped",
        ...(bypassArbiter ? {} : { lastVerdict: "TRIP_BREAKER" }),
      });

      if (!bypassArbiter) {
        repo.updateRoom(room.id, { status: "tripped" });
        const alertMsg = repo.appendMessage({
          roomId: room.id,
          parentSeq,
          senderKind: "system",
          senderId: "breaker",
          senderAlias: "OSCILLATION-BREAKER",
          role: "system",
          kind: "breaker",
          content: `[OSCILLATION CIRCUIT BREAKER] ${budgetEval.reason} No independent bypass arbiter available; halted for human intervention.`,
          summary: budgetEval.reason,
          chainId: chain.chainId,
          chainStep: budgetEval.nextStep,
          status: "tripped",
          meta: { decision: "oscillation_trip", oscillation: budgetEval.oscillation },
        });
        emit({ type: "room_message", roomId: room.id, message: alertMsg });
        emit({ type: "room_updated", roomId: room.id, action: "oscillation_tripped" });
        return { halted: true, mode: "oscillation_trip", message: alertMsg };
      }

      const noticeMsg = repo.appendMessage({
        roomId: room.id,
        parentSeq,
        senderKind: "system",
        senderId: "arbiter-router",
        senderAlias: "ARBITER",
        role: "system",
        kind: "arbitration",
        content: `[OSCILLATION DETECTED] Escalating chain ${chain.chainId} to independent bypass arbiter @${bypassArbiter.alias}.`,
        summary: `Escalated oscillation to @${bypassArbiter.alias}`,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        status: "ok",
        meta: { bypassArbiterId: bypassArbiter.id, oscillation: budgetEval.oscillation },
      });
      emit({ type: "room_message", roomId: room.id, message: noticeMsg });

      const arbPrompt = buildArbitrationPrompt({
        room,
        chain: repo.getChain(chain.chainId),
        recentMessages: recentMsgs,
        isBypassArbiter: true,
        oscillation: budgetEval.oscillation,
      });
      await dispatchMemberTask({
        room,
        member: bypassArbiter,
        prompt: arbPrompt,
        anchorUri: noticeMsg.anchorUri,
        parentSeq: noticeMsg.seq,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        senderAlias: "arbiter",
        isArbitration: true,
        isBypassArbiter: true,
        rawPromptAlreadyFormatted: true,
      });
      return { halted: true, mode: "oscillation_bypass", arbiter: bypassArbiter, message: noticeMsg };
    }

    if (budgetEval.decision === "soft_arbitrate") {
      const arbiterTriggers = repo
        .listTriggers(room.id)
        .filter((t) =>
          matchTaskLifecycleTrigger(t, {
            eventName: "on_chain_budget",
            stepCount: budgetEval.nextStep,
            softLimit: budgetEval.softLimit,
          }).matched
        );

      if (arbiterTriggers.length === 0) {
        // Soft arbitration trigger disabled by user; continue until physical hard cap (50)
        repo.updateChain(chain.chainId, {
          stepCount: budgetEval.nextStep,
          dispatchHashes: budgetEval.history,
        });
        return { halted: false, mode: "soft_skipped" };
      }

      for (const trg of arbiterTriggers) {
        repo.recordTriggerFire(trg.id, { status: "fired" });
      }
      repo.updateChain(chain.chainId, {
        stepCount: budgetEval.nextStep,
        dispatchHashes: budgetEval.history,
        arbiterCount: chain.arbiterCount + 1,
        status: "arbitrating",
      });
      const arbiterTarget = master || members[0] || null;
      if (!arbiterTarget) {
        return { halted: true, mode: "no_arbiter" };
      }

      const noticeMsg = repo.appendMessage({
        roomId: room.id,
        parentSeq,
        senderKind: "system",
        senderId: "arbiter-router",
        senderAlias: "ARBITER",
        role: "system",
        kind: "arbitration",
        content: `[SOFT THRESHOLD ${budgetEval.nextStep}/${budgetEval.softLimit}] Requesting semantic arbitration from @${arbiterTarget.alias}.`,
        summary: `Soft threshold ${budgetEval.nextStep}/${budgetEval.softLimit} arbitration`,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        status: "ok",
        meta: { softLimit: budgetEval.softLimit, hardLimit: budgetEval.hardLimit },
      });
      emit({ type: "room_message", roomId: room.id, message: noticeMsg });

      const arbPrompt = buildArbitrationPrompt({
        room,
        chain: repo.getChain(chain.chainId),
        recentMessages: recentMsgs,
        isBypassArbiter: false,
      });
      await dispatchMemberTask({
        room,
        member: arbiterTarget,
        prompt: arbPrompt,
        anchorUri: noticeMsg.anchorUri,
        parentSeq: noticeMsg.seq,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        senderAlias: "arbiter",
        isArbitration: true,
        isBypassArbiter: false,
        rawPromptAlreadyFormatted: true,
      });
      return { halted: true, mode: "soft_arbitrate", arbiter: arbiterTarget, message: noticeMsg };
    }

    return { halted: false, mode: "allow" };
  }

  async function postHumanMessage(roomId, { content, senderName = "User", preset = "" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const text = String(content || "").trim();
    if (!text) throw new Error("Message content is required.");

    const members = repo.listMembers(room.id);
    const master = getMasterMember(room.id);
    const parsedSlash = parseSlashPresetCommand(text);
    const activePreset = normalizeWorkflowPresetId(preset || parsedSlash.presetId);
    const bodyText = parsedSlash.matched ? parsedSlash.remainingPrompt || text : text;
    const parsedMentions = parseMessageMentions(bodyText, members);

    const arbiterTrg = repo.listTriggers(room.id).find((t) => t.builtinKey === BUILTIN_TRIGGER_KEYS.SOFT_ARBITER);
    const effectiveSoftLimit = Number(arbiterTrg?.config?.softLimit || room.chainSoftLimit || DEFAULT_CHAIN_SOFT_LIMIT);
    const effectiveHardLimit = Math.min(50, Number(arbiterTrg?.config?.hardLimit || room.chainHardLimit || DEFAULT_CHAIN_HARD_LIMIT));

    const chain = repo.createChain({
      roomId: room.id,
      rootSeq: 0,
      softLimit: effectiveSoftLimit,
      hardLimit: effectiveHardLimit,
    });

    const msg = repo.appendMessage({
      roomId: room.id,
      senderKind: "human",
      senderId: "human",
      senderAlias: String(senderName || "User"),
      role: "user",
      kind: "chat",
      content: text,
      mentions: [
        ...parsedMentions.tokens,
        ...(activePreset ? [`/${activePreset}`] : []),
      ],
      chainId: chain.chainId,
      chainStep: 0,
      status: "ok",
    });
    repo.updateRoom(room.id, { activeChainId: chain.chainId, status: "ready" });
    emit({ type: "room_message", roomId: room.id, message: msg });

    const targetsToWake = [];
    const seenIds = new Set();
    const addTarget = (member, reason, promptOverride = "", presetOverride = "") => {
      if (!member || seenIds.has(member.id)) return;
      seenIds.add(member.id);
      targetsToWake.push({
        member,
        reason,
        prompt: promptOverride || bodyText,
        preset: presetOverride || activePreset,
      });
    };

    // 1. Zero-Token local keyword / regex / slash declarative triggers
    const roomTriggers = repo.listTriggers(room.id);
    for (const trg of roomTriggers) {
      if (!trg.enabled) continue;
      if (trg.triggerType === "keyword_regex_slash") {
        const hit = matchKeywordRegexSlash(trg, text);
        if (hit.matched) {
          repo.recordTriggerFire(trg.id, { status: "fired" });
          const targetAlias = String(trg.action?.targetAlias || "").trim();
          const trgTarget = targetAlias
            ? members.find((m) => m.alias.toLowerCase() === targetAlias.toLowerCase()) || master
            : master;
          const trgPreset = normalizeWorkflowPresetId(trg.action?.preset || activePreset);
          const promptTpl = String(trg.action?.promptTemplate || "").trim();
          const finalPrompt = promptTpl
            ? promptTpl.replace(/\{\{\s*message\s*\}\}/gi, hit.remainingText || text)
            : hit.remainingText || text;
          addTarget(trgTarget, `trigger:${trg.name}`, finalPrompt, trgPreset);
          emit({ type: "room_trigger_fired", roomId: room.id, triggerId: trg.id, ok: true });
        }
      } else if (trg.triggerType === "mention_or_master") {
        const hit = matchMentionOrMasterTrigger(trg, {
          text: bodyText,
          members,
          masterMember: master,
          senderKind: "human",
        });
        if (hit.matched) {
          repo.recordTriggerFire(trg.id, { status: "fired" });
          for (const tm of hit.targets) {
            addTarget(tm, `trigger:${trg.name}`);
          }
          emit({ type: "room_trigger_fired", roomId: room.id, triggerId: trg.id, ok: true });
        }
      }
    }

    // 2. Explicit @mentions routing
    if (parsedMentions.mentionAll) {
      for (const m of members) addTarget(m, "mention_all");
    } else {
      for (const m of parsedMentions.matchedMembers) addTarget(m, "mention");
      if (parsedMentions.mentionMaster && master) addTarget(master, "mention_master");
    }

    // 3. Locked Master default routing when human sends unmentioned message
    if (targetsToWake.length === 0 && room.mode === "locked_master" && master) {
      addTarget(master, "locked_master_default");
    }

    const dispatches = [];
    for (const item of targetsToWake) {
      let promptToSend = item.prompt;
      if (item.preset && WORKFLOW_PRESETS[item.preset]) {
        const directive = buildWorkflowPresetInstruction({
          presets: [item.preset],
          profileArg: parsedSlash.profileArg,
          forwardedSkills: parsedSlash.forwardedSkills,
        });
        promptToSend = `${directive}\n\n${item.prompt}`;
      }
      const res = await dispatchMemberTask({
        room: repo.getRoom(room.id),
        member: item.member,
        prompt: promptToSend,
        anchorUri: msg.anchorUri,
        parentSeq: msg.seq,
        chainId: chain.chainId,
        chainStep: 0,
        senderAlias: senderName,
        preset: item.preset,
      });
      dispatches.push({
        memberId: item.member.id,
        alias: item.member.alias,
        reason: item.reason,
        ok: res.ok,
        taskId: res.taskId || "",
      });
    }

    void fireOutboundWebhooks(room.id, "on_human_message", { message: msg, dispatches }).catch(() => {});

    return {
      ok: true,
      message: msg,
      chainId: chain.chainId,
      dispatches,
    };
  }

  async function postAgentMessage(
    roomId,
    {
      memberId = "",
      alias = "",
      content = "",
      parentSeq = 0,
      chainId = "",
      chainStep = 0,
      taskId = "",
      kind = "result",
      status = "ok",
      telemetry = {},
      isArbitration = false,
      isBypassArbiter = false,
    } = {}
  ) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const members = repo.listMembers(room.id);
    const member =
      (memberId ? members.find((m) => m.id === memberId) : null) ||
      (alias ? members.find((m) => m.alias.toLowerCase() === String(alias).toLowerCase()) : null) ||
      null;

    const text = String(content || "").trim();
    const mentions = parseMessageMentions(text, members);
    if (member && member.policyAckToken && !member.policyAcked && text.includes(member.policyAckToken)) {
      repo.updateMember(member.id, { policyAcked: true });
    }

    const msg = repo.appendMessage({
      roomId: room.id,
      parentSeq,
      senderKind: isArbitration ? "arbiter" : "agent",
      senderId: member?.id || alias || "agent",
      senderAlias: member?.alias || alias || "agent",
      senderDeviceId: member?.deviceId || getSelfDeviceInfo().deviceId,
      senderEngine: member?.engine || "",
      senderSessionKey: member?.sessionKey || "",
      role: "assistant",
      kind: isArbitration ? "arbitration" : kind,
      content: text,
      mentions: mentions.tokens,
      chainId,
      chainStep,
      taskId,
      status,
      telemetry: {
        ...telemetry,
        ...(member?.sessionKey ? { sessionKey: member.sessionKey } : {}),
        ...(member?.engine ? { engine: member.engine } : {}),
        ...(member?.deviceLabel ? { deviceLabel: member.deviceLabel } : {}),
      },
    });
    emit({ type: "room_message", roomId: room.id, message: msg });

    const activeChain = chainId ? repo.getChain(chainId) : room.activeChainId ? repo.getChain(room.activeChainId) : null;
    const master = getMasterMember(room.id);

    // Handle Arbitration Verdict response
    if (isArbitration && activeChain && activeChain.status === "arbitrating") {
      const verdict = parseArbitrationVerdict(text) || {
        verdict: isBypassArbiter ? "TRIP_BREAKER" : "FINALIZE",
        delta: 0,
        reason: summarizeLine(text, 160),
      };
      if (verdict.verdict === "CONTINUE") {
        const nextSoft = Math.min(activeChain.hardLimit, activeChain.softLimit + verdict.delta);
        repo.updateChain(activeChain.chainId, {
          softLimit: nextSoft,
          status: "active",
          lastVerdict: `CONTINUE +${verdict.delta}`,
        });
        repo.updateRoom(room.id, { status: "ready" });
        const sysMsg = repo.appendMessage({
          roomId: room.id,
          parentSeq: msg.seq,
          senderKind: "system",
          senderId: "arbiter",
          senderAlias: "ARBITER",
          role: "system",
          kind: "arbitration",
          content: `[ARBITRATION APPROVED] CONTINUE +${verdict.delta} (next soft checkpoint: ${nextSoft}/${activeChain.hardLimit}).`,
          summary: `CONTINUE +${verdict.delta} (${nextSoft}/${activeChain.hardLimit})`,
          chainId: activeChain.chainId,
          chainStep: activeChain.stepCount,
          status: "ok",
          meta: { verdict },
        });
        emit({ type: "room_message", roomId: room.id, message: sysMsg });
        emit({ type: "room_updated", roomId: room.id, action: "arbitration_continue" });
      } else if (verdict.verdict === "FINALIZE") {
        repo.updateChain(activeChain.chainId, {
          status: "finalized",
          lastVerdict: "FINALIZE",
        });
        repo.updateRoom(room.id, { status: "ready" });
        emit({ type: "room_updated", roomId: room.id, action: "arbitration_finalized" });
        return { ok: true, message: msg, verdict };
      } else {
        repo.updateChain(activeChain.chainId, {
          status: "tripped",
          lastVerdict: "TRIP_BREAKER",
        });
        repo.updateRoom(room.id, { status: "tripped" });
        const tripMsg = repo.appendMessage({
          roomId: room.id,
          parentSeq: msg.seq,
          senderKind: "system",
          senderId: "breaker",
          senderAlias: "CIRCUIT-BREAKER",
          role: "system",
          kind: "breaker",
          content: `[ARBITRATION BREAKER] ${verdict.reason || "Relay chain halted by semantic arbiter."}`,
          summary: verdict.reason || "Halted by semantic arbiter",
          chainId: activeChain.chainId,
          chainStep: activeChain.stepCount,
          status: "tripped",
          meta: { verdict },
        });
        emit({ type: "room_message", roomId: room.id, message: tripMsg });
        emit({ type: "room_updated", roomId: room.id, action: "arbitration_tripped" });
        return { ok: true, message: msg, verdict };
      }
    }

    // Automatic relay when Master (or approved CONTINUE) @mentions workers in the room
    const latestChain = activeChain ? repo.getChain(activeChain.chainId) : null;
    const relayAllowed = Boolean(
      latestChain &&
        latestChain.status === "active" &&
        member &&
        master &&
        member.id === master.id &&
        mentions.matchedMembers.length > 0
    );

    const relayedDispatches = [];
    if (relayAllowed) {
      const parsedSlash = parseSlashPresetCommand(text);
      const relayTargets = mentions.matchedMembers.filter((m) => m.id !== member.id);
      for (const targetMember of relayTargets) {
        const curChain = repo.getChain(latestChain.chainId);
        if (!curChain || curChain.status !== "active") break;
        const hash = computeDispatchHash({
          fromAlias: member.alias,
          toAlias: targetMember.alias,
          prompt: text,
        });
        const budgetEval = evaluateChainBudget({
          chain: curChain,
          nextEntry: {
            hash,
            senderAlias: member.alias,
            targetAlias: targetMember.alias,
          },
        });
        if (budgetEval.decision !== "allow") {
          const haltRes = await runChainArbiterOrBreaker({
            room: repo.getRoom(room.id),
            chain: curChain,
            budgetEval,
            parentSeq: msg.seq,
            excludeMemberIds: [member.id, targetMember.id],
          });
          if (haltRes.halted) break;
        } else {
          repo.updateChain(curChain.chainId, {
            stepCount: budgetEval.nextStep,
            dispatchHashes: budgetEval.history,
          });
        }
        const dispatchRes = await dispatchMemberTask({
          room: repo.getRoom(room.id),
          member: targetMember,
          prompt: text,
          anchorUri: msg.anchorUri,
          parentSeq: msg.seq,
          chainId: curChain.chainId,
          chainStep: budgetEval.nextStep,
          senderAlias: member.alias,
          preset: parsedSlash.presetId || "",
        });
        relayedDispatches.push({
          memberId: targetMember.id,
          alias: targetMember.alias,
          ok: dispatchRes.ok,
          taskId: dispatchRes.taskId || "",
        });
      }
    }

    return { ok: true, message: msg, relayedDispatches };
  }

  async function handleTaskTerminal(task) {
    if (closed || !task?.taskId || !TERMINAL_TASK_STATUSES.has(task.status)) return;
    const dedupeKey = `${task.taskId}:${task.status}`;
    if (handledTerminalTasks.has(dedupeKey)) return;
    const binding = taskBindings.get(task.taskId);
    if (!binding) return;
    handledTerminalTasks.add(dedupeKey);
    if (handledTerminalTasks.size > 2000) {
      const oldest = handledTerminalTasks.values().next().value;
      if (oldest) handledTerminalTasks.delete(oldest);
    }
    taskBindings.delete(task.taskId);

    const room = repo.getRoom(binding.roomId);
    const member = repo.getMember(binding.memberId);
    if (!room || !member) return;

    const durationMs = Math.max(0, Date.now() - Number(binding.startedAt || Date.now()));
    const outputRead = agentHub?.store?.readTaskOutput?.(task.taskId, { maxChars: 6000 });
    const resultText =
      String(task.result?.summary || "").trim() ||
      String(outputRead?.text || "").trim() ||
      String(task.error?.message || task.statusMessage || task.status).trim();

    const nextSessionId = String(task.sessionId || member.sessionId || "").trim();
    const nextEngine = String(task.engine || member.engine || "").trim();
    const nextSessionKey = nextEngine && nextSessionId ? `${nextEngine}:${nextSessionId}` : member.sessionKey;
    const nextStatus = task.status === "failed" ? "error" : "ready";

    const updatedMember = repo.updateMember(member.id, {
      ...(nextSessionId ? { sessionId: nextSessionId, sessionKey: nextSessionKey } : {}),
      ...(nextEngine ? { engine: nextEngine } : {}),
      status: nextStatus,
      currentTaskId: "",
      telemetry: {
        phase: task.status,
        durationMs,
        toolCount: Number(task.toolCount || task.result?.toolCount || 0),
        lastTaskId: task.taskId,
      },
    });

    if (task.status === "cancelled") {
      emit({ type: "room_updated", roomId: room.id, action: "task_cancelled", memberId: member.id });
      return;
    }

    const postRes = await postAgentMessage(room.id, {
      memberId: updatedMember.id,
      content: resultText,
      parentSeq: binding.parentSeq,
      chainId: binding.chainId,
      chainStep: binding.chainStep,
      taskId: task.taskId,
      kind: "result",
      status: task.status === "failed" ? "error" : "ok",
      telemetry: {
        durationMs,
        taskStatus: task.status,
        toolCount: Number(task.toolCount || task.result?.toolCount || 0),
        sessionKey: updatedMember.sessionKey,
        engine: updatedMember.engine,
        deviceLabel: updatedMember.deviceLabel,
      },
      isArbitration: Boolean(binding.isArbitration),
      isBypassArbiter: Boolean(binding.isBypassArbiter),
    });

    const eventName = task.status === "failed" ? "on_task_failed" : "on_task_completed";
    void fireOutboundWebhooks(room.id, eventName, {
      memberId: updatedMember.id,
      alias: updatedMember.alias,
      taskId: task.taskId,
      status: task.status,
      message: postRes.message,
    }).catch(() => {});

    // Check if any member still running
    const allMembers = repo.listMembers(room.id);
    const anyStillRunning = allMembers.some((m) => m.status === "running" || m.status === "waiting");
    const latestRoom = repo.getRoom(room.id);
    if (!anyStillRunning && latestRoom && latestRoom.status === "running") {
      repo.updateRoom(room.id, { status: "ready" });
    }

    // Reverse wakeup to Master when a Worker finishes (via task_lifecycle triggers)
    const master = getMasterMember(room.id);
    if (
      binding.isArbitration ||
      !master ||
      updatedMember.id === master.id ||
      !binding.chainId
    ) {
      emit({ type: "room_updated", roomId: room.id, action: "task_finished", memberId: updatedMember.id });
      return;
    }

    const chain = repo.getChain(binding.chainId);
    if (!chain || chain.status !== "active") {
      emit({ type: "room_updated", roomId: room.id, action: "task_finished", memberId: updatedMember.id });
      return;
    }

    const lifecycleTriggers = repo.listTriggers(room.id).filter((t) =>
      matchTaskLifecycleTrigger(t, {
        eventName,
        memberRole: updatedMember.role,
        memberAlias: updatedMember.alias,
        status: task.status,
        stepCount: chain.stepCount,
        softLimit: chain.softLimit,
      }).matched
    );

    const wakeMasterTriggers = lifecycleTriggers.filter(
      (t) => t.action?.kind === "wake_master_review" || t.builtinKey === BUILTIN_TRIGGER_KEYS.WORKER_DONE_TO_MASTER
    );
    if (wakeMasterTriggers.length === 0) {
      emit({ type: "room_updated", roomId: room.id, action: "task_finished", memberId: updatedMember.id });
      return;
    }

    for (const trg of wakeMasterTriggers) {
      repo.recordTriggerFire(trg.id, { status: "fired" });
      emit({ type: "room_trigger_fired", roomId: room.id, triggerId: trg.id, ok: true });
    }

    const returnHash = computeDispatchHash({
      fromAlias: updatedMember.alias,
      toAlias: master.alias,
      prompt: `${eventName}:${summarizeLine(resultText, 240)}`,
    });
    const budgetEval = evaluateChainBudget({
      chain,
      nextEntry: {
        hash: returnHash,
        senderAlias: updatedMember.alias,
        targetAlias: master.alias,
      },
    });

    if (budgetEval.decision !== "allow") {
      await runChainArbiterOrBreaker({
        room: repo.getRoom(room.id),
        chain,
        budgetEval,
        parentSeq: postRes.message.seq,
        excludeMemberIds: [updatedMember.id],
      });
      return;
    }

    repo.updateChain(chain.chainId, {
      stepCount: budgetEval.nextStep,
      dispatchHashes: budgetEval.history,
    });

    const reviewPrompt = [
      `[WORKER RESULT · @${updatedMember.alias} (${task.status})]`,
      `Anchor: ${postRes.message.anchorUri}`,
      `Summary: ${summarizeLine(resultText, 500)}`,
      "Review this worker outcome. Either synthesize the final answer for the user, or delegate the next concrete step via @<workerAlias>.",
    ].join("\n");

    await dispatchMemberTask({
      room: repo.getRoom(room.id),
      member: master,
      prompt: reviewPrompt,
      anchorUri: postRes.message.anchorUri,
      parentSeq: postRes.message.seq,
      chainId: chain.chainId,
      chainStep: budgetEval.nextStep,
      senderAlias: updatedMember.alias,
    });
  }

  async function killRoom(roomId, { reason = "Room Kill-Switch triggered by user" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const activeChains = repo.listActiveChains(room.id);
    for (const ch of activeChains) {
      repo.updateChain(ch.chainId, { status: "killed", lastVerdict: "KILLED" });
    }
    const members = repo.listMembers(room.id);
    const self = getSelfDeviceInfo();
    const cancelledTasks = [];
    for (const m of members) {
      const tid = m.currentTaskId;
      if (tid) {
        taskBindings.delete(tid);
        const isRemote = Boolean(m.deviceId && m.deviceId !== self.deviceId && peerGateway);
        try {
          if (isRemote) {
            await peerGateway.callTool(
              "agent_result",
              { device: m.deviceId, task_id: tid, action: "cancel", message: reason },
              { kind: "secret-key" }
            );
          } else if (agentHub?.getOrUpdateResult) {
            await agentHub.getOrUpdateResult({ task_id: tid, action: "cancel", message: reason });
          }
          cancelledTasks.push(tid);
        } catch {}
      }
      if (m.currentTaskId || m.status === "running" || m.status === "waiting") {
        repo.updateMember(m.id, {
          status: "ready",
          currentTaskId: "",
          telemetry: { phase: "killed" },
        });
      }
    }
    repo.updateRoom(room.id, { status: "killed", activeChainId: "" });
    const killMsg = repo.appendMessage({
      roomId: room.id,
      senderKind: "system",
      senderId: "kill-switch",
      senderAlias: "KILL-SWITCH",
      role: "system",
      kind: "kill",
      content: `[ROOM KILL-SWITCH] ${reason} (cancelled ${cancelledTasks.length} active task(s), halted ${activeChains.length} chain(s)).`,
      summary: `Kill-Switch halted ${cancelledTasks.length} task(s)`,
      status: "cancelled",
      meta: { cancelledTasks, haltedChains: activeChains.map((c) => c.chainId) },
    });
    emit({ type: "room_message", roomId: room.id, message: killMsg });
    emit({ type: "room_killed", roomId: room.id, cancelledTasks });
    emit({ type: "room_updated", roomId: room.id, action: "killed" });
    return {
      ok: true,
      roomId: room.id,
      cancelledTasks,
      haltedChains: activeChains.length,
      message: killMsg,
    };
  }

  function readRoomContext({ roomId = "", anchor = "", around = 6, limit = 20 } = {}) {
    let targetRoomId = String(roomId || "").trim();
    let targetSeq = 0;
    if (anchor) {
      const parsed = parseRoomAnchorUri(anchor);
      if (!parsed) throw new Error(`Invalid room anchor URI: ${anchor}`);
      targetRoomId = parsed.roomId;
      targetSeq = parsed.seq;
    }
    const room = repo.getRoom(targetRoomId);
    if (!room) throw new Error(`Room not found: ${targetRoomId}`);
    const members = repo.listMembers(room.id);
    const windowSize = Math.max(1, Math.min(30, Number(around) || 6));
    const messages =
      targetSeq > 0
        ? repo.getMessagesRange(room.id, Math.max(1, targetSeq - windowSize), targetSeq + windowSize)
        : repo.listMessages(room.id, { limit: Math.max(1, Math.min(50, Number(limit) || 20)) });
    return {
      ok: true,
      room: enrichRoomSummary(room),
      anchor: targetSeq > 0 ? buildRoomAnchorUri(room.id, targetSeq) : "",
      targetSeq,
      roster: members.map((m) => ({
        id: m.id,
        alias: m.alias,
        displayName: m.displayName,
        role: m.role,
        engine: m.engine,
        deviceId: m.deviceId,
        deviceLabel: m.deviceLabel,
        sessionKey: m.sessionKey,
        status: m.status,
      })),
      messages,
    };
  }

  function listTriggers(roomId) {
    return repo.listTriggers(roomId);
  }

  function createTrigger(roomId, input = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const tType = String(input.triggerType || input.trigger_type || "").trim();
    if (!TRIGGER_TYPES.includes(tType)) {
      throw new Error(`Unsupported triggerType '${tType}'. Expected one of: ${TRIGGER_TYPES.join(", ")}`);
    }
    const created = repo.createTrigger({ ...input, roomId: room.id, triggerType: tType });
    emit({ type: "room_updated", roomId: room.id, action: "trigger_created", triggerId: created.id });
    return created;
  }

  function updateTrigger(roomId, triggerId, patch = {}) {
    const cur = repo.getTrigger(triggerId);
    if (!cur || cur.roomId !== roomId) return null;
    const updated = repo.updateTrigger(triggerId, patch);
    if (cur.builtinKey === BUILTIN_TRIGGER_KEYS.SOFT_ARBITER && patch.config?.softLimit !== undefined) {
      repo.updateRoom(roomId, {
        chainSoftLimit: Number(patch.config.softLimit) || 10,
        ...(patch.config.hardLimit !== undefined ? { chainHardLimit: Number(patch.config.hardLimit) || 50 } : {}),
      });
    }
    emit({ type: "room_updated", roomId, action: "trigger_updated", triggerId });
    return updated;
  }

  function deleteTrigger(roomId, triggerId) {
    const cur = repo.getTrigger(triggerId);
    if (!cur || cur.roomId !== roomId) return false;
    const ok = repo.deleteTrigger(triggerId);
    if (ok) emit({ type: "room_updated", roomId, action: "trigger_deleted", triggerId });
    return ok;
  }

  async function runScheduleProbeTrigger(roomId, triggerId) {
    const room = repo.getRoom(roomId);
    const trg = repo.getTrigger(triggerId);
    if (!room || !trg || trg.roomId !== room.id) {
      throw new Error("Schedule trigger not found.");
    }
    const probeRes = await evaluateScheduleProbe(trg, {
      execProbeFn,
      cwd: room.cwd || config?.state?.allowedRoots?.[0] || process.cwd(),
    });
    if (!probeRes.shouldWake) {
      repo.recordTriggerFire(trg.id, { status: "skipped", error: probeRes.reason || "", increment: false });
      return { ok: true, woken: false, skipped: true, probe: probeRes };
    }

    repo.recordTriggerFire(trg.id, { status: "fired", error: "", increment: true });
    const members = repo.listMembers(room.id);
    const master = getMasterMember(room.id);
    const targetAlias = String(trg.action?.targetAlias || "").trim();
    const targetMember =
      (targetAlias ? members.find((m) => m.alias.toLowerCase() === targetAlias.toLowerCase()) : null) || master;
    const outSnippet = summarizeLine(probeRes.stdout || probeRes.reason, 400);
    const promptTpl = String(trg.action?.promptTemplate || "").trim();
    const rendered = promptTpl
      ? promptTpl.replace(/\{\{\s*stdout\s*\}\}/gi, probeRes.stdout || "").replace(/\{\{\s*summary\s*\}\}/gi, outSnippet)
      : `[Schedule Probe: ${trg.name}] Probe matched (exit=${probeRes.exitCode}). Output:\n${probeRes.stdout || "(empty)"}`;

    const msg = repo.appendMessage({
      roomId: room.id,
      senderKind: "trigger",
      senderId: trg.id,
      senderAlias: trg.name,
      role: "system",
      kind: "trigger",
      content: rendered,
      summary: `[Probe] ${trg.name}: ${summarizeLine(outSnippet, 120)}`,
      status: "ok",
      meta: { triggerId: trg.id, exitCode: probeRes.exitCode },
    });
    emit({ type: "room_message", roomId: room.id, message: msg });
    emit({ type: "room_trigger_fired", roomId: room.id, triggerId: trg.id, ok: true });

    let dispatchRes = null;
    if (targetMember) {
      const chain = repo.createChain({
        roomId: room.id,
        rootSeq: msg.seq,
        softLimit: room.chainSoftLimit,
        hardLimit: room.chainHardLimit,
      });
      dispatchRes = await dispatchMemberTask({
        room,
        member: targetMember,
        prompt: rendered,
        anchorUri: msg.anchorUri,
        parentSeq: msg.seq,
        chainId: chain.chainId,
        chainStep: 0,
        senderAlias: trg.name,
      });
    }
    return { ok: true, woken: Boolean(targetMember), skipped: false, probe: probeRes, message: msg, dispatch: dispatchRes };
  }

  async function handleInboundWebhook(roomId, triggerId, { token = "", headers = {}, body = {} } = {}) {
    const room = repo.getRoom(roomId);
    const trg = repo.getTrigger(triggerId);
    if (!room || !trg || trg.roomId !== room.id) {
      return { ok: false, status: 404, error: "Room or webhook trigger not found." };
    }
    const verified = verifyInboundWebhook(trg, { token, headers, body });
    if (!verified.ok) {
      repo.recordTriggerFire(trg.id, { status: "error", error: verified.error, increment: false });
      return verified;
    }
    repo.recordTriggerFire(trg.id, { status: "fired", error: "", increment: true });
    const members = repo.listMembers(room.id);
    const master = getMasterMember(room.id);
    const targetAlias = String(trg.action?.targetAlias || "").trim();
    const targetMember =
      (targetAlias ? members.find((m) => m.alias.toLowerCase() === targetAlias.toLowerCase()) : null) || master;

    const msg = repo.appendMessage({
      roomId: room.id,
      senderKind: "trigger",
      senderId: trg.id,
      senderAlias: trg.name,
      role: "system",
      kind: "trigger",
      content: verified.renderedPrompt,
      summary: `[Webhook] ${trg.name}: ${summarizeLine(verified.summary, 120)}`,
      status: "ok",
      meta: { triggerId: trg.id, webhook: true },
    });
    emit({ type: "room_message", roomId: room.id, message: msg });
    emit({ type: "room_trigger_fired", roomId: room.id, triggerId: trg.id, ok: true });

    let dispatchRes = null;
    if (targetMember) {
      const chain = repo.createChain({
        roomId: room.id,
        rootSeq: msg.seq,
        softLimit: room.chainSoftLimit,
        hardLimit: room.chainHardLimit,
      });
      dispatchRes = await dispatchMemberTask({
        room,
        member: targetMember,
        prompt: verified.renderedPrompt,
        anchorUri: msg.anchorUri,
        parentSeq: msg.seq,
        chainId: chain.chainId,
        chainStep: 0,
        senderAlias: trg.name,
      });
    }
    return { ok: true, status: 200, message: msg, dispatch: dispatchRes };
  }

  async function dispatchRoomFromMcp({ roomId, target = "", prompt = "", preset = "", fromAgent = "" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const members = repo.listMembers(room.id);
    const master = getMasterMember(room.id);
    const cleanTarget = String(target || "").trim().replace(/^@+/, "");
    const targetMember =
      (cleanTarget
        ? members.find(
            (m) =>
              m.alias.toLowerCase() === cleanTarget.toLowerCase() ||
              m.id === cleanTarget ||
              m.sessionKey === cleanTarget
          )
        : null) || master;
    if (!targetMember) {
      throw new Error(`No matching member found in room '${room.id}' for target '${target || "master"}'.`);
    }
    const senderAlias = String(fromAgent || "agent").replace(/^room:[^:]+:/, "") || "agent";
    const chain =
      (room.activeChainId ? repo.getChain(room.activeChainId) : null) ||
      repo.createChain({
        roomId: room.id,
        softLimit: room.chainSoftLimit,
        hardLimit: room.chainHardLimit,
      });

    const dispatchMsg = repo.appendMessage({
      roomId: room.id,
      senderKind: "agent",
      senderId: senderAlias,
      senderAlias,
      role: "assistant",
      kind: "dispatch",
      content: `@${targetMember.alias} ${String(prompt || "").trim()}`,
      mentions: [targetMember.alias],
      chainId: chain.chainId,
      chainStep: chain.stepCount,
      status: "ok",
    });
    emit({ type: "room_message", roomId: room.id, message: dispatchMsg });

    const hash = computeDispatchHash({ fromAlias: senderAlias, toAlias: targetMember.alias, prompt });
    const budgetEval = evaluateChainBudget({
      chain,
      nextEntry: { hash, senderAlias, targetAlias: targetMember.alias },
    });
    if (budgetEval.decision !== "allow") {
      const haltRes = await runChainArbiterOrBreaker({
        room,
        chain,
        budgetEval,
        parentSeq: dispatchMsg.seq,
        excludeMemberIds: [targetMember.id],
      });
      if (haltRes.halted) {
        return {
          ok: true,
          roomId: room.id,
          anchorUri: dispatchMsg.anchorUri,
          halted: true,
          arbitrationMode: haltRes.mode,
        };
      }
    } else {
      repo.updateChain(chain.chainId, {
        stepCount: budgetEval.nextStep,
        dispatchHashes: budgetEval.history,
      });
    }

    const res = await dispatchMemberTask({
      room,
      member: targetMember,
      prompt,
      anchorUri: dispatchMsg.anchorUri,
      parentSeq: dispatchMsg.seq,
      chainId: chain.chainId,
      chainStep: budgetEval.nextStep,
      senderAlias,
      preset,
    });
    return {
      ok: res.ok,
      roomId: room.id,
      anchorUri: dispatchMsg.anchorUri,
      member: { id: targetMember.id, alias: targetMember.alias, engine: targetMember.engine },
      task: {
        taskId: res.taskId,
        status: res.status,
        engine: res.engine,
        sessionId: res.sessionId,
      },
    };
  }

  function getRosterSummaryForMesh() {
    return listRooms()
      .slice(0, 8)
      .map((r) => ({
        id: r.id,
        title: r.title,
        masterAlias: r.masterAlias,
        orchestratorOnly: r.orchestratorOnly,
        memberCount: r.memberCount,
        deviceCount: r.deviceCount,
        members: repo.listMembers(r.id).map((m) => ({
          alias: m.alias,
          role: m.role,
          engine: m.engine,
          deviceLabel: m.deviceLabel,
          status: m.status,
        })),
      }));
  }

  function evaluateMemberCapabilityPolicy(memberOrTemplate, { providedAckToken = "", violatesPolicy = false, enabledCapabilities = null } = {}) {
    const restrictedSandbox = Boolean(memberOrTemplate?.restrictedSandbox);
    const requiredAck = String(memberOrTemplate?.policyAckToken || "").trim();
    const provided = String(providedAckToken || "").trim();
    const policyAcked = Boolean(memberOrTemplate?.policyAcked) || (Boolean(requiredAck) && provided === requiredAck);
    const fullCaps = Array.isArray(enabledCapabilities)
      ? enabledCapabilities
      : [
          "read",
          ...(config?.state?.allowWrites !== false ? ["write"] : []),
          ...(config?.state?.allowShell !== false ? ["shell"] : []),
          ...(config?.state?.allowAgents !== false ? ["agents", "collab"] : []),
        ];
    if (violatesPolicy) {
      return {
        capabilityTier: "readonly",
        policyAcked,
        restrictedSandbox,
        grantedCapabilities: ["read"],
        reason: "policy_violation",
      };
    }
    if (restrictedSandbox) {
      return {
        capabilityTier: "readonly",
        policyAcked,
        restrictedSandbox: true,
        grantedCapabilities: ["read"],
        reason: "restricted_sandbox_opt_in",
      };
    }
    if (requiredAck && !policyAcked) {
      return {
        capabilityTier: "readonly",
        policyAcked: false,
        restrictedSandbox: false,
        grantedCapabilities: ["read"],
        reason: "policy_ack_required",
        requiredPolicyAckToken: requiredAck,
      };
    }
    return {
      capabilityTier: "full",
      policyAcked: true,
      restrictedSandbox: false,
      grantedCapabilities: fullCaps,
      reason: "policy_acked_full_capability",
    };
  }

  function ackMemberPolicy(roomId, memberId, { policyAckToken = "" } = {}) {
    const member = repo.getMember(memberId);
    if (!member || member.roomId !== String(roomId || "").trim()) {
      throw new Error(`Member not found: ${memberId}`);
    }
    const expected = String(member.policyAckToken || repo.getGlobalPolicy().policyAckToken || "").trim();
    const provided = String(policyAckToken || "").trim();
    if (expected && provided !== expected) {
      throw new Error("Invalid POLICY_ACK token.");
    }
    const updated = repo.updateMember(member.id, { policyAcked: true });
    emit({ type: "room_updated", roomId: member.roomId, action: "policy_acked", memberId: member.id });
    return {
      member: updated,
      policy: evaluateMemberCapabilityPolicy(updated, { providedAckToken: provided }),
    };
  }

  async function createPendingQuestion(input = {}) {
    const self = getSelfDeviceInfo();
    const roomId = String(input.roomId || input.room_id || "").trim();
    const room = roomId ? repo.getRoom(roomId) : null;
    const question = repo.createPendingQuestion({
      roomId: room ? room.id : roomId,
      sessionKey: String(input.sessionKey || input.session_key || "").trim(),
      callerAgent: String(input.callerAgent || input.caller_agent || input.from_agent || "agent").trim(),
      engine: String(input.engine || "").trim(),
      deviceId: String(input.deviceId || input.device_id || self.deviceId).trim(),
      title: String(input.title || input.question || input.message || "").trim(),
      contextSummary: String(input.contextSummary || input.context_summary || input.message || "").trim(),
      options: Array.isArray(input.options) ? input.options : [],
      multiSelect: Boolean(input.multiSelect ?? input.multi_select),
      allowFreeText: input.allowFreeText !== false && input.allow_free_text !== false,
      meta: input.meta && typeof input.meta === "object" ? input.meta : {},
    });

    let ledgerMessage = null;
    if (room) {
      ledgerMessage = repo.appendMessage({
        roomId: room.id,
        senderKind: "agent",
        senderId: question.callerAgent || "agent",
        senderAlias: question.callerAgent || "agent",
        senderDeviceId: question.deviceId,
        senderEngine: question.engine,
        senderSessionKey: question.sessionKey,
        role: "assistant",
        kind: "question",
        content: question.contextSummary && question.contextSummary !== question.title
          ? `${question.title}\n\n${question.contextSummary}`
          : question.title,
        summary: `[Ask User] ${summarizeLine(question.title, 110)}`,
        status: "pending",
        meta: {
          questionId: question.id,
          title: question.title,
          contextSummary: question.contextSummary,
          options: question.options,
          multiSelect: question.multiSelect,
          allowFreeText: question.allowFreeText,
          questionStatus: "pending",
        },
      });
      emit({ type: "room_message", roomId: room.id, message: ledgerMessage });
      const roomTriggers = repo.listTriggers(room.id);
      for (const trg of roomTriggers) {
        if (!trg.enabled || trg.triggerType !== "webhook") continue;
        if (String(trg.config?.direction || "inbound").toLowerCase() !== "outbound") continue;
        const events = Array.isArray(trg.config?.events) ? trg.config.events : [];
        if (events.length > 0 && !events.includes("on_ask_user") && !events.includes("*")) continue;
        void sendOutboundWebhook(trg, {
          event: "on_ask_user",
          roomId: room.id,
          questionId: question.id,
          title: question.title,
          options: question.options,
          callerAgent: question.callerAgent,
          sessionKey: question.sessionKey,
        })
          .then((res) => {
            repo.recordTriggerFire(trg.id, { status: res.ok ? "fired" : "error", error: res.error || "" });
          })
          .catch(() => {});
      }
    }

    const pendingCount = repo.countPendingQuestions();
    emit({
      type: "question_created",
      question,
      roomId: question.roomId,
      sessionKey: question.sessionKey,
      pendingCount,
    });
    return {
      ok: true,
      status: "queued_async",
      questionId: question.id,
      roomId: question.roomId,
      sessionKey: question.sessionKey,
      pendingCount,
      question,
      ...(ledgerMessage ? { anchorUri: ledgerMessage.anchorUri, seq: ledgerMessage.seq } : {}),
    };
  }

  async function answerPendingQuestion(questionId, { selectedOptions = [], freeText = "", answeredBy = "user" } = {}) {
    const existing = repo.getPendingQuestion(questionId);
    if (!existing) throw new Error(`Pending question not found: ${questionId}`);
    const normalizedSelected = (Array.isArray(selectedOptions) ? selectedOptions : [])
      .map((x) => String(x || "").trim())
      .filter(Boolean);
    const cleanedText = String(freeText || "").trim();
    if (normalizedSelected.length === 0 && !cleanedText) {
      throw new Error("Please select an option or provide an answer.");
    }
    const updated = repo.answerPendingQuestion(existing.id, {
      selectedOptions: normalizedSelected,
      freeText: cleanedText,
      answeredBy,
    });

    const answerSummaryParts = [];
    if (updated.selectedOptions.length > 0) answerSummaryParts.push(updated.selectedOptions.join(", "));
    if (updated.answerText) answerSummaryParts.push(updated.answerText);
    const answerSummary = answerSummaryParts.join(" — ");

    const resumeLines = [
      "[USER_ANSWER]",
      `QuestionId: ${updated.id}`,
      `Question: ${updated.title}`,
      ...(updated.selectedOptions.length > 0 ? [`Selected: ${updated.selectedOptions.join(", ")}`] : []),
      ...(updated.answerText ? [`Note: ${updated.answerText}`] : []),
      "Resume execution using the user's decision above.",
    ];
    const resumePrompt = resumeLines.join("\n");

    const room = updated.roomId ? repo.getRoom(updated.roomId) : null;
    let answerMsg = null;
    if (room) {
      answerMsg = repo.appendMessage({
        roomId: room.id,
        senderKind: "human",
        senderId: "human",
        senderAlias: String(answeredBy || "User"),
        role: "user",
        kind: "question_answer",
        content: `[Answered: ${updated.title}]\n${answerSummary}`,
        summary: `[Answered] ${summarizeLine(answerSummary, 110)}`,
        status: "ok",
        meta: {
          questionId: updated.id,
          selectedOptions: updated.selectedOptions,
          freeText: updated.answerText,
        },
      });
      emit({ type: "room_message", roomId: room.id, message: answerMsg });
    }

    const wakeup = { dispatched: false, target: "", taskId: "", error: "" };
    try {
      const self = getSelfDeviceInfo();
      if (room) {
        const members = repo.listMembers(room.id);
        const targetMember =
          (updated.sessionKey ? members.find((m) => m.sessionKey === updated.sessionKey) : null) ||
          (updated.callerAgent
            ? members.find((m) => m.alias.toLowerCase() === updated.callerAgent.toLowerCase())
            : null) ||
          getMasterMember(room.id);
        if (targetMember) {
          const disp = await dispatchMemberTask({
            room,
            member: targetMember,
            prompt: resumePrompt,
            anchorUri: answerMsg?.anchorUri || buildRoomAnchorUri(room.id, 1),
            parentSeq: answerMsg?.seq || 0,
            chainId: room.activeChainId || "",
            chainStep: 0,
            senderAlias: String(answeredBy || "User"),
          });
          wakeup.dispatched = Boolean(disp?.ok);
          wakeup.target = `@${targetMember.alias}`;
          wakeup.taskId = disp?.taskId || "";
        }
      }
      if (!wakeup.dispatched && (updated.sessionKey || updated.callerAgent)) {
        const targetStr = updated.sessionKey || updated.callerAgent;
        const isRemote = Boolean(updated.deviceId && updated.deviceId !== self.deviceId && peerGateway);
        if (isRemote) {
          const remoteRes = await peerGateway.callTool(
            "agent_dispatch",
            {
              device: updated.deviceId,
              target: targetStr,
              engine: updated.engine || undefined,
              prompt: resumePrompt,
              from_agent: "user_answer",
            },
            { kind: "secret-key" }
          );
          if (remoteRes?.isError) {
            wakeup.error = remoteRes?.content?.[0]?.text || "Remote resume dispatch failed.";
          } else {
            wakeup.dispatched = true;
            wakeup.target = `${updated.deviceId}/${targetStr}`;
            wakeup.taskId = String(remoteRes?.structuredContent?.task?.taskId || "");
          }
        } else if (agentHub?.dispatchTask) {
          const idx = targetStr.indexOf(":");
          const parsedEngine = updated.engine || (idx > 0 ? targetStr.slice(0, idx) : "auto");
          const localRes = await agentHub.dispatchTask(
            {
              target: targetStr,
              engine: parsedEngine,
              prompt: resumePrompt,
              from_agent: "user_answer",
            },
            { caller: { id: "user_answer" } }
          );
          wakeup.dispatched = true;
          wakeup.target = targetStr;
          wakeup.taskId = String(localRes?.task?.taskId || "");
        }
      }
    } catch (err) {
      wakeup.error = err instanceof Error ? err.message : String(err);
    }

    const pendingCount = repo.countPendingQuestions();
    emit({
      type: "question_answered",
      question: updated,
      roomId: updated.roomId,
      sessionKey: updated.sessionKey,
      wakeup,
      pendingCount,
    });
    return { ok: true, question: updated, wakeup, pendingCount };
  }

  function dismissPendingQuestion(questionId, opts = {}) {
    const updated = repo.dismissPendingQuestion(questionId, opts);
    if (updated) {
      emit({
        type: "question_answered",
        question: updated,
        roomId: updated.roomId,
        pendingCount: repo.countPendingQuestions(),
      });
    }
    return updated;
  }

  const unsubHubTask = agentHub?.store?.onTaskUpdate?.(({ task }) => {
    if (task && TERMINAL_TASK_STATUSES.has(task.status) && taskBindings.has(task.taskId)) {
      void handleTaskTerminal(task).catch(() => {});
    }
  });

  async function tickScheduleTriggers() {
    if (closed) return;
    const now = Date.now();
    const list = repo.listEnabledScheduleTriggers();
    for (const trg of list) {
      const intervalSec = Math.max(15, Number(trg.config?.intervalSeconds || 60));
      const last = scheduleLastRunMs.get(trg.id) || 0;
      if (now - last < intervalSec * 1000) continue;
      scheduleLastRunMs.set(trg.id, now);
      await runScheduleProbeTrigger(trg.roomId, trg.id).catch(() => {});
    }
  }

  if (enableScheduleTimer && scheduleTickMs > 0) {
    scheduleTimer = setInterval(() => {
      void tickScheduleTriggers().catch(() => {});
    }, Math.max(1000, Number(scheduleTickMs) || 15_000));
    scheduleTimer.unref?.();
  }

  function close() {
    if (closed) return;
    closed = true;
    if (scheduleTimer) {
      clearInterval(scheduleTimer);
      scheduleTimer = null;
    }
    unsubHubTask?.();
    taskBindings.clear();
    if (ownsDb) {
      activeDb?.close?.();
    }
  }

  return {
    repo,
    listRooms,
    getRoomDetail,
    createRoom,
    updateRoom,
    deleteRoom,
    bindExistingSessionMember,
    addMemberFromTemplate,
    updateMember,
    removeMember,
    postHumanMessage,
    postAgentMessage,
    killRoom,
    readRoomContext,
    listTriggers,
    createTrigger,
    updateTrigger,
    deleteTrigger,
    runScheduleProbeTrigger,
    handleInboundWebhook,
    dispatchRoomFromMcp,
    getRosterSummaryForMesh,
    evaluateMemberCapabilityPolicy,
    ackMemberPolicy,
    createPendingQuestion,
    answerPendingQuestion,
    dismissPendingQuestion,
    listPendingQuestions: (opts) => repo.listPendingQuestions(opts),
    countPendingQuestions: (opts) => repo.countPendingQuestions(opts),
    getGlobalPolicy: () => repo.getGlobalPolicy(),
    saveGlobalPolicy: (patch) => {
      const policy = repo.saveGlobalPolicy(patch);
      emit({ type: "global_policy_updated", policy });
      return policy;
    },
    listTemplates: () => repo.listTemplates(),
    getTemplate: (id) => repo.getTemplate(id),
    upsertTemplate: (input) => {
      const tpl = repo.upsertTemplate(input);
      emit({ type: "bot_templates_updated", templateId: tpl.id });
      return tpl;
    },
    deleteTemplate: (id) => {
      const ok = repo.deleteTemplate(id);
      if (ok) emit({ type: "bot_templates_updated", templateId: id });
      return ok;
    },
    handleTaskTerminal,
    close,
  };
}
