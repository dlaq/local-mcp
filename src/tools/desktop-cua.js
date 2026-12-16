import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createMacQuarantineError, inspectMacAppQuarantine } from "../agents/providers/bin-resolve.js";
import { childEnvironment } from "../core/config.js";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";
import { actLinuxDesktop, inspectLinuxDesktop, useLinuxDesktop } from "./linux-desktop.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, "..", "..");

const DEFAULT_CUA_IDLE_TIMEOUT_MS = 180_000;
const MIN_CUA_IDLE_TIMEOUT_MS = 5_000;
const MAX_CUA_IDLE_TIMEOUT_MS = 1_800_000;
const MAX_RUN_STEPS_DELAY_MS = 5_000;
const MAX_PACED_STEPS = 30;
const WINDOW_PROFILE_CACHE_LIMIT = 64;

const QT_OR_CUSTOM_APP_RE =
  /^(weixin|wechat|qq|tim|telegram|feishu|lark|dingtalk|obsidian|clash[-_a-z0-9]*|qbittorrent|vlc|obs64|wireshark|virtualbox)(\.exe)?$/i;
const LARGE_WINDOW_APP_RE =
  /^(chrome|msedge|brave|firefox|code|antigravity|cursor|localmcp|weixin|wechat|feishu|lark|dingtalk|obsidian|electron)(\.exe)?$/i;
const QT_TREE_MARKER_RE =
  /qt_scrollarea|qt_splithandle|qwidget|qmainwindow|qscrollarea|qt[56]qwindow|mmuirendersubwindow/i;
const CHROMIUM_TREE_MARKER_RE = /chrome_widgetwin|chrome_renderwidgethost/i;
const SCREENSHOT_RECOVERY_TOOLS = new Set([
  "click",
  "double_click",
  "right_click",
  "scroll",
  "drag",
  "move_cursor",
  "run_steps",
]);

const windowProfileCache = new Map();

export function resolveCuaIdleTimeoutMs(explicitMs, env = process.env) {
  const raw = explicitMs !== undefined && explicitMs !== null ? explicitMs : env?.LOCAL_MCP_CUA_IDLE_MS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= MIN_CUA_IDLE_TIMEOUT_MS) {
    return Math.min(Math.floor(parsed), MAX_CUA_IDLE_TIMEOUT_MS);
  }
  return DEFAULT_CUA_IDLE_TIMEOUT_MS;
}

export function resolveInspectToolAlias(name) {
  const key = String(name || "").trim();
  if (!key || key === "describe" || key === "list_tools") return key;
  return INSPECT_ACTION_TO_TOOL[key] || key;
}

export function detectWindowProfile(snapshot = {}) {
  const appName = String(snapshot.app_name || snapshot.app || "").trim();
  const treeText = String(snapshot.tree_markdown || "");
  const elementList = Array.isArray(snapshot.elements) ? snapshot.elements : [];
  const elementBlob =
    elementList.length > 0
      ? elementList
          .slice(0, 60)
          .map((item) => `${item?.label || ""} ${item?.role || ""}`)
          .join(" ")
      : "";
  const combinedText = `${treeText}\n${elementBlob}`;
  const isQtTree = QT_TREE_MARKER_RE.test(combinedText);
  const isChromiumTree = CHROMIUM_TREE_MARKER_RE.test(combinedText);
  const isQtApp = QT_OR_CUSTOM_APP_RE.test(appName);
  const qtOrCustomScroll = Boolean(isQtTree || isQtApp);
  const totalCount = Number(snapshot.total_element_count || snapshot.element_count || 0);
  const largeWindow = Boolean(
    snapshot.truncated ||
      snapshot.elements_complete === false ||
      totalCount >= 120 ||
      LARGE_WINDOW_APP_RE.test(appName)
  );
  let framework = "native";
  if (isQtTree || isQtApp) framework = "qt_or_custom";
  else if (isChromiumTree || LARGE_WINDOW_APP_RE.test(appName)) framework = "chromium_or_electron";
  return {
    appName,
    framework,
    qtOrCustomScroll,
    largeWindow,
    totalElementCount: totalCount,
  };
}

function windowCacheKey(pid, windowId) {
  if (!Number.isFinite(Number(pid)) || !Number.isFinite(Number(windowId))) return "";
  return `${Number(pid)}:${Number(windowId)}`;
}

function rememberWindowProfile(pid, windowId, profile) {
  const key = windowCacheKey(pid, windowId);
  if (!key || !profile) return;
  const prev = windowProfileCache.get(key) || {};
  const merged = {
    appName: profile.appName || prev.appName || "",
    framework:
      profile.framework && profile.framework !== "native"
        ? profile.framework
        : prev.framework || profile.framework || "native",
    qtOrCustomScroll: Boolean(prev.qtOrCustomScroll || profile.qtOrCustomScroll),
    largeWindow: Boolean(prev.largeWindow || profile.largeWindow),
    totalElementCount: Math.max(Number(prev.totalElementCount || 0), Number(profile.totalElementCount || 0)),
  };
  if (windowProfileCache.has(key)) windowProfileCache.delete(key);
  windowProfileCache.set(key, merged);
  while (windowProfileCache.size > WINDOW_PROFILE_CACHE_LIMIT) {
    const oldest = windowProfileCache.keys().next().value;
    windowProfileCache.delete(oldest);
  }
}

function getRememberedWindowProfile(pid, windowId) {
  const key = windowCacheKey(pid, windowId);
  return key ? windowProfileCache.get(key) || null : null;
}

function parseRawResultPayload(rawResult) {
  if (!rawResult || typeof rawResult !== "object") return null;
  if (rawResult.structuredContent && typeof rawResult.structuredContent === "object") {
    return rawResult.structuredContent;
  }
  const text = rawResult.content?.find((item) => item?.type === "text" && typeof item.text === "string")?.text;
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isScreenshotContextMissing(rawResult) {
  const payload = parseRawResultPayload(rawResult);
  if (!payload) return false;
  if (payload.code === "screenshot_context_missing") return true;
  if (Array.isArray(payload.steps)) {
    return payload.steps.some((step) => step && step.ok === false && step.code === "screenshot_context_missing");
  }
  return false;
}

function attachCompatHint(forwarded, compat) {
  if (!compat || !forwarded || typeof forwarded !== "object") return forwarded;
  if (forwarded.structuredContent && typeof forwarded.structuredContent === "object") {
    forwarded.structuredContent = {
      ...forwarded.structuredContent,
      _localmcpCompat: compat,
    };
  } else {
    const parsed = parseRawResultPayload(forwarded);
    if (parsed) {
      const merged = { ...parsed, _localmcpCompat: compat };
      forwarded.structuredContent = merged;
      forwarded.content = [{ type: "text", text: JSON.stringify(merged, null, 2) }];
    }
  }
  return forwarded;
}

function clampDelayMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_RUN_STEPS_DELAY_MS);
}

const INSPECT_ACTION_TO_TOOL = {
  list_apps: "list_apps",
  list_windows: "list_windows",
  window_state: "get_window_state",
  desktop_state: "get_desktop_state",
  check_permissions: "check_permissions",
  list_tools: "list_tools",
  describe: "describe",
};

const ALLOWED_ACT_TOOLS = new Set([
  "click",
  "double_click",
  "right_click",
  "type_text",
  "press_key",
  "hotkey",
  "scroll",
  "drag",
  "set_value",
  "invoke_menu",
  "launch_app",
  "bring_to_front",
  "set_window_frame",
  "run_steps",
  "verify_state",
  "zoom",
  "move_cursor",
  "kill_app",
  "clipboard_read",
  "clipboard_write",
  "browser_prepare",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_pointer",
  "browser_dialog",
  "get_browser_state",
  "start_session",
  "end_session",
]);

export function resolveCuaDriverBinary({ binDir = process.env.LOCAL_MCP_BIN_DIR || "" } = {}) {
  const exeName = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
  const explicit = String(process.env.LOCAL_MCP_CUA_DRIVER_BIN || "").trim();
  const appDir = String(process.env.APPDIR || "").trim();
  const candidates = [
    explicit,
    binDir ? path.join(binDir, exeName) : "",
    process.resourcesPath ? path.join(process.resourcesPath, "bin", exeName) : "",
    appDir ? path.join(appDir, "resources", "bin", exeName) : "",
    appDir ? path.join(appDir, "usr", "lib", "local-mcp", "resources", "bin", exeName) : "",
    path.join(PROJECT_ROOT, "bin", exeName),
    path.join(PROJECT_ROOT, "bin", "cua-cache", "extracted", exeName),
    path.join(os.homedir(), ".local", "bin", exeName),
    process.platform === "win32" && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs", "cua-driver", exeName)
      : "",
    process.platform === "win32" && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs", "LocalMCP", "resources", "bin", exeName)
      : "",
    process.platform === "darwin" ? "/Applications/CuaDriver.app/Contents/MacOS/cua-driver" : "",
    process.platform === "darwin" ? "/Applications/LocalMCP.app/Contents/Resources/bin/cua-driver" : "",
    process.platform === "linux" ? "/opt/LocalMCP/resources/bin/cua-driver" : "",
    process.platform === "linux" ? "/usr/lib/local-mcp/resources/bin/cua-driver" : "",
    process.platform === "linux" ? "/usr/local/bin/cua-driver" : "",
    process.platform === "linux" ? "/usr/bin/cua-driver" : "",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "";
}

export class CuaDriverClient {
  constructor({ resolveBinary, checkQuarantine, spawnFn, idleTimeoutMs } = {}) {
    this.child = null;
    this.rl = null;
    this.readyPromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.binaryPath = "";
    this.idleTimer = null;
    this._idleTimeoutMs = resolveCuaIdleTimeoutMs(idleTimeoutMs);
    this._resolveBinary = typeof resolveBinary === "function" ? resolveBinary : resolveCuaDriverBinary;
    this._checkQuarantine = typeof checkQuarantine === "function" ? checkQuarantine : inspectMacAppQuarantine;
    this._spawnFn = typeof spawnFn === "function" ? spawnFn : spawn;

    const cleanup = () => this.dispose();
    process.once("exit", cleanup);
  }

  _resetIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.dispose();
    }, this._idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  dispose(reason = "") {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    if (this.rl) {
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
    const errSuffix = reason ? `: ${reason}` : "";
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Cua Driver process closed${errSuffix}`));
    }
    this.pending.clear();
    if (child && !child.killed) {
      try { child.kill(); } catch {}
    }
  }

  async ensureStarted() {
    if (this.readyPromise && this.child && !this.child.killed) {
      return await this.readyPromise;
    }
    const bin = this._resolveBinary();
    if (!bin) {
      throw new Error(
        "Cua Driver binary not found. Reinstall the latest LocalMCP desktop package or install cua-driver to PATH."
      );
    }
    const quarantine = this._checkQuarantine(bin);
    if (quarantine?.quarantined) {
      throw createMacQuarantineError({
        engine: "cua-driver",
        bin,
        appBundlePath: quarantine.appBundlePath,
      });
    }
    this.binaryPath = bin;
    const env = {
      ...childEnvironment(),
      CUA_TELEMETRY_ENABLED: "0",
      CUA_DRIVER_EMBEDDED: "1",
    };

    const child = this._spawnFn(bin, ["mcp", "--direct"], {
      cwd: path.dirname(bin),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    child.unref?.();
    child.stdin?.unref?.();
    child.stdout?.unref?.();
    child.stderr?.unref?.();
    this.child = child;
    this._resetIdleTimer();

    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on("error", () => {});
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id === undefined || msg.id === null) return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      this._resetIdleTimer();
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
    });

    let stderrTail = "";
    child.stderr.on("data", (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
      stderrTail = (stderrTail + text).slice(-2048);
    });
    child.once("error", (err) => this.dispose(err?.message || stderrTail.trim()));
    child.once("exit", (code, signal) => {
      const exitInfo = signal ? `signal ${signal}` : `code ${code}`;
      const detail = stderrTail.trim() ? `${exitInfo}; stderr: ${stderrTail.trim()}` : exitInfo;
      this.dispose(detail);
    });

    this.readyPromise = (async () => {
      await this.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "local-mcp", version: "1.0.0" },
      }, 15000);
      this.notify("notifications/initialized");
      return true;
    })();

    try {
      await this.readyPromise;
    } catch (err) {
      this.dispose();
      throw err;
    }
    return true;
  }

  notify(method, params) {
    if (!this.child || !this.child.stdin?.writable) return;
    const payload = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  request(method, params, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      if (!this.child || !this.child.stdin?.writable) {
        reject(new Error("Cua Driver stdin is not writable"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Cua Driver call timed out after ${timeoutMs}ms (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async listTools() {
    await this.ensureStarted();
    const res = await this.request("tools/list", {}, 15000);
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args = {}, timeoutMs = 45000) {
    await this.ensureStarted();
    return await this.request("tools/call", { name, arguments: args || {} }, timeoutMs);
  }
}

let sharedClient = null;
export function getCuaClient() {
  if (!sharedClient) sharedClient = new CuaDriverClient();
  return sharedClient;
}

export function isCuaDriverAvailable() {
  return Boolean(resolveCuaDriverBinary());
}

export async function callCuaDriver(toolName, args = {}, timeoutMs = 15000) {
  return await getCuaClient().callTool(toolName, args, timeoutMs);
}

export function disposeCuaClient() {
  windowProfileCache.clear();
  if (sharedClient) {
    sharedClient.dispose();
    sharedClient = null;
  }
}
function forwardMcpResult(rawResult, fallbackStructured = {}) {
  if (!rawResult || typeof rawResult !== "object") {
    return okResult(JSON.stringify(fallbackStructured), fallbackStructured);
  }
  const content = Array.isArray(rawResult.content) && rawResult.content.length > 0
    ? rawResult.content
    : [{ type: "text", text: JSON.stringify(rawResult, null, 2) }];
  const out = { content };
  if (rawResult.structuredContent && typeof rawResult.structuredContent === "object") {
    out.structuredContent = rawResult.structuredContent;
  }
  if (rawResult.isError) {
    out.isError = true;
  }
  return out;
}

async function callToolWithScreenshotRecovery(client, toolName, toolArgs) {
  const first = await client.callTool(toolName, toolArgs);
  if (
    !SCREENSHOT_RECOVERY_TOOLS.has(toolName) ||
    !isScreenshotContextMissing(first) ||
    !Number.isFinite(Number(toolArgs?.pid)) ||
    !Number.isFinite(Number(toolArgs?.window_id))
  ) {
    return first;
  }
  const captureArgs = {
    pid: Number(toolArgs.pid),
    window_id: Number(toolArgs.window_id),
    include_accessibility_tree: false,
    display_only: true,
  };
  if (typeof toolArgs.session === "string" && toolArgs.session.trim()) {
    captureArgs.session = toolArgs.session.trim();
  }
  await client.callTool("get_window_state", captureArgs);
  return await client.callTool(toolName, toolArgs);
}

async function runPacedSteps(client, toolArgs, { sleepFn }) {
  const steps = Array.isArray(toolArgs.steps) ? toolArgs.steps : [];
  if (steps.length === 0) {
    throw new Error("run_steps requires a non-empty steps array.");
  }
  if (steps.length > MAX_PACED_STEPS) {
    throw new Error(`run_steps with delay_ms supports at most ${MAX_PACED_STEPS} steps per call.`);
  }
  const defaultDelayMs = clampDelayMs(toolArgs.delay_ms);
  const baseTarget = {};
  if (toolArgs.pid !== undefined) baseTarget.pid = toolArgs.pid;
  if (toolArgs.window_id !== undefined) baseTarget.window_id = toolArgs.window_id;
  if (typeof toolArgs.session === "string" && toolArgs.session.trim()) {
    baseTarget.session = toolArgs.session.trim();
  }
  const results = [];
  let failedStep = null;

  for (let i = 0; i < steps.length; i++) {
    const rawStep = steps[i];
    if (!rawStep || typeof rawStep !== "object") {
      failedStep = i;
      results.push({ index: i, ok: false, error: "Invalid step object" });
      break;
    }
    const stepDelayMs = rawStep.wait_ms !== undefined ? clampDelayMs(rawStep.wait_ms) : defaultDelayMs;
    const stepKey = Object.keys(rawStep).find((k) => k !== "wait_ms");
    if (!stepKey || !ALLOWED_ACT_TOOLS.has(stepKey)) {
      failedStep = i;
      results.push({ index: i, ok: false, tool: stepKey || "", error: `Unsupported step tool: ${stepKey || "(empty)"}` });
      break;
    }
    const stepPayload = rawStep[stepKey] && typeof rawStep[stepKey] === "object" ? rawStep[stepKey] : {};
    const mergedArgs = { ...baseTarget, ...stepPayload };
    const stepRaw = await callToolWithScreenshotRecovery(client, stepKey, mergedArgs);
    const stepParsed = parseRawResultPayload(stepRaw);
    const stepOk = !stepRaw?.isError && stepParsed?.ok !== false && !stepParsed?.code;
    results.push({
      index: i,
      tool: stepKey,
      ok: stepOk,
      summary: stepParsed?.summary || stepParsed?.message || "",
      ...(stepOk ? {} : { result: stepParsed || stepRaw }),
    });
    if (!stepOk) {
      failedStep = i;
      break;
    }
    if (stepDelayMs > 0 && i < steps.length - 1) {
      await sleepFn(stepDelayMs);
    }
  }

  let observation = null;
  if (toolArgs.observe && typeof toolArgs.observe === "object" && baseTarget.pid !== undefined && baseTarget.window_id !== undefined) {
    const obsArgs = {
      ...baseTarget,
      since: "latest",
      ...toolArgs.observe,
    };
    const obsRaw = await client.callTool("get_window_state", obsArgs);
    observation = {
      ok: !obsRaw?.isError,
      tool: "get_window_state",
      state: parseRawResultPayload(obsRaw) || obsRaw,
    };
  }

  const payload = {
    ok: failedStep === null,
    executed: results.length,
    total: steps.length,
    failed_step: failedStep,
    paced: true,
    steps: results,
    ...(observation ? { observation } : {}),
  };
  return okResult(JSON.stringify(payload, null, 2), payload);
}

export function createDesktopCuaTools({ config, auth, getClient = getCuaClient, sleepFn } = {}) {
  const wait = typeof sleepFn === "function" ? sleepFn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  return [
    {
      name: "desktop_inspect",
      title: "Inspect desktop state",
      description: useLinuxDesktop({ config })
        ? "Inspect Linux desktop windows and session state without stealing focus."
        : "Inspect apps, windows, and accessibility UI trees in background without stealing focus.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: {
            type: "string",
            enum: [
              "list_apps",
              "list_windows",
              "window_state",
              "desktop_state",
              "check_permissions",
              "list_tools",
              "describe",
            ],
          },
          arguments: { type: "object" },
          control_pin: { type: "string" },
        },
        required: ["action"],
      },
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
      _meta: toolMeta("Inspecting desktop accessibility state", "Inspected desktop state", CONTROL_SECURITY_SCHEMES),
      handler: async (args, { authContext }) => {
        const capName = config.state.allowGui ? "ALLOW_GUI" : "ALLOW_SCREENSHOT";
        const capEnabled = Boolean(config.state.allowGui || config.state.allowScreenshot);
        auth.requireCapability(capName, capEnabled, args.control_pin, authContext);
        const action = String(args.action || "");
        const toolArgs = args.arguments && typeof args.arguments === "object" ? args.arguments : {};
        if (useLinuxDesktop({ config })) {
          return inspectLinuxDesktop(action, toolArgs, { config });
        }
        const client = getClient();

        if (action === "list_tools") {
          const tools = await client.listTools();
          const payload = {
            count: tools.length,
            allowedActTools: Array.from(ALLOWED_ACT_TOOLS),
            tools: tools.map((t) => ({ name: t.name, description: String(t.description || "").slice(0, 160) })),
          };
          return okResult(JSON.stringify(payload), payload);
        }

        if (action === "describe") {
          const targetName = String(toolArgs.tool || toolArgs.name || "").trim();
          const resolvedName = resolveInspectToolAlias(targetName);
          const tools = await client.listTools();
          const match = tools.find((t) => t.name === targetName) || tools.find((t) => t.name === resolvedName);
          if (!match) {
            throw new Error(`Unknown Cua Driver tool: ${targetName}`);
          }
          const payload = {
            name: match.name,
            ...(match.name !== targetName ? { alias: targetName } : {}),
            description: match.description || "",
            inputSchema: match.inputSchema || {},
            allowedInDesktopAct: ALLOWED_ACT_TOOLS.has(match.name),
          };
          return okResult(JSON.stringify(payload), payload);
        }

        const cuaTool = INSPECT_ACTION_TO_TOOL[action];
        if (!cuaTool) {
          throw new Error(`Unsupported desktop_inspect action: ${action}`);
        }
        const raw = await client.callTool(cuaTool, toolArgs);
        const forwarded = forwardMcpResult(raw, { action, ok: true });
        const parsed = parseRawResultPayload(raw);
        if (action === "list_windows" && Array.isArray(parsed?.windows)) {
          for (const win of parsed.windows) {
            rememberWindowProfile(win?.pid, win?.window_id, detectWindowProfile(win));
          }
        } else if (action === "window_state" && parsed) {
          const profile = detectWindowProfile(parsed);
          rememberWindowProfile(parsed.pid ?? toolArgs.pid, parsed.window_id ?? toolArgs.window_id, profile);
          if (profile.qtOrCustomScroll || profile.largeWindow) {
            const compat = {
              framework: profile.framework,
              qtOrCustomScroll: profile.qtOrCustomScroll,
              largeWindow: profile.largeWindow,
              ...(profile.qtOrCustomScroll
                ? {
                    scrollHint:
                      "Qt/custom-rendered window may ignore background WM_VSCROLL/PostMessage; pass focusFirst:true with delivery_mode:'foreground' (or PageUp/PageDown) when scrolling.",
                  }
                : {}),
              ...(profile.largeWindow
                ? {
                    inspectHint:
                      "Large UIA tree detected; prefer since:'latest', query, or max_depth for faster follow-up reads.",
                  }
                : {}),
            };
            attachCompatHint(forwarded, compat);
          }
        }
        return forwarded;
      },
    },
    {
      name: "desktop_act",
      title: "Act on desktop app",
      description: useLinuxDesktop({ config })
        ? "Focus a Linux desktop window or send foreground keyboard input after inspecting list_tools."
        : "Execute background UI action on desktop app without stealing focus (inspect target first).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          tool: { type: "string" },
          arguments: { type: "object" },
          control_pin: { type: "string" },
        },
        required: ["tool"],
      },
      annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true },
      _meta: toolMeta("Executing background desktop action", "Executed desktop action", CONTROL_SECURITY_SCHEMES),
      handler: async (args, { authContext }) => {
        auth.requireCapability("ALLOW_GUI", config.state.allowGui, args.control_pin, authContext);
        const toolName = String(args.tool || "").trim();
        if (useLinuxDesktop({ config })) {
          return actLinuxDesktop(toolName, args.arguments || {}, { config });
        }
        if (!ALLOWED_ACT_TOOLS.has(toolName)) {
          throw new Error(
            `Tool "${toolName}" is not allowed in desktop_act. Allowed: ${Array.from(ALLOWED_ACT_TOOLS).join(", ")}`
          );
        }
        const client = getClient();
        const rawArgs = args.arguments && typeof args.arguments === "object" ? { ...args.arguments } : {};
        const focusFirst = rawArgs.focusFirst === true;
        delete rawArgs.focusFirst;
        if (focusFirst && Number.isFinite(Number(rawArgs.pid))) {
          const focusArgs = { pid: Number(rawArgs.pid) };
          if (Number.isFinite(Number(rawArgs.window_id))) {
            focusArgs.window_id = Number(rawArgs.window_id);
          }
          await client.callTool("bring_to_front", focusArgs);
        }

        const hasPacing =
          toolName === "run_steps" &&
          (clampDelayMs(rawArgs.delay_ms) > 0 ||
            (Array.isArray(rawArgs.steps) && rawArgs.steps.some((step) => clampDelayMs(step?.wait_ms) > 0)));
        if (hasPacing) {
          return await runPacedSteps(client, rawArgs, { sleepFn: wait });
        }

        const raw = await callToolWithScreenshotRecovery(client, toolName, rawArgs);
        const forwarded = forwardMcpResult(raw, { tool: toolName, ok: true });
        if ((toolName === "scroll" || toolName === "press_key") && !rawArgs.delivery_mode) {
          const profile = getRememberedWindowProfile(rawArgs.pid, rawArgs.window_id);
          const parsed = parseRawResultPayload(raw);
          if (profile?.qtOrCustomScroll && parsed?.effect === "unverifiable") {
            attachCompatHint(forwarded, {
              framework: profile.framework,
              qtOrCustomScroll: true,
              suggestion:
                "Background input on this Qt/custom window was unverifiable; retry with focusFirst:true and delivery_mode:'foreground'.",
            });
          }
        }
        return forwarded;
      },
    },
  ];
}
