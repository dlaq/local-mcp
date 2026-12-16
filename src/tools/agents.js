import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";
import { buildRemoteSessionUrl, buildRemoteWorkbenchLinks } from "../core/remote-links.js";
import { isHandoffAnchorRef, readHandoffSnapshot, resolveDefaultHandoffDir } from "../ui/handoff.js";

function withTaskRemoteLinks(result, { config, authContext, fallbackEngine = "" } = {}) {
  if (!result || typeof result !== "object") return result;
  const links = buildRemoteWorkbenchLinks({ config, authContext });
  const taskObj = result.task && typeof result.task === "object" ? result.task : null;
  const engine = taskObj?.engine || result.engine || fallbackEngine || "";
  const sessionId = taskObj?.sessionId || result.sessionId || taskObj?.result?.sessionId || "";
  const sessionUrl = buildRemoteSessionUrl({ config, authContext, engine, sessionId });
  return {
    ...result,
    workbenchUrl: links.workbenchUrl,
    ...(sessionUrl ? { sessionUrl } : {}),
    ...(taskObj
      ? {
          task: {
            ...taskObj,
            ...(sessionUrl ? { sessionUrl } : {}),
          },
        }
      : {}),
  };
}

function requireAgentReadCapability(auth, config, authContext) {
  if (!config.state.allowAgents) {
    throw new Error("ALLOW_AGENTS is disabled in LocalMCP settings.");
  }
  auth.requireReadAuth(authContext);
}

export function createAgentTools({ config, auth, agentHub }) {
  return [
    {
      name: "agent_list",
      title: "List agents",
      description: "List or full-text search engines, projects, sessions, and tasks.",
      inputSchema: {
        type: "object",
        properties: {
          from_agent: { type: "string" },
          engine: { type: "string" },
          project: { type: "string" },
          room_id: { type: "string" },
          query: { type: "string" },
          include_sessions: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 30 },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Listing local agents", "Agent directory ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        requireAgentReadCapability(auth, config, authContext);
        if (args?.room_id && agentHub?.roomService) {
          const detail = agentHub.roomService.getRoomDetail(args.room_id);
          if (!detail) throw new Error(`Room not found: ${args.room_id}`);
          return okResult(JSON.stringify({ ok: true, ...detail }), { ok: true, ...detail });
        }
        const raw = await agentHub.listAgents(args, { caller: authContext?.caller });
        const links = buildRemoteWorkbenchLinks({ config, authContext });
        const rooms = agentHub?.roomService ? agentHub.roomService.listRooms() : [];
        const result = {
          ...raw,
          ...(rooms.length > 0 ? { rooms } : {}),
          workbenchUrl: links.workbenchUrl,
          sessionUrlTemplate: links.sessionUrlTemplate,
        };
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_project",
      title: "Manage projects",
      description: "List/create/register projects.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "register"] },
          project: { type: "string" },
          name: { type: "string" },
          path: { type: "string" },
          parent_dir: { type: "string" },
          git_init: { type: "boolean" },
          engines: { type: "array", items: { type: "string" } },
          engine: { type: "string" },
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          from_agent: { type: "string" },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Managing agent project", "Agent project updated", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "list";
        if (!action || action === "list") {
          requireAgentReadCapability(auth, config, authContext);
        } else {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        }
        const result = await agentHub.manageProject(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_register",
      title: "Register agent",
      description: "Register/renew an agent.",
      inputSchema: {
        type: "object",
        properties: {
          agent_id: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          engine: { type: "string" },
          role: { type: "string" },
          workspace: { type: "string" },
          delivery_mode: { type: "string", enum: ["push", "inbox"] },
          target_id: { type: "string" },
          status: { type: "string" },
          ttl_seconds: { type: "integer", minimum: 60, maximum: 604800 },
          from_agent: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["agent_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Registering agent", "Agent registered", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const result = await agentHub.registerAgent(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_dispatch",
      title: "Dispatch task to an agent",
      description: "Dispatch a task to an agent or engine; returns sessionUrl for live Remote Workbench preview.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string" },
          engine: { type: "string" },
          prompt: { type: "string" },
          project: { type: "string" },
          cwd: { type: "string" },
          create_project: { type: "boolean" },
          git_init: { type: "boolean" },
          new_session: { type: "boolean" },
          interrupt: { type: "boolean" },
          delivery_mode: { type: "string", enum: ["auto", "steer", "queue", "interrupt"] },
          title: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          profile: { type: "string" },
          preset: { type: "string", enum: ["handoff", "advisor", "committee"] },
          as_user: { type: "boolean" },
          headless: { type: "boolean" },
          wait_seconds: { type: "integer", minimum: 0, maximum: 20 },
          ttl_seconds: { type: "integer", minimum: 60, maximum: 604800 },
          from_agent: { type: "string", description: "Caller." },
          from_session: { type: "string" },
          reply_to: { type: "string" },
          room_id: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Dispatching agent task", "Agent task dispatched", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        if (args?.room_id && agentHub?.roomService) {
          const roomRes = await agentHub.roomService.dispatchRoomFromMcp({
            roomId: args.room_id,
            target: args.target || "",
            prompt: args.prompt,
            preset: args.preset || "",
            fromAgent: args.from_agent || authContext?.caller?.id || "",
          });
          return okResult(JSON.stringify(roomRes), roomRes);
        }
        const raw = await agentHub.dispatchTask(args, { caller: authContext?.caller });
        const result = withTaskRemoteLinks(raw, { config, authContext, fallbackEngine: args?.engine || "" });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_result",
      title: "Agent task result",
      description: "Query, cancel, or report task results.",
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          action: { type: "string", enum: ["get", "cancel", "complete", "fail", "input_required"] },
          message: { type: "string" },
          result_text: { type: "string" },
          output_cursor: { type: "integer", minimum: 0 },
          max_chars: { type: "integer", minimum: 200, maximum: 32000 },
          from_agent: { type: "string" },
          from_session: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Checking agent task result", "Agent task status ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "get";
        if (!action || action === "get") {
          requireAgentReadCapability(auth, config, authContext);
        } else {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        }
        const raw = await agentHub.getOrUpdateResult(args, { caller: authContext?.caller });
        const result = withTaskRemoteLinks(raw, { config, authContext });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_notify",
      title: "Notify agent or inbox",
      description: "Send, steer, or interrupt agent sessions, read inbox, access room context, or queue async ask_user questions.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["send", "steer", "interrupt", "inbox", "room_read", "room_post", "ask_user"] },
          to_agent: { type: "string" },
          engine: { type: "string" },
          message: { type: "string" },
          title: { type: "string" },
          cwd: { type: "string" },
          as_user: { type: "boolean" },
          delivery_mode: { type: "string", enum: ["auto", "steer", "queue", "interrupt"] },
          interrupt: { type: "boolean" },
          task_id: { type: "string" },
          from_agent: { type: "string" },
          from_session: { type: "string" },
          reply_to: { type: "string" },
          room_id: { type: "string" },
          anchor: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          multi_select: { type: "boolean" },
          policy_ack: { type: "string" },
          mark_read: { type: "boolean" },
          include_read: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Delivering agent notification", "Agent notification complete", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "";
        if (action === "ask_user") {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
          if (!agentHub?.roomService) throw new Error("Room service is unavailable.");
          const res = await agentHub.roomService.createPendingQuestion({
            roomId: args.room_id || "",
            sessionKey: args.reply_to || args.from_session || "",
            callerAgent: args.from_agent || authContext?.caller?.id || "agent",
            engine: args.engine || "",
            title: args.title || args.message || "",
            contextSummary: args.message || "",
            options: Array.isArray(args.options) ? args.options : [],
            multiSelect: Boolean(args.multi_select),
          });
          return okResult(JSON.stringify(res), res);
        }
        if (action === "room_read") {
          requireAgentReadCapability(auth, config, authContext);
          if (args?.anchor && isHandoffAnchorRef(args.anchor)) {
            const handoffDir = resolveDefaultHandoffDir(agentHub?.homeDir || config?.state?.homedir);
            const snap = readHandoffSnapshot(args.anchor, { handoffDir });
            if (!snap) throw new Error(`Handoff snapshot not found: ${args.anchor}`);
            const payload = { ok: true, kind: "handoff_snapshot", handoff: snap };
            return okResult(JSON.stringify(payload), payload);
          }
          if (!agentHub?.roomService) throw new Error("Room service is unavailable.");
          const res = agentHub.roomService.readRoomContext({
            roomId: args.room_id || "",
            anchor: args.anchor || "",
            limit: args.limit || 20,
          });
          return okResult(JSON.stringify(res), res);
        }
        if (action === "room_post") {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
          if (!agentHub?.roomService) throw new Error("Room service is unavailable.");
          const res = await agentHub.roomService.postAgentMessage(args.room_id || "", {
            alias: args.from_agent || authContext?.caller?.id || "agent",
            content: args.message || "",
            taskId: args.task_id || "",
          });
          return okResult(JSON.stringify(res), res);
        }
        if (action === "inbox" && !args?.mark_read) {
          requireAgentReadCapability(auth, config, authContext);
        } else {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        }
        const result = await agentHub.notifyOrInbox(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
  ];
}
