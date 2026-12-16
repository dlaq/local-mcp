import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnvironment, isPathInside } from "../core/config.js";
import { killProcessTree, resolveCliInvocation } from "./process-utils.js";
import { sanitizeSensitiveText } from "./store.js";

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_SUPPORTED_VERSIONS = Object.freeze([1]);

export const ACP_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  REQUEST_CANCELLED: -32800,
  AUTH_REQUIRED: -32000,
  RESOURCE_NOT_FOUND: -32002,
});

export const ACP_TOOL_KINDS = Object.freeze([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

export const ACP_TOOL_STATUSES = Object.freeze([
  "pending",
  "in_progress",
  "completed",
  "failed",
  "cancelled",
]);

export const ACP_PERMISSION_KINDS = Object.freeze([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);

export const ACP_STOP_REASONS = Object.freeze([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_STDERR_LINES = 80;
const DEFAULT_TERMINAL_BYTE_LIMIT = 262_144;
const SHELL_META_RE = /[|;&><`$()]/;

/**
 * Structured error returned by the standard ACP client or agent peer.
 */
export class AcpClientError extends Error {
  constructor(message, { code = ACP_ERROR_CODES.INTERNAL_ERROR, data = null, issue = null, nextStep = "" } = {}) {
    super(message);
    this.name = "AcpClientError";
    this.code = code;
    if (data !== null && data !== undefined) this.data = data;
    if (issue) this.issue = issue;
    if (nextStep) this.nextStep = nextStep;
  }
}

function readPackageVersionSafe() {
  try {
    const pkgPath = new URL("../../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
    return String(parsed?.version || "0.2.5");
  } catch {
    return "0.2.5";
  }
}

function normalizeAgentCapabilities(rawCaps = {}) {
  const caps = rawCaps && typeof rawCaps === "object" ? rawCaps : {};
  const sessionCaps = caps.sessionCapabilities || caps.session_capabilities || {};
  const promptCaps = caps.promptCapabilities || caps.prompt_capabilities || {};
  const mcpCaps = caps.mcpCapabilities || caps.mcp_capabilities || {};
  const authCaps = caps.auth || {};
  const loadSession = Boolean(caps.loadSession ?? caps.load_session ?? sessionCaps.load);
  return {
    ...caps,
    loadSession,
    promptCapabilities: {
      image: Boolean(promptCaps.image),
      audio: Boolean(promptCaps.audio),
      embeddedContext: Boolean(promptCaps.embeddedContext ?? promptCaps.embedded_context),
    },
    mcpCapabilities: {
      http: Boolean(mcpCaps.http),
      sse: Boolean(mcpCaps.sse),
    },
    sessionCapabilities: sessionCaps && typeof sessionCaps === "object" ? sessionCaps : {},
    auth: authCaps && typeof authCaps === "object" ? authCaps : {},
  };
}

function isPrivateRuntimePath(candidatePath, envFilePath = "") {
  const clean = path.resolve(String(candidatePath || ""));
  const parts = clean.split(path.sep);
  if (parts.some((part) => /^(?:\.env(?:\..*)?|\.mcp-(?:audit|artifacts|logs))$/i.test(part))) {
    return true;
  }
  if (envFilePath && path.relative(path.resolve(envFilePath), clean) === "") {
    return true;
  }
  return false;
}

function resolveSyncForRootCheck(targetPath, baseCwd = "") {
  const raw = String(targetPath || "").trim();
  if (!raw) return "";
  const candidate = baseCwd ? path.resolve(baseCwd, raw) : path.resolve(raw);
  let probe = candidate;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const realBase = realpathSync.native?.(probe) || realpathSync(probe);
    return path.join(realBase, path.relative(probe, candidate));
  } catch {
    return candidate;
  }
}

function isInsideAnyRoot(targetPath, roots = [], baseCwd = "") {
  if (!Array.isArray(roots) || roots.length === 0) return true;
  const resolvedTarget = resolveSyncForRootCheck(targetPath, baseCwd);
  if (!resolvedTarget) return false;
  return roots.some((root) => {
    const resolvedRoot = resolveSyncForRootCheck(root);
    return resolvedRoot && isPathInside(resolvedRoot, resolvedTarget);
  });
}

function extractPathsFromToolCall(toolCall = {}) {
  const paths = [];
  const pushPath = (val) => {
    const clean = String(val || "").trim();
    if (clean && !paths.includes(clean)) paths.push(clean);
  };
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc?.path) pushPath(loc.path);
    }
  }
  if (Array.isArray(toolCall.content)) {
    for (const item of toolCall.content) {
      if (item?.type === "diff" && item.path) pushPath(item.path);
    }
  }
  const raw = toolCall.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const key of ["path", "file_path", "filePath", "targetPath", "TargetFile", "AbsolutePath", "DirectoryPath", "cwd"]) {
      if (typeof raw[key] === "string") pushPath(raw[key]);
    }
    if (Array.isArray(raw.paths)) {
      for (const p of raw.paths) {
        if (typeof p === "string") pushPath(p);
      }
    }
  }
  return paths;
}

function extractCommandInfo(toolCall = {}) {
  const raw = toolCall.rawInput;
  let cmdLine = "";
  let firstToken = "";
  if (typeof raw === "string") {
    cmdLine = raw.trim();
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (Array.isArray(raw.command)) {
      cmdLine = raw.command.map(String).join(" ").trim();
      firstToken = String(raw.command[0] || "").trim();
    } else {
      cmdLine = String(raw.command || raw.cmd || raw.CommandLine || raw.script || "").trim();
    }
  }
  if (!cmdLine && typeof toolCall.title === "string") {
    const m = toolCall.title.match(/^(?:run|exec|execute|shell)[:\s]+(.+)$/i);
    if (m?.[1]) cmdLine = m[1].trim();
  }
  if (!firstToken && cmdLine) {
    const quoted = cmdLine.match(/^(?:"([^"]+)"|'([^']+)')(?:\s|$)/);
    if (quoted) {
      firstToken = quoted[1] || quoted[2] || "";
    } else {
      const tokens = cmdLine.split(/\s+/).filter(Boolean);
      firstToken = tokens[0] ? tokens[0].replace(/^["']|["']$/g, "") : "";
    }
  }
  const executable = firstToken.replace(/^["']|["']$/g, "");
  return { cmdLine, executable, hasShellMeta: SHELL_META_RE.test(cmdLine) };
}

function isSafeExecutableAllowed(executable, safeExecutables) {
  if (!executable || !(safeExecutables instanceof Set)) return false;
  if (safeExecutables.has(executable)) return true;
  const base = String(executable).split(/[\\/]/).pop() || "";
  const noExt = base.replace(/\.(?:exe|cmd|bat)$/i, "");
  return safeExecutables.has(base) || safeExecutables.has(noExt);
}

/**
 * Select the best matching ACP PermissionOption for an allow or reject decision.
 */
export function pickPermissionOption(options = [], decision = "deny") {
  const list = Array.isArray(options) ? options : [];
  if (decision === "allow") {
    return (
      list.find((o) => o?.kind === "allow_once") ||
      list.find((o) => o?.kind === "allow_always") ||
      null
    );
  }
  return (
    list.find((o) => o?.kind === "reject_once") ||
    list.find((o) => o?.kind === "reject_always") ||
    null
  );
}

/**
 * Evaluate an ACP `session/request_permission` payload against LocalMCP permissions.
 * Returns { decision: "allow" | "deny" | "ask", reason: string, option: object | null }.
 */
export function evaluateAcpPermissionPolicy({
  toolCall = {},
  options = [],
  sessionCwd = "",
  config = null,
  policyMode = "balanced",
} = {}) {
  const kind = String(toolCall?.kind || "other").trim().toLowerCase() || "other";
  const state = config?.state || {};
  const allowWrites = state.allowWrites !== undefined ? Boolean(state.allowWrites) : true;
  const allowShell = state.allowShell !== undefined ? Boolean(state.allowShell) : true;
  const allowUnsafeShell = Boolean(state.allowUnsafeShell);
  const safeExecutables = state.safeExecutables instanceof Set ? state.safeExecutables : new Set();
  const allowedRoots = Array.isArray(state.allowedRoots) ? state.allowedRoots : [];
  const envFilePath = String(state.envFilePath || "");
  const referencedPaths = extractPathsFromToolCall(toolCall);

  for (const p of referencedPaths) {
    if (isPrivateRuntimePath(p, envFilePath)) {
      return {
        decision: "deny",
        reason: "private_runtime_path",
        option: pickPermissionOption(options, "deny"),
      };
    }
  }

  const pathsInsideRoots =
    referencedPaths.length === 0 ||
    referencedPaths.every((p) => isInsideAnyRoot(p, allowedRoots, sessionCwd));

  if (kind === "edit" || kind === "delete" || kind === "move") {
    if (!allowWrites) {
      return {
        decision: "deny",
        reason: "allow_writes_disabled",
        option: pickPermissionOption(options, "deny"),
      };
    }
    if (kind === "delete" && policyMode !== "auto_approve") {
      return {
        decision: "ask",
        reason: "destructive_delete_requires_confirmation",
        option: null,
      };
    }
    if (!pathsInsideRoots) {
      return {
        decision: policyMode === "strict_deny" ? "deny" : "ask",
        reason: "path_outside_allowed_roots",
        option: policyMode === "strict_deny" ? pickPermissionOption(options, "deny") : null,
      };
    }
    if (policyMode === "prompt_all") {
      return {
        decision: "ask",
        reason: "prompt_all_policy",
        option: null,
      };
    }
    return {
      decision: "allow",
      reason: "within_allowed_writes",
      option: pickPermissionOption(options, "allow"),
    };
  }

  if (kind === "execute") {
    if (!allowShell) {
      return {
        decision: "deny",
        reason: "allow_shell_disabled",
        option: pickPermissionOption(options, "deny"),
      };
    }
    if (!pathsInsideRoots) {
      return {
        decision: policyMode === "strict_deny" ? "deny" : "ask",
        reason: "path_outside_allowed_roots",
        option: policyMode === "strict_deny" ? pickPermissionOption(options, "deny") : null,
      };
    }
    const cmdInfo = extractCommandInfo(toolCall);
    const safeCmd =
      Boolean(cmdInfo.executable) &&
      !cmdInfo.hasShellMeta &&
      isSafeExecutableAllowed(cmdInfo.executable, safeExecutables);
    if (!allowUnsafeShell && !safeCmd && policyMode !== "auto_approve") {
      return {
        decision: "ask",
        reason: "shell_execution_requires_confirmation",
        option: null,
      };
    }
    if (policyMode === "prompt_all") {
      return {
        decision: "ask",
        reason: "prompt_all_policy",
        option: null,
      };
    }
    return {
      decision: "allow",
      reason: allowUnsafeShell ? "unsafe_shell_enabled" : "safe_executable_allowed",
      option: pickPermissionOption(options, "allow"),
    };
  }

  if (kind === "read" || kind === "search" || kind === "think") {
    if (!pathsInsideRoots) {
      return {
        decision: policyMode === "strict_deny" ? "deny" : "ask",
        reason: "path_outside_allowed_roots",
        option: policyMode === "strict_deny" ? pickPermissionOption(options, "deny") : null,
      };
    }
    if (policyMode === "prompt_all") {
      return {
        decision: "ask",
        reason: "prompt_all_policy",
        option: null,
      };
    }
    return {
      decision: "allow",
      reason: "read_only_within_roots",
      option: pickPermissionOption(options, "allow"),
    };
  }

  if (policyMode === "auto_approve" && pathsInsideRoots) {
    return {
      decision: "allow",
      reason: "auto_approve_policy",
      option: pickPermissionOption(options, "allow"),
    };
  }

  return {
    decision: "ask",
    reason: "confirmation_required",
    option: null,
  };
}

function truncateUtf8FromStart(buf, maxBytes) {
  if (!Buffer.isBuffer(buf) || buf.length <= maxBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to keep valid character boundaries.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return {
    text: buf.subarray(start).toString("utf8"),
    truncated: true,
  };
}

/**
 * Normalize an ACP `ContentBlock` array or single block into plain text.
 */
export function extractAcpContentText(blockOrList) {
  if (!blockOrList) return "";
  if (typeof blockOrList === "string") return blockOrList;
  const list = Array.isArray(blockOrList) ? blockOrList : [blockOrList];
  const parts = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "resource" && typeof item.resource?.text === "string") {
      parts.push(item.resource.text);
    } else if (item.type === "resource_link" && (item.uri || item.name)) {
      parts.push(`[${item.name || item.uri}](${item.uri || ""})`);
    } else if (item.type === "content" && item.content) {
      const inner = extractAcpContentText(item.content);
      if (inner) parts.push(inner);
    } else if (item.type === "diff") {
      const header = `Diff ${item.path || ""}`.trim();
      parts.push(`${header}\n${item.newText || ""}`.trim());
    }
  }
  return parts.join("\n");
}

function createInitialSessionState(sessionId, cwd = "") {
  return {
    sessionId,
    cwd,
    title: "",
    updatedAt: "",
    modes: null,
    models: null,
    configOptions: [],
    availableCommands: [],
    plan: [],
    plansById: new Map(),
    usage: null,
    toolCalls: new Map(),
    toolCallOrder: [],
    agentMessageParts: [],
    agentThoughtParts: [],
    userMessageParts: [],
  };
}

/**
 * Standard Agent Client Protocol (ACP v1) client over NDJSON JSON-RPC 2.0 stdio.
 */
export class AcpClient extends EventEmitter {
  constructor({
    command,
    args = [],
    cwd = process.cwd(),
    env = null,
    clientInfo = null,
    clientCapabilities = null,
    config = null,
    policyMode = "balanced",
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    promptTimeoutMs = 0,
    onUpdate = null,
    onPermissionRequest = null,
    onLog = null,
  } = {}) {
    super();
    if (!command || typeof command !== "string") {
      throw new TypeError("AcpClient requires a command string.");
    }
    this.command = command;
    this.args = Array.isArray(args) ? args.map(String) : [];
    this.cwd = path.resolve(String(cwd || process.cwd()));
    this.env = env ? { ...childEnvironment(), ...env } : childEnvironment();
    this.config = config || null;
    this.policyMode = policyMode;
    this.requestTimeoutMs = Math.max(0, Number(requestTimeoutMs) || 0);
    this.promptTimeoutMs = Math.max(0, Number(promptTimeoutMs) || 0);
    this.clientInfo = clientInfo || {
      name: "local-mcp",
      title: "LocalMCP",
      version: readPackageVersionSafe(),
    };
    this._explicitCapabilities = clientCapabilities;
    this.onUpdate = typeof onUpdate === "function" ? onUpdate : null;
    this.onPermissionRequest = typeof onPermissionRequest === "function" ? onPermissionRequest : null;
    this.onLog = typeof onLog === "function" ? onLog : null;

    this.child = null;
    this.pid = null;
    this.started = false;
    this.initialized = false;
    this.closed = false;
    this.protocolVersion = null;
    this.agentCapabilities = normalizeAgentCapabilities({});
    this.agentInfo = null;
    this.authMethods = [];

    this._nextId = 0;
    this._stdoutBuf = "";
    this._stderrLines = [];
    this._pendingRequests = new Map();
    this._pendingPermissions = new Map();
    this._terminals = new Map();
    this._sessions = new Map();
  }

  getClientCapabilities() {
    if (this._explicitCapabilities && typeof this._explicitCapabilities === "object") {
      return this._explicitCapabilities;
    }
    const allowWrites = this.config ? Boolean(this.config.state?.allowWrites) : true;
    const allowShell = this.config ? Boolean(this.config.state?.allowShell) : true;
    return {
      fs: {
        readTextFile: true,
        writeTextFile: allowWrites,
      },
      terminal: allowShell,
      auth: {
        terminal: false,
      },
    };
  }

  getStderrTail() {
    return this._stderrLines.join("\n");
  }

  getSessionState(sessionId) {
    return this._sessions.get(sessionId) || null;
  }

  async start() {
    if (this.closed) {
      throw new AcpClientError("Cannot start a closed AcpClient.", { code: ACP_ERROR_CODES.INTERNAL_ERROR });
    }
    if (this.started && this.child) return this;

    const invocation = resolveCliInvocation(this.command, this.args, this.env);
    const child = spawn(invocation.bin, invocation.args, {
      cwd: this.cwd,
      env: invocation.env,
      shell: false,
      detached: os.platform() !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.child = child;
    this.pid = child.pid || null;
    this.started = true;

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => this._handleStdoutChunk(chunk));

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => this._handleStderrChunk(chunk));

    child.stdin?.on("error", (err) => {
      this._recordLog(`stdin error: ${err.message}`);
    });

    child.once("error", (err) => {
      const wrapped = new AcpClientError(`ACP agent process error: ${err.message}`, {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
      });
      this._failAllPending(wrapped);
      this.emit("error", wrapped);
    });

    child.once("close", (code, signal) => {
      this.closed = true;
      const tail = this.getStderrTail();
      const errMsg = `ACP agent process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail.slice(-300)}` : ""}`;
      this._failAllPending(new AcpClientError(errMsg, { code: ACP_ERROR_CODES.INTERNAL_ERROR }));
      this._cancelPendingPermissionsForSession(null);
      this._releaseAllTerminals();
      this.emit("close", { code, signal, stderr: tail });
    });

    return this;
  }

  _recordLog(rawLine) {
    const clean = sanitizeSensitiveText(String(rawLine || "")).trim();
    if (!clean) return;
    this._stderrLines.push(clean);
    if (this._stderrLines.length > DEFAULT_MAX_STDERR_LINES) {
      this._stderrLines.shift();
    }
    if (this.onLog) {
      try {
        this.onLog(clean);
      } catch {}
    }
    this.emit("log", clean);
  }

  _handleStderrChunk(chunk) {
    const lines = String(chunk || "").split(/\r?\n/);
    for (const line of lines) {
      if (line.trim()) this._recordLog(line);
    }
  }

  _handleStdoutChunk(chunk) {
    this._stdoutBuf += String(chunk || "");
    const lines = this._stdoutBuf.split(/\r?\n/);
    this._stdoutBuf = lines.pop() ?? "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this._recordLog(`[non-json stdout] ${line.slice(0, 240)}`);
        continue;
      }
      this._dispatchIncomingMessage(msg);
    }
  }

  _writeMessage(payload) {
    if (this.closed || !this.child?.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new AcpClientError("ACP transport stdin is closed.", { code: ACP_ERROR_CODES.INTERNAL_ERROR });
    }
    const line = `${JSON.stringify(payload)}\n`;
    this.child.stdin.write(line, "utf8");
  }

  _sendRequest(method, params = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (!this.started) {
      return Promise.reject(new AcpClientError("AcpClient has not been started.", { code: ACP_ERROR_CODES.INVALID_REQUEST }));
    }
    if (this.closed) {
      return Promise.reject(new AcpClientError("AcpClient is already closed.", { code: ACP_ERROR_CODES.INTERNAL_ERROR }));
    }
    const id = this._nextId;
    this._nextId += 1;

    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this._pendingRequests.delete(id);
          try {
            this._sendNotification("$/cancel_request", { requestId: id });
          } catch {}
          reject(
            new AcpClientError(`ACP request '${method}' timed out after ${timeoutMs}ms.`, {
              code: ACP_ERROR_CODES.REQUEST_CANCELLED,
            })
          );
        }, timeoutMs);
        timer.unref?.();
      }
      this._pendingRequests.set(id, { method, resolve, reject, timer });
      try {
        this._writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this._pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  _sendNotification(method, params = {}) {
    if (this.closed || !this.started) return;
    this._writeMessage({ jsonrpc: "2.0", method, params });
  }

  _sendResponse(id, result) {
    if (this.closed || !this.started) return;
    this._writeMessage({ jsonrpc: "2.0", id, result });
  }

  _sendErrorResponse(id, code, message, data = undefined) {
    if (this.closed || !this.started) return;
    this._writeMessage({
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message: String(message || "Internal error"),
        ...(data !== undefined ? { data } : {}),
      },
    });
  }

  _failAllPending(error) {
    for (const [id, entry] of this._pendingRequests.entries()) {
      this._pendingRequests.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  _dispatchIncomingMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string" && msg.method.length > 0;

    if (hasId && !hasMethod) {
      const pending = this._pendingRequests.get(msg.id);
      if (!pending) return;
      this._pendingRequests.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const err = msg.error;
        const acpErr = new AcpClientError(err.message || `ACP error (${err.code})`, {
          code: typeof err.code === "number" ? err.code : ACP_ERROR_CODES.INTERNAL_ERROR,
          data: err.data,
          issue: err.code === ACP_ERROR_CODES.AUTH_REQUIRED ? "not_logged_in" : null,
        });
        pending.reject(acpErr);
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (hasId && hasMethod) {
      void this._handleAgentRequest(msg.id, msg.method, msg.params || {});
      return;
    }

    if (!hasId && hasMethod) {
      this._handleAgentNotification(msg.method, msg.params || {});
    }
  }

  _handleAgentNotification(method, params) {
    if (method === "session/update") {
      const sessionId = String(params?.sessionId || "").trim();
      const update = params?.update;
      if (!sessionId || !update || typeof update !== "object") return;
      const state = this._applySessionUpdate(sessionId, update);
      const event = { sessionId, update, sessionState: state };
      if (this.onUpdate) {
        try {
          this.onUpdate(event);
        } catch {}
      }
      this.emit("update", event);
      return;
    }
    this.emit("notification", { method, params });
  }

  _applySessionUpdate(sessionId, update) {
    let state = this._sessions.get(sessionId);
    if (!state) {
      state = createInitialSessionState(sessionId, this.cwd);
      this._sessions.set(sessionId, state);
    }
    const kind = String(update.sessionUpdate || "");
    if (kind === "agent_message_chunk") {
      const txt = extractAcpContentText(update.content);
      if (txt) state.agentMessageParts.push(txt);
    } else if (kind === "agent_thought_chunk") {
      const txt = extractAcpContentText(update.content);
      if (txt) state.agentThoughtParts.push(txt);
    } else if (kind === "user_message_chunk") {
      const txt = extractAcpContentText(update.content);
      if (txt) state.userMessageParts.push(txt);
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = String(update.toolCallId || "").trim();
      if (toolCallId) {
        const prev = state.toolCalls.get(toolCallId);
        const next = prev
          ? { ...prev }
          : {
              toolCallId,
              title: "",
              name: "",
              kind: "other",
              status: "pending",
              content: [],
              locations: [],
              rawInput: undefined,
              rawOutput: undefined,
            };
        if (!prev) state.toolCallOrder.push(toolCallId);
        if (typeof update.title === "string") next.title = update.title;
        if (typeof update.name === "string" && update.name) next.name = update.name;
        if (typeof update.kind === "string" && update.kind) next.kind = update.kind;
        if (typeof update.status === "string" && update.status) next.status = update.status;
        if (Array.isArray(update.content)) next.content = update.content;
        else if (update.content === null) next.content = [];
        if (Array.isArray(update.locations)) next.locations = update.locations;
        else if (update.locations === null) next.locations = [];
        if (update.rawInput !== undefined && update.rawInput !== null) next.rawInput = update.rawInput;
        if (update.rawOutput !== undefined && update.rawOutput !== null) next.rawOutput = update.rawOutput;
        state.toolCalls.set(toolCallId, next);
      }
    } else if (kind === "plan") {
      if (Array.isArray(update.entries)) {
        state.plan = update.entries;
      }
    } else if (kind === "plan_update" && update.plan) {
      const p = update.plan;
      if (p.planId) state.plansById.set(String(p.planId), p);
      if (p.type === "items" && Array.isArray(p.entries)) {
        state.plan = p.entries;
      }
    } else if (kind === "plan_removed" && update.planId) {
      state.plansById.delete(String(update.planId));
    } else if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
      state.availableCommands = update.availableCommands;
    } else if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
      state.modes = { ...(state.modes || {}), currentModeId: update.currentModeId };
    } else if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      state.configOptions = update.configOptions;
    } else if (kind === "session_info_update") {
      if (update.title === null) state.title = "";
      else if (typeof update.title === "string") state.title = update.title;
      if (update.updatedAt === null) state.updatedAt = "";
      else if (typeof update.updatedAt === "string") state.updatedAt = update.updatedAt;
    } else if (kind === "usage_update") {
      state.usage = {
        used: update.used,
        size: update.size,
        ...(update.cost ? { cost: update.cost } : {}),
      };
    }
    return state;
  }

  async _handleAgentRequest(id, method, params) {
    try {
      if (method === "session/request_permission") {
        const result = await this._handlePermissionRequest(id, params);
        this._sendResponse(id, result);
        return;
      }
      if (method === "fs/read_text_file") {
        const result = await this._handleReadTextFile(params);
        this._sendResponse(id, result);
        return;
      }
      if (method === "fs/write_text_file") {
        const result = await this._handleWriteTextFile(params);
        this._sendResponse(id, result);
        return;
      }
      if (method === "terminal/create") {
        const result = await this._handleTerminalCreate(params);
        this._sendResponse(id, result);
        return;
      }
      if (method === "terminal/output") {
        const result = this._handleTerminalOutput(params);
        this._sendResponse(id, result);
        return;
      }
      if (method === "terminal/wait_for_exit") {
        const result = await this._handleTerminalWaitForExit(params);
        this._sendResponse(id, result);
        return;
      }
      if (method === "terminal/kill") {
        const result = await this._handleTerminalKill(params);
        this._sendResponse(id, result);
        return;
      }
      if (method === "terminal/release") {
        const result = await this._handleTerminalRelease(params);
        this._sendResponse(id, result);
        return;
      }
      this._sendErrorResponse(id, ACP_ERROR_CODES.METHOD_NOT_FOUND, `Unsupported client method: ${method}`);
    } catch (err) {
      const code = err instanceof AcpClientError ? err.code : ACP_ERROR_CODES.INTERNAL_ERROR;
      this._sendErrorResponse(id, code, err?.message || "Client request failed", err?.data);
    }
  }

  async _handlePermissionRequest(rpcId, params) {
    const sessionId = String(params?.sessionId || "").trim();
    const toolCall = params?.toolCall && typeof params.toolCall === "object" ? params.toolCall : {};
    const options = Array.isArray(params?.options) ? params.options : [];
    const sessionCwd = this._sessions.get(sessionId)?.cwd || this.cwd;

    const policy = evaluateAcpPermissionPolicy({
      toolCall,
      options,
      sessionCwd,
      config: this.config,
      policyMode: this.policyMode,
    });

    if (policy.decision === "allow" && policy.option) {
      return { outcome: { outcome: "selected", optionId: policy.option.optionId } };
    }
    if (policy.decision === "deny") {
      if (policy.option) {
        return { outcome: { outcome: "selected", optionId: policy.option.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    }

    if (!this.onPermissionRequest) {
      const rejectOpt = pickPermissionOption(options, "deny");
      return rejectOpt
        ? { outcome: { outcome: "selected", optionId: rejectOpt.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    const requestKey = String(rpcId);
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        this._pendingPermissions.delete(requestKey);
        resolve({ outcome });
      };
      this._pendingPermissions.set(requestKey, {
        requestId: requestKey,
        sessionId,
        toolCall,
        options,
        finish,
      });

      this.emit("permission_request", {
        requestId: requestKey,
        sessionId,
        toolCall,
        options,
        reason: policy.reason,
      });

      Promise.resolve(
        this.onPermissionRequest({
          requestId: requestKey,
          sessionId,
          toolCall,
          options,
          reason: policy.reason,
          resolve: (decision = {}) => {
            if (decision.cancelled) {
              finish({ outcome: "cancelled" });
              return;
            }
            const chosenId = String(decision.optionId || "").trim();
            if (chosenId) {
              finish({ outcome: "selected", optionId: chosenId });
              return;
            }
            const fallback = pickPermissionOption(options, decision.allow ? "allow" : "deny");
            finish(fallback ? { outcome: "selected", optionId: fallback.optionId } : { outcome: "cancelled" });
          },
        })
      )
        .then((res) => {
          if (settled || !res) return;
          if (res.outcome && typeof res.outcome === "object") {
            finish(res.outcome);
          } else if (res.cancelled) {
            finish({ outcome: "cancelled" });
          } else if (typeof res.optionId === "string" && res.optionId) {
            finish({ outcome: "selected", optionId: res.optionId });
          }
        })
        .catch(() => {
          finish({ outcome: "cancelled" });
        });
    });
  }

  /**
   * Resolve a suspended `session/request_permission` request externally.
   */
  resolvePermissionRequest(requestId, { optionId = "", cancelled = false } = {}) {
    const key = String(requestId ?? "").trim();
    const entry = this._pendingPermissions.get(key);
    if (!entry) return false;
    if (cancelled || !optionId) {
      entry.finish({ outcome: "cancelled" });
      return true;
    }
    entry.finish({ outcome: "selected", optionId: String(optionId) });
    return true;
  }

  _cancelPendingPermissionsForSession(sessionId = null) {
    for (const [key, entry] of this._pendingPermissions.entries()) {
      if (!sessionId || entry.sessionId === sessionId) {
        this._pendingPermissions.delete(key);
        entry.finish({ outcome: "cancelled" });
      }
    }
  }

  async _resolveSessionFsPath(sessionId, targetPath, { mustExist = true, accessMode = "read" } = {}) {
    const raw = String(targetPath || "").trim();
    if (!raw) {
      throw new AcpClientError("File path is required.", { code: ACP_ERROR_CODES.INVALID_PARAMS });
    }
    const sessionCwd = this._sessions.get(sessionId)?.cwd || this.cwd;
    const absCandidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(sessionCwd, raw);
    if (this.config?.resolveAllowedPath) {
      try {
        return await this.config.resolveAllowedPath(absCandidate, { mustExist, accessMode });
      } catch (err) {
        const code = err?.code === "ENOENT" ? ACP_ERROR_CODES.RESOURCE_NOT_FOUND : ACP_ERROR_CODES.INVALID_PARAMS;
        throw new AcpClientError(err?.message || "Path access denied.", { code });
      }
    }
    if (isPrivateRuntimePath(absCandidate)) {
      throw new AcpClientError("Private runtime path is blocked.", { code: ACP_ERROR_CODES.INVALID_PARAMS });
    }
    const roots = [sessionCwd];
    if (!isInsideAnyRoot(absCandidate, roots, sessionCwd)) {
      throw new AcpClientError(`Path '${absCandidate}' is outside session root.`, { code: ACP_ERROR_CODES.INVALID_PARAMS });
    }
    if (mustExist && !existsSync(absCandidate)) {
      throw new AcpClientError(`File not found: ${absCandidate}`, { code: ACP_ERROR_CODES.RESOURCE_NOT_FOUND });
    }
    return absCandidate;
  }

  async _handleReadTextFile(params) {
    const sessionId = String(params?.sessionId || "").trim();
    const resolved = await this._resolveSessionFsPath(sessionId, params?.path, { mustExist: true, accessMode: "read" });
    let text;
    try {
      text = readFileSync(resolved, "utf8");
    } catch (err) {
      throw new AcpClientError(err?.message || "Failed to read file.", {
        code: err?.code === "ENOENT" ? ACP_ERROR_CODES.RESOURCE_NOT_FOUND : ACP_ERROR_CODES.INTERNAL_ERROR,
      });
    }
    const startLine = params?.line !== undefined && params?.line !== null ? Math.max(1, Number(params.line) || 1) : null;
    const limit = params?.limit !== undefined && params?.limit !== null ? Math.max(0, Number(params.limit) || 0) : null;
    if (startLine !== null || limit !== null) {
      const lines = text.split(/\r?\n/);
      const fromIdx = startLine ? startLine - 1 : 0;
      const sliced = limit !== null ? lines.slice(fromIdx, fromIdx + limit) : lines.slice(fromIdx);
      text = sliced.join("\n");
    }
    return { content: text };
  }

  async _handleWriteTextFile(params) {
    if (this.config && !this.config.state?.allowWrites) {
      throw new AcpClientError("File writes are disabled (ALLOW_WRITES=0).", {
        code: ACP_ERROR_CODES.INVALID_PARAMS,
      });
    }
    const sessionId = String(params?.sessionId || "").trim();
    if (typeof params?.content !== "string") {
      throw new AcpClientError("content string is required.", { code: ACP_ERROR_CODES.INVALID_PARAMS });
    }
    const resolved = await this._resolveSessionFsPath(sessionId, params?.path, { mustExist: false, accessMode: "write" });
    mkdirSync(path.dirname(resolved), { recursive: true });
    writeFileSync(resolved, params.content, "utf8");
    return {};
  }

  async _handleTerminalCreate(params) {
    if (this.config && !this.config.state?.allowShell) {
      throw new AcpClientError("Shell execution is disabled (ALLOW_SHELL=0).", {
        code: ACP_ERROR_CODES.INVALID_PARAMS,
      });
    }
    const sessionId = String(params?.sessionId || "").trim();
    const command = String(params?.command || "").trim();
    if (!command) {
      throw new AcpClientError("terminal/create requires command.", { code: ACP_ERROR_CODES.INVALID_PARAMS });
    }
    if (this.config && !this.config.state?.allowUnsafeShell) {
      const safeSet = this.config.state?.safeExecutables;
      if (!isSafeExecutableAllowed(command, safeSet)) {
        throw new AcpClientError(`Executable '${command}' is not in SAFE_EXECUTABLES.`, {
          code: ACP_ERROR_CODES.INVALID_PARAMS,
        });
      }
    }
    const rawCwd = params?.cwd ? String(params.cwd) : this._sessions.get(sessionId)?.cwd || this.cwd;
    const workDir = await this._resolveSessionFsPath(sessionId, rawCwd, { mustExist: true, accessMode: "read" });
    const termArgs = Array.isArray(params?.args) ? params.args.map(String) : [];
    const mergedEnv = { ...this.env };
    if (Array.isArray(params?.env)) {
      for (const item of params.env) {
        if (item && typeof item.name === "string") {
          mergedEnv[item.name] = String(item.value ?? "");
        }
      }
    }
    const outputByteLimit = Math.max(
      1024,
      Math.min(Number(params?.outputByteLimit) || DEFAULT_TERMINAL_BYTE_LIMIT, 4 * 1024 * 1024)
    );
    const terminalId = `term_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const child = spawn(command, termArgs, {
      cwd: workDir,
      env: mergedEnv,
      shell: false,
      detached: os.platform() !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const termState = {
      terminalId,
      sessionId,
      child,
      pid: child.pid || null,
      outputBuf: Buffer.alloc(0),
      outputByteLimit,
      truncated: false,
      exitStatus: null,
      waiters: [],
    };
    const appendChunk = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const combined = Buffer.concat([termState.outputBuf, buf]);
      if (combined.length > termState.outputByteLimit) {
        termState.truncated = true;
        termState.outputBuf = combined.subarray(combined.length - termState.outputByteLimit);
      } else {
        termState.outputBuf = combined;
      }
    };
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    child.once("error", (err) => {
      appendChunk(`\n${err.message}\n`);
      if (!termState.exitStatus) {
        termState.exitStatus = { exitCode: 1, signal: null };
        for (const w of termState.waiters.splice(0)) w(termState.exitStatus);
      }
    });
    child.once("close", (code, signal) => {
      termState.exitStatus = {
        exitCode: typeof code === "number" ? code : null,
        signal: signal || null,
      };
      for (const w of termState.waiters.splice(0)) w(termState.exitStatus);
    });

    this._terminals.set(terminalId, termState);
    return { terminalId };
  }

  _requireTerminal(terminalId) {
    const id = String(terminalId || "").trim();
    const term = this._terminals.get(id);
    if (!term) {
      throw new AcpClientError(`Unknown terminalId: ${id}`, { code: ACP_ERROR_CODES.RESOURCE_NOT_FOUND });
    }
    return term;
  }

  _handleTerminalOutput(params) {
    const term = this._requireTerminal(params?.terminalId);
    const { text, truncated } = truncateUtf8FromStart(term.outputBuf, term.outputByteLimit);
    return {
      output: sanitizeSensitiveText(text),
      truncated: Boolean(term.truncated || truncated),
      ...(term.exitStatus ? { exitStatus: term.exitStatus } : {}),
    };
  }

  /**
   * Read formatted output for a terminal embedded in a tool call update.
   */
  getTerminalText(terminalId) {
    const term = this._terminals.get(String(terminalId || "").trim());
    if (!term) return "";
    const { text } = truncateUtf8FromStart(term.outputBuf, term.outputByteLimit);
    return sanitizeSensitiveText(text);
  }

  async _handleTerminalWaitForExit(params) {
    const term = this._requireTerminal(params?.terminalId);
    if (term.exitStatus) return term.exitStatus;
    return await new Promise((resolve) => {
      term.waiters.push(resolve);
    });
  }

  async _handleTerminalKill(params) {
    const term = this._requireTerminal(params?.terminalId);
    if (!term.exitStatus && term.pid) {
      await killProcessTree(term.pid);
    }
    return {};
  }

  async _handleTerminalRelease(params) {
    const id = String(params?.terminalId || "").trim();
    const term = this._terminals.get(id);
    if (!term) return {};
    this._terminals.delete(id);
    if (!term.exitStatus && term.pid) {
      await killProcessTree(term.pid);
    }
    return {};
  }

  _releaseAllTerminals() {
    for (const [id, term] of this._terminals.entries()) {
      this._terminals.delete(id);
      if (!term.exitStatus && term.pid) {
        void killProcessTree(term.pid).catch(() => {});
      }
    }
  }

  /**
   * Perform standard ACP `initialize` handshake.
   */
  async initialize({ protocolVersion = ACP_PROTOCOL_VERSION, clientCapabilities, clientInfo, timeoutMs } = {}) {
    if (!this.started) await this.start();
    const result = await this._sendRequest(
      "initialize",
      {
        protocolVersion,
        clientCapabilities: clientCapabilities || this.getClientCapabilities(),
        clientInfo: clientInfo || this.clientInfo,
      },
      { timeoutMs: timeoutMs ?? this.requestTimeoutMs }
    );
    const negotiated = Number(result?.protocolVersion);
    if (!ACP_SUPPORTED_VERSIONS.includes(negotiated)) {
      await this.close();
      throw new AcpClientError(
        `Unsupported ACP protocolVersion returned by agent: ${String(result?.protocolVersion)}.`,
        { code: ACP_ERROR_CODES.INVALID_REQUEST }
      );
    }
    this.protocolVersion = negotiated;
    this.agentCapabilities = normalizeAgentCapabilities(result?.agentCapabilities);
    this.agentInfo = result?.agentInfo || null;
    this.authMethods = Array.isArray(result?.authMethods) ? result.authMethods : [];
    this.initialized = true;
    return {
      protocolVersion: this.protocolVersion,
      agentCapabilities: this.agentCapabilities,
      agentInfo: this.agentInfo,
      authMethods: this.authMethods,
    };
  }

  /**
   * Call standard ACP `authenticate` with an advertised methodId.
   */
  async authenticate(methodId) {
    if (!this.initialized) {
      throw new AcpClientError("AcpClient must be initialized before authenticate().", {
        code: ACP_ERROR_CODES.INVALID_REQUEST,
      });
    }
    return await this._sendRequest("authenticate", { methodId: String(methodId || "") });
  }

  /**
   * Create a new ACP session via `session/new`.
   */
  async newSession({ cwd = this.cwd, mcpServers = [], additionalDirectories, systemPrompt, _meta } = {}) {
    if (!this.initialized) {
      throw new AcpClientError("AcpClient must be initialized before newSession().", {
        code: ACP_ERROR_CODES.INVALID_REQUEST,
      });
    }
    const resolvedCwd = path.resolve(String(cwd || this.cwd));
    const params = {
      cwd: resolvedCwd,
      mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
    };
    if (
      Array.isArray(additionalDirectories) &&
      additionalDirectories.length > 0 &&
      this.agentCapabilities.sessionCapabilities?.additionalDirectories
    ) {
      params.additionalDirectories = additionalDirectories.map((d) => path.resolve(String(d)));
    }
    if (systemPrompt && this.agentCapabilities.sessionCapabilities?.systemPrompt) {
      params.systemPrompt = systemPrompt;
    }
    if (_meta && typeof _meta === "object") params._meta = _meta;

    const result = await this._sendRequest("session/new", params);
    const sessionId = String(result?.sessionId || "").trim();
    if (!sessionId) {
      throw new AcpClientError("session/new response missing sessionId.", {
        code: ACP_ERROR_CODES.INTERNAL_ERROR,
      });
    }
    const state = this._sessions.get(sessionId) || createInitialSessionState(sessionId, resolvedCwd);
    state.cwd = resolvedCwd;
    if (result.modes) state.modes = result.modes;
    if (result.models) state.models = result.models;
    if (Array.isArray(result.configOptions)) state.configOptions = result.configOptions;
    this._sessions.set(sessionId, state);
    return {
      sessionId,
      modes: state.modes,
      models: state.models,
      configOptions: state.configOptions,
      _meta: result._meta,
    };
  }

  /**
   * Load an existing ACP session with history replay via `session/load`.
   */
  async loadSession({ sessionId, cwd = this.cwd, mcpServers = [], additionalDirectories, systemPrompt } = {}) {
    if (!this.initialized) {
      throw new AcpClientError("AcpClient must be initialized before loadSession().", {
        code: ACP_ERROR_CODES.INVALID_REQUEST,
      });
    }
    if (!this.agentCapabilities.loadSession) {
      throw new AcpClientError("Agent does not advertise loadSession capability.", {
        code: ACP_ERROR_CODES.METHOD_NOT_FOUND,
      });
    }
    const cleanId = String(sessionId || "").trim();
    const resolvedCwd = path.resolve(String(cwd || this.cwd));
    const params = {
      sessionId: cleanId,
      cwd: resolvedCwd,
      mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
    };
    if (
      Array.isArray(additionalDirectories) &&
      additionalDirectories.length > 0 &&
      this.agentCapabilities.sessionCapabilities?.additionalDirectories
    ) {
      params.additionalDirectories = additionalDirectories.map((d) => path.resolve(String(d)));
    }
    if (systemPrompt && this.agentCapabilities.sessionCapabilities?.systemPrompt) {
      params.systemPrompt = systemPrompt;
    }
    const state = createInitialSessionState(cleanId, resolvedCwd);
    this._sessions.set(cleanId, state);
    const result = await this._sendRequest("session/load", params);
    if (result?.modes) state.modes = result.modes;
    if (result?.models) state.models = result.models;
    if (Array.isArray(result?.configOptions)) state.configOptions = result.configOptions;
    return {
      sessionId: cleanId,
      ...result,
      sessionState: state,
    };
  }

  /**
   * Resume an existing ACP session without history replay via `session/resume`.
   */
  async resumeSession({ sessionId, cwd = this.cwd, mcpServers = [], additionalDirectories, systemPrompt } = {}) {
    if (!this.initialized) {
      throw new AcpClientError("AcpClient must be initialized before resumeSession().", {
        code: ACP_ERROR_CODES.INVALID_REQUEST,
      });
    }
    if (!this.agentCapabilities.sessionCapabilities?.resume) {
      throw new AcpClientError("Agent does not advertise sessionCapabilities.resume.", {
        code: ACP_ERROR_CODES.METHOD_NOT_FOUND,
      });
    }
    const cleanId = String(sessionId || "").trim();
    const resolvedCwd = path.resolve(String(cwd || this.cwd));
    const params = {
      sessionId: cleanId,
      cwd: resolvedCwd,
      mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
    };
    if (
      Array.isArray(additionalDirectories) &&
      additionalDirectories.length > 0 &&
      this.agentCapabilities.sessionCapabilities?.additionalDirectories
    ) {
      params.additionalDirectories = additionalDirectories.map((d) => path.resolve(String(d)));
    }
    if (systemPrompt && this.agentCapabilities.sessionCapabilities?.systemPrompt) {
      params.systemPrompt = systemPrompt;
    }
    const state = this._sessions.get(cleanId) || createInitialSessionState(cleanId, resolvedCwd);
    this._sessions.set(cleanId, state);
    const result = await this._sendRequest("session/resume", params);
    if (result?.modes) state.modes = result.modes;
    if (result?.models) state.models = result.models;
    if (Array.isArray(result?.configOptions)) state.configOptions = result.configOptions;
    return { sessionId: cleanId, ...result, sessionState: state };
  }

  /**
   * List known sessions via `session/list` when supported by the agent.
   */
  async listSessions({ cwd, cursor } = {}) {
    if (!this.initialized) {
      throw new AcpClientError("AcpClient must be initialized before listSessions().", {
        code: ACP_ERROR_CODES.INVALID_REQUEST,
      });
    }
    if (!this.agentCapabilities.sessionCapabilities?.list) {
      throw new AcpClientError("Agent does not advertise sessionCapabilities.list.", {
        code: ACP_ERROR_CODES.METHOD_NOT_FOUND,
      });
    }
    const params = {};
    if (cwd) params.cwd = path.resolve(String(cwd));
    if (cursor) params.cursor = String(cursor);
    return await this._sendRequest("session/list", params);
  }

  async setMode(sessionId, modeId) {
    return await this._sendRequest("session/set_mode", {
      sessionId: String(sessionId || ""),
      modeId: String(modeId || ""),
    });
  }

  async setConfigOption(sessionId, configId, value) {
    const params = {
      sessionId: String(sessionId || ""),
      configId: String(configId || ""),
      value,
    };
    if (typeof value === "boolean") {
      params.type = "boolean";
    }
    const res = await this._sendRequest("session/set_config_option", params);
    if (Array.isArray(res?.configOptions)) {
      const state = this._sessions.get(String(sessionId || ""));
      if (state) state.configOptions = res.configOptions;
    }
    return res;
  }

  async closeSession(sessionId) {
    const cleanId = String(sessionId || "").trim();
    this._cancelPendingPermissionsForSession(cleanId);
    for (const [termId, term] of this._terminals.entries()) {
      if (term.sessionId === cleanId) {
        await this._handleTerminalRelease({ terminalId: termId }).catch(() => {});
      }
    }
    if (!this.agentCapabilities.sessionCapabilities?.close || this.closed) {
      this._sessions.delete(cleanId);
      return {};
    }
    try {
      return await this._sendRequest("session/close", { sessionId: cleanId });
    } catch (err) {
      if (err?.code === ACP_ERROR_CODES.RESOURCE_NOT_FOUND) return {};
      throw err;
    } finally {
      this._sessions.delete(cleanId);
    }
  }

  /**
   * Send a user prompt turn via `session/prompt` and await the standard `PromptResponse`.
   */
  async prompt({ sessionId, prompt, _meta, timeoutMs } = {}) {
    if (!this.initialized) {
      throw new AcpClientError("AcpClient must be initialized before prompt().", {
        code: ACP_ERROR_CODES.INVALID_REQUEST,
      });
    }
    const cleanId = String(sessionId || "").trim();
    if (!cleanId) {
      throw new AcpClientError("sessionId is required for prompt().", {
        code: ACP_ERROR_CODES.INVALID_PARAMS,
      });
    }
    const blocks = Array.isArray(prompt)
      ? prompt
      : [{ type: "text", text: String(prompt ?? "") }];

    const state = this._sessions.get(cleanId) || createInitialSessionState(cleanId, this.cwd);
    state.agentMessageParts = [];
    state.agentThoughtParts = [];
    this._sessions.set(cleanId, state);

    const params = {
      sessionId: cleanId,
      prompt: blocks,
      ...(_meta && typeof _meta === "object" ? { _meta } : {}),
    };
    const result = await this._sendRequest("session/prompt", params, {
      timeoutMs: timeoutMs ?? this.promptTimeoutMs,
    });
    return {
      stopReason: String(result?.stopReason || "end_turn"),
      text: state.agentMessageParts.join(""),
      thoughts: state.agentThoughtParts.join(""),
      toolCalls: state.toolCallOrder.map((id) => state.toolCalls.get(id)).filter(Boolean),
      plan: state.plan,
      ...(result?._meta ? { _meta: result._meta } : {}),
    };
  }

  /**
   * Send a `session/cancel` notification and immediately cancel any pending permissions.
   */
  cancel(sessionId) {
    const cleanId = String(sessionId || "").trim();
    if (!cleanId) return;
    const state = this._sessions.get(cleanId);
    if (state) {
      for (const tc of state.toolCalls.values()) {
        if (tc.status === "pending" || tc.status === "in_progress") {
          tc.status = "cancelled";
        }
      }
    }
    this._cancelPendingPermissionsForSession(cleanId);
    if (!this.closed && this.started) {
      try {
        this._sendNotification("session/cancel", { sessionId: cleanId });
      } catch {}
    }
  }

  /**
   * Gracefully close stdin and wait for the subprocess to exit, force-killing on timeout.
   */
  async close({ graceMs = 600 } = {}) {
    if (this.closed) return;
    this.closed = true;
    this._cancelPendingPermissionsForSession(null);
    this._releaseAllTerminals();
    this._failAllPending(new AcpClientError("AcpClient closed.", { code: ACP_ERROR_CODES.REQUEST_CANCELLED }));

    const child = this.child;
    if (!child) return;

    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {}

    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    if (!alreadyExited) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(async () => {
          if (child.pid) {
            await killProcessTree(child.pid).catch(() => {});
          }
          finish();
        }, Math.max(50, Number(graceMs) || 600));
        timer.unref?.();
        child.once("close", finish);
      });
    }
  }
}

export function createAcpClient(options = {}) {
  return new AcpClient(options);
}
