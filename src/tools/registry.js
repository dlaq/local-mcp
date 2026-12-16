import Ajv from "ajv";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { errorResult } from "../core/protocol.js";
import { buildServerInstructions } from "../core/context-discovery.js";
import {
  attachUpdateNoticeToToolResult,
  consumeMcpResultNotice,
} from "../core/updater-client.js";
import { createAgentTools } from "./agents.js";
import { createDesktopCuaTools } from "./desktop-cua.js";
import { createDiagnosticsTools } from "./diagnostics.js";
import { createFilesystemTools } from "./filesystem.js";
import { createWindowsGuiTools } from "./gui-windows.js";
import { createPortProxyTools } from "./port-proxy.js";
import { createSystemTools } from "./system.js";

const WIN_ONLY_TOOLS = new Set([
  "run_powershell",
  "get_cursor_position",
  "move_mouse",
  "mouse_click",
  "press_keys",
  "type_text",
]);

const MAC_ONLY_TOOLS = new Set(["run_applescript"]);

const AGENT_TOOLS = new Set([
  "agent_list",
  "agent_project",
  "agent_register",
  "agent_dispatch",
  "agent_result",
  "agent_notify",
]);

function stripControlPinFromSchema(schema) {
  if (!schema || typeof schema !== "object" || !schema.properties?.control_pin) {
    return schema;
  }
  const { control_pin: _pin, ...restProps } = schema.properties;
  return { ...schema, properties: restProps };
}

export function createToolRegistry({ config, auth, audit, agentHub, portProxy, onToolsChanged, peerGateway = null }) {
  let getToolMetaImpl = () => ({ toolCount: 0, toolsHash: "" });
  const systemTools = createSystemTools({
    config,
    auth,
    audit,
    agentHub,
    getToolMeta: (authContext) => getToolMetaImpl(authContext),
    onToolsChanged,
    peerGateway,
  });
  const diagTools = createDiagnosticsTools({ config, auth });
  const fsTools = createFilesystemTools({ config, auth });
  const guiTools = createWindowsGuiTools({ config, auth });
  const cuaTools = createDesktopCuaTools({ config, auth });
  const agentTools = createAgentTools({ config, auth, agentHub });
  const proxyTools = createPortProxyTools({ config, auth, portProxy });

  const byName = new Map();
  for (const tool of [...systemTools, ...diagTools, ...fsTools, ...guiTools, ...cuaTools, ...agentTools, ...proxyTools]) {
    byName.set(tool.name, tool);
  }

  // Deterministic ordering keeps LLM prompt caches stable across stateless requests.
  const orderedNames = [
    "computer_status",
    "localmcp_info",
    "code_diagnostics",
    "list_directory",
    "read_file",
    "write_file",
    "edit_file",
    "apply_patch",
    "transfer_file",
    "search_files",
    "run_shell",
    "run_command",
    "take_screenshot",
    "open_target",
    "expose_port",
    "run_applescript",
    "run_powershell",
    "get_cursor_position",
    "move_mouse",
    "mouse_click",
    "press_keys",
    "type_text",
    "desktop_inspect",
    "desktop_act",
    "agent_list",
    "agent_project",
    "agent_register",
    "agent_dispatch",
    "agent_result",
    "agent_notify",
  ];

  const orderedTools = orderedNames.map((name) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`Missing required tool registration: ${name}`);
    return tool;
  });

  const descriptors = orderedTools.map(({ handler: _handler, ...descriptor }) => descriptor);
  const descriptorCache = new Map();
  if (peerGateway?.onChange) {
    peerGateway.onChange(() => {
      descriptorCache.clear();
      onToolsChanged?.();
    });
  }

  function isToolVisibleOnPlatform(name, platform, allowAgents) {
    if (!allowAgents && AGENT_TOOLS.has(name)) return false;
    if (platform === "win32" && MAC_ONLY_TOOLS.has(name)) return false;
    if (platform !== "win32" && WIN_ONLY_TOOLS.has(name)) return false;
    if (platform !== "darwin" && MAC_ONLY_TOOLS.has(name)) return false;
    return true;
  }

  function descriptorsFor(authContext) {
    const platform = config.state.platform;
    const allowAgents = config.state.allowAgents !== false;
    const isOAuth = Boolean(authContext?.kind === "oauth" && config.getCapabilities().oauth);
    const showPin = Boolean(
      authContext?.kind !== "secret-key" &&
        authContext?.kind !== "secret" &&
        (config.state.controlPin || config.state.requireOAuthApprovalPin)
    );
    const peerVersion = peerGateway ? peerGateway.getSchemaVersion() : "0";

    const cacheKey = `${platform}|${allowAgents ? 1 : 0}|${isOAuth ? 1 : 0}|${showPin ? 1 : 0}|${peerVersion}`;
    const hit = descriptorCache.get(cacheKey);
    if (hit) return hit;

    const filtered = descriptors
      .filter((d) => isToolVisibleOnPlatform(d.name, platform, allowAgents))
      .map((descriptor) => {
        const inputSchema = showPin ? descriptor.inputSchema : stripControlPinFromSchema(descriptor.inputSchema);
        if (isOAuth) {
          return inputSchema === descriptor.inputSchema ? descriptor : { ...descriptor, inputSchema };
        }
        // Non-OAuth sessions omit ChatGPT-only _meta, title, and false boolean annotation hints to keep tool schemas lean.
        const { _meta: _omitMeta, title: _omitTitle, annotations: rawAnn, ...lean } = descriptor;
        const compactAnn = {};
        if (rawAnn?.readOnlyHint) compactAnn.readOnlyHint = true;
        if (rawAnn?.destructiveHint) compactAnn.destructiveHint = true;
        return {
          ...lean,
          ...(Object.keys(compactAnn).length > 0 ? { annotations: compactAnn } : {}),
          inputSchema,
        };
      });

    const finalTools = peerGateway ? peerGateway.getInjectedDescriptors(filtered) : filtered;
    descriptorCache.set(cacheKey, finalTools);
    return finalTools;
  }

  let instructionsCache = { key: "", at: 0, text: "" };

  function getInstructions() {
    const now = Date.now();
    let guideMtime = 0;
    try {
      if (config.state.guideFilePath) guideMtime = statSync(config.state.guideFilePath).mtimeMs || 0;
    } catch {}
    const peerVersion = peerGateway ? peerGateway.getSchemaVersion() : "0";
    const roomCount = agentHub?.roomService?.listRooms?.().length || 0;
    const key = `${config.state.configGeneration || 0}|${guideMtime}|${config.state.platform}|${config.state.defaultShell || "auto"}|${config.state.serverName}|${config.state.uiLanguage}|${config.state.primarySkillDir}|${(config.state.disabledSkills || []).join(",")}|${(config.state.pinnedSkills || []).join(",")}|${config.state.allowedRoots.join(";")}|${peerVersion}|r${roomCount}`;
    if (instructionsCache.key === key && now - instructionsCache.at < 5000) {
      return instructionsCache.text;
    }
    const text = buildServerInstructions({ config, peerGateway, roomService: agentHub?.roomService || null });
    instructionsCache = { key, at: now, text };
    return text;
  }

  function computeToolsHash(authContext) {
    const list = descriptorsFor(authContext);
    return createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16);
  }

  getToolMetaImpl = (authContext) => {
    const list = descriptorsFor(authContext);
    return {
      toolCount: list.length,
      toolsHash: createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16),
    };
  };

  function createStatelessMcpServer(authContext, { includeInstructions = true } = {}) {
    const server = new Server(
      { name: config.state.serverName, version: config.state.version },
      {
        capabilities: { tools: { listChanged: true } },
        ...(includeInstructions ? { instructions: getInstructions() } : {}),
      }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: descriptorsFor(authContext) }));
    server.setRequestHandler(CallToolRequestSchema, (request) => callTool(request, authContext));

    return server;
  }

  const ajv = new Ajv({ strict: false });
  const validators = new Map(orderedTools.map((tool) => [tool.name, ajv.compile(tool.inputSchema)]));

  function formatAjvValidationError(toolName, errors) {
    if (!Array.isArray(errors) || errors.length === 0) {
      return `Invalid arguments for ${toolName}.`;
    }
    const parts = errors.map((e) => {
      const loc = e.instancePath ? `args${e.instancePath.replace(/\//g, ".")}` : "args";
      if (e.keyword === "additionalProperties" && e.params?.additionalProperty) {
        return `${loc} has unknown property '${e.params.additionalProperty}'`;
      }
      if (e.keyword === "required" && e.params?.missingProperty) {
        return `${loc} missing required property '${e.params.missingProperty}'`;
      }
      return `${loc} ${e.message || "is invalid"}`.trim();
    });
    return `Invalid arguments for ${toolName}: ${parts.join("; ")}`;
  }

  async function callTool(request, authContext) {
    const toolName = String(request.params?.name || "");
    const args = request.params?.arguments === undefined ? {} : request.params.arguments;
    const tool = byName.get(toolName);
    if (!tool) {
      return errorResult(new Error(`Unknown tool: ${toolName}`));
    }

    const started = Date.now();
    const callerId = authContext?.caller?.id ? String(authContext.caller.id) : undefined;
    const validate = validators.get(toolName);

    const peersActive = Boolean(peerGateway?.hasPeers?.());
    const isListDevicesCall =
      Boolean(peerGateway) &&
      toolName === "localmcp_info" &&
      args &&
      typeof args === "object" &&
      typeof args.device === "string" &&
      args.device.trim().toLowerCase() === "list";
    const hasAtPrefixDispatch =
      Boolean(peerGateway) &&
      (toolName === "agent_dispatch" || toolName === "agent_notify") &&
      args &&
      typeof args === "object" &&
      String((toolName === "agent_dispatch" ? args.target : args.to_agent) || "").startsWith("@");

    let argsToValidate = args;
    if (peerGateway && (peersActive || isListDevicesCall || hasAtPrefixDispatch)) {
      const route = peerGateway.resolveCallRoute(toolName, args);
      if (route.mode === "error") {
        await audit?.record?.({
          tool: toolName,
          ok: false,
          authKind: authContext?.kind || "anonymous",
          durationMs: Date.now() - started,
          ...(callerId ? { caller: callerId } : {}),
        });
        return route.errorResult;
      }
      if (route.mode === "devices_list") {
        auth.requireReadAuth(authContext);
        return peerGateway.callTool(toolName, args, authContext, null);
      }
      argsToValidate = route.cleanArgs;
    }

    if (!validate(argsToValidate)) {
      const msg = formatAjvValidationError(toolName, validate.errors);
      await audit?.record?.({
        tool: toolName,
        ok: false,
        authKind: authContext?.kind || "anonymous",
        durationMs: Date.now() - started,
        ...(callerId ? { caller: callerId } : {}),
      });
      return errorResult(new Error(msg));
    }

    if (peerGateway && (peersActive || hasAtPrefixDispatch)) {
      const route = peerGateway.resolveCallRoute(toolName, args);
      if (route.mode === "remote") {
        return peerGateway.callTool(toolName, args, authContext, null);
      }
    }

    try {
      const rawResult = await tool.handler(argsToValidate, { authContext });
      let result = rawResult;
      if (rawResult && !rawResult.isError) {
        let workbenchUrl = "";
        try {
          if (config?.state?.publicMcpUrl) {
            workbenchUrl = new URL("/remote/chat", config.state.publicMcpUrl).toString();
          }
        } catch {}
        const updateNotice = consumeMcpResultNotice({ config, agentHub, workbenchUrl });
        if (updateNotice) {
          result = attachUpdateNoticeToToolResult(rawResult, updateNotice, toolName);
        }
      }
      await audit.record({
        tool: toolName,
        ok: !result?.isError,
        authKind: authContext.kind,
        durationMs: Date.now() - started,
        ...(callerId ? { caller: callerId } : {}),
      });
      return result;
    } catch (error) {
      await audit.record({
        tool: toolName,
        ok: false,
        authKind: authContext.kind,
        durationMs: Date.now() - started,
        ...(callerId ? { caller: callerId } : {}),
      });
      return errorResult(error);
    }
  }

  return {
    tools: orderedTools,
    callTool,
    descriptors,
    descriptorsFor,
    computeToolsHash,
    getInstructions,
    createStatelessMcpServer,
  };
}
