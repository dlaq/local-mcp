import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { childEnvironment } from "../core/config.js";
import { okResult } from "../core/protocol.js";

const execFileAsync = promisify(execFile);

export const LINUX_SESSION_ENV_KEYS = Object.freeze([
  "XDG_RUNTIME_DIR",
  "WAYLAND_DISPLAY",
  "HYPRLAND_INSTANCE_SIGNATURE",
  "DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP",
]);

const LINUX_SESSION_ENV_KEY_SET = new Set(LINUX_SESSION_ENV_KEYS);

const LINUX_DESKTOP_TOOLS = Object.freeze([
  {
    name: "bring_to_front",
    description: "Focus an existing Linux desktop window by window_id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        window_id: { type: "string" },
        address: { type: "string" },
        windowAddress: { type: "string" },
      },
    },
  },
  {
    name: "type_text",
    description: "Type text into the explicitly identified currently focused window.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["text"],
      properties: {
        window_id: { type: "string" },
        address: { type: "string" },
        windowAddress: { type: "string" },
        text: { type: "string" },
      },
    },
  },
  {
    name: "press_key",
    description: "Press one XKB key in the explicitly identified currently focused window.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["key"],
      properties: {
        window_id: { type: "string" },
        address: { type: "string" },
        windowAddress: { type: "string" },
        key: { type: "string" },
      },
    },
  },
]);

const result = (value) => okResult(JSON.stringify(value), value);

export function parseLinuxDesktopMode(env = process.env) {
  const raw = String(env?.LOCALMCP_LINUX_DESKTOP ?? "").trim().toLowerCase();
  if (raw) {
    if (raw === "0" || raw === "false" || raw === "off" || raw === "none") return "";
    if (raw === "1" || raw === "true" || raw === "auto") return "auto";
    if (raw === "hyprland" || raw === "x11") return raw;
    return "";
  }
  const legacy = String(env?.LOCALMCP_HYPRLAND_TOOLS ?? "").trim().toLowerCase();
  if (legacy === "1" || legacy === "true") return "hyprland";
  return "";
}

function effectiveDesktopEnv(baseEnv = process.env, config = null) {
  if (!config?.state) return baseEnv;
  const merged = { ...baseEnv };
  if (merged.LOCALMCP_LINUX_DESKTOP === undefined && config.state.linuxDesktop) {
    merged.LOCALMCP_LINUX_DESKTOP = config.state.linuxDesktop;
  }
  if (merged.LOCALMCP_HYPRLAND_TOOLS === undefined && config.state.linuxHyprlandTools) {
    merged.LOCALMCP_HYPRLAND_TOOLS = config.state.linuxHyprlandTools;
  }
  return merged;
}

export function isLinuxDesktopEnabled(env = process.env, config = null) {
  return Boolean(parseLinuxDesktopMode(effectiveDesktopEnv(env, config)));
}

export function useLinuxDesktop({ config = null, env = process.env } = {}) {
  const platform = config?.state?.platform || process.platform;
  return platform === "linux" && isLinuxDesktopEnabled(env, config);
}

export async function resolveLinuxDisplayEnv(baseEnv = process.env, { execFn = execFileAsync } = {}) {
  const env = childEnvironment(baseEnv);
  const missingAny = LINUX_SESSION_ENV_KEYS.some((key) => !env[key]);
  if (missingAny) {
    try {
      const { stdout } = await execFn("systemctl", ["--user", "show-environment"], {
        env,
        windowsHide: true,
        timeout: 3000,
      });
      for (const rawLine of String(stdout || "").split(/\r?\n/)) {
        const line = rawLine.replace(/\r$/, "");
        const idx = line.indexOf("=");
        if (idx <= 0) continue;
        const key = line.slice(0, idx);
        const val = line.slice(idx + 1).replace(/\r$/, "");
        if (LINUX_SESSION_ENV_KEY_SET.has(key) && !env[key] && val !== "") {
          env[key] = val;
        }
      }
    } catch {
      /* The current process may already inherit desktop session variables or run without systemd. */
    }
  }
  return env;
}

export function resolveLinuxDesktopBackend(env = process.env) {
  const mode = parseLinuxDesktopMode(env);
  if (mode === "hyprland" || mode === "x11") return mode;
  if (!mode) return "none";

  const desktop = String(env?.XDG_CURRENT_DESKTOP || "").trim().toLowerCase();
  const sessionType = String(env?.XDG_SESSION_TYPE || "").trim().toLowerCase();
  if (String(env?.HYPRLAND_INSTANCE_SIGNATURE || "").trim() || desktop.includes("hyprland")) return "hyprland";
  if (sessionType === "wayland" || Boolean(String(env?.WAYLAND_DISPLAY || "").trim())) return "wayland";
  if (sessionType === "x11" || Boolean(String(env?.DISPLAY || "").trim())) return "x11";
  return "none";
}

async function runCommand(file, args, env, execFn = execFileAsync) {
  try {
    const out = await execFn(file, args, {
      env,
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return String(out?.stdout ?? "");
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error(`Missing required Linux desktop tool "${file}". Install it and retry.`);
    }
    throw err;
  }
}

function resolveRawTargetId(args = {}) {
  return args.window_id ?? args.address ?? args.windowAddress;
}

function validateHyprlandAddress(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value) || /^0x0+$/i.test(value)) {
    throw new Error("A valid Hyprland window address is required.");
  }
  return value.toLowerCase();
}

export function normalizeX11WindowId(value) {
  const raw = typeof value === "number" && Number.isInteger(value) ? String(value) : String(value ?? "").trim();
  if (!raw || (!/^0x[0-9a-f]+$/i.test(raw) && !/^\d+$/.test(raw))) {
    throw new Error("A valid X11 window_id (0x... hex or decimal) is required.");
  }
  const numeric = BigInt(raw);
  if (numeric <= 0n) {
    throw new Error("A valid X11 window_id (0x... hex or decimal) is required.");
  }
  return {
    numeric,
    decimal: numeric.toString(10),
    hex: `0x${numeric.toString(16).padStart(8, "0")}`,
  };
}

function assertHyprlandSession(env) {
  if (!String(env?.WAYLAND_DISPLAY || "").trim() || !String(env?.XDG_RUNTIME_DIR || "").trim()) {
    throw new Error("No active Wayland session. Sign in to Hyprland first.");
  }
}

function assertX11Session(env) {
  if (!String(env?.DISPLAY || "").trim()) {
    throw new Error("No active X11 session. Set DISPLAY or start an X11 desktop first.");
  }
}

async function queryHyprctl(name, env, execFn) {
  return JSON.parse(await runCommand("hyprctl", ["-j", name], env, execFn));
}

export function parseWmctrlWindows(stdout) {
  const windows = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(
      /^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/i
    );
    if (!match) continue;
    let id;
    try {
      id = normalizeX11WindowId(match[1]);
    } catch {
      continue;
    }
    const wmClass = match[8] === "N/A" ? "" : match[8];
    const appClass = wmClass ? wmClass.split(".").pop() || wmClass : "";
    windows.push({
      window_id: id.hex,
      id: id.hex,
      address: id.hex,
      desktop: Number(match[2]),
      pid: Number(match[3]),
      bounds: {
        x: Number(match[4]),
        y: Number(match[5]),
        width: Number(match[6]),
        height: Number(match[7]),
      },
      class: appClass,
      wmClass,
      title: (match[10] || "").trim(),
    });
  }
  return windows;
}

function parseWmctrlWorkspaces(stdout) {
  const workspaces = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+([*-])\s+DG:\s+\S+.*?\s+(.*)$/);
    if (match) {
      workspaces.push({
        id: Number(match[1]),
        active: match[2] === "*",
        name: match[3].trim(),
      });
    }
  }
  return workspaces;
}

async function listX11Windows(env, execFn) {
  try {
    const out = await execFn("wmctrl", ["-lpGx"], {
      env,
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return parseWmctrlWindows(out?.stdout);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  let searchStdout = "";
  try {
    const out = await execFn("xdotool", ["search", "--onlyvisible", "--name", ""], {
      env,
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    searchStdout = String(out?.stdout || "");
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error("Missing X11 window tools: install wmctrl and xdotool.");
    }
    if (err?.code === 1 && !String(err?.stderr || "").trim()) {
      return [];
    }
    throw err;
  }

  const windows = [];
  for (const rawId of searchStdout.split(/\r?\n/)) {
    const trimmed = rawId.trim();
    if (!trimmed) continue;
    let id;
    try {
      id = normalizeX11WindowId(trimmed);
    } catch {
      continue;
    }
    const title = await runCommand("xdotool", ["getwindowname", id.decimal], env, execFn)
      .then((s) => s.trim())
      .catch(() => "");
    const wmClass = await runCommand("xdotool", ["getwindowclassname", id.decimal], env, execFn)
      .then((s) => s.trim())
      .catch(() => "");
    const pid = await runCommand("xdotool", ["getwindowpid", id.decimal], env, execFn)
      .then((s) => Number(s.trim()) || 0)
      .catch(() => 0);
    windows.push({
      window_id: id.hex,
      id: id.hex,
      address: id.hex,
      desktop: 0,
      pid,
      class: wmClass,
      wmClass,
      title,
    });
  }
  return windows;
}

async function getX11ActiveWindowId(env, execFn, { requireTool = false } = {}) {
  try {
    const out = await execFn("xdotool", ["getactivewindow"], {
      env,
      windowsHide: true,
      timeout: 5000,
    });
    const raw = String(out?.stdout || "").trim();
    if (!raw) return null;
    return normalizeX11WindowId(raw);
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (requireTool) {
        throw new Error('Missing required Linux desktop tool "xdotool". Install it and retry.');
      }
      return null;
    }
    return null;
  }
}

async function probeCommandAvailable(file, args, env, execFn) {
  try {
    await execFn(file, args, { env, windowsHide: true, timeout: 5000 });
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    return true;
  }
}

async function inspectHyprland(action, args, env, execFn) {
  assertHyprlandSession(env);
  if (action === "list_windows") {
    const clients = await queryHyprctl("clients", env, execFn);
    const windows = Array.isArray(clients)
      ? clients.map((w) => ({ ...w, ...(w?.address ? { window_id: w.address } : {}) }))
      : [];
    return result({ backend: "hyprland", windows });
  }
  if (action === "list_apps") {
    const windows = await queryHyprctl("clients", env, execFn);
    return result({ backend: "hyprland", apps: [...new Set(windows.map((x) => x.class).filter(Boolean))] });
  }
  if (action === "window_state") {
    const rawTarget = resolveRawTargetId(args) ?? (await queryHyprctl("activewindow", env, execFn))?.address;
    const target = validateHyprlandAddress(rawTarget);
    const win = (await queryHyprctl("clients", env, execFn)).find(
      (x) => String(x?.address || "").toLowerCase() === target
    );
    if (!win) throw new Error("Window not found.");
    return result({ backend: "hyprland", window: { ...win, window_id: win.address } });
  }
  if (action === "desktop_state") {
    const [windows, monitors, workspaces, activeWindow] = await Promise.all(
      ["clients", "monitors", "workspaces", "activewindow"].map((n) => queryHyprctl(n, env, execFn))
    );
    return result({ backend: "hyprland", windows, monitors, workspaces, activeWindow });
  }
  if (action === "check_permissions") {
    await queryHyprctl("monitors", env, execFn);
    return result({
      backend: "hyprland",
      wayland: true,
      windowInspection: true,
      focusedKeyboardInput: true,
      accessibilityTree: false,
      backgroundInput: false,
    });
  }
  throw new Error("Unsupported Linux desktop inspection action.");
}

async function actHyprland(tool, args, env, execFn) {
  assertHyprlandSession(env);
  const target = validateHyprlandAddress(resolveRawTargetId(args));
  const active = await queryHyprctl("activewindow", env, execFn);
  const activeAddr = String(active?.address || "").toLowerCase();
  if (tool === "bring_to_front") {
    if (activeAddr !== target) {
      if (!(await queryHyprctl("clients", env, execFn)).some((x) => String(x?.address || "").toLowerCase() === target)) {
        throw new Error("Window not found.");
      }
      await runCommand("hyprctl", ["dispatch", "focuswindow", `address:${target}`], env, execFn);
      const refocused = String((await queryHyprctl("activewindow", env, execFn))?.address || "").toLowerCase();
      if (refocused !== target) {
        throw new Error("Window was not focused.");
      }
    }
  } else {
    if (activeAddr !== target) {
      throw new Error("Target is not the currently focused window; input was not sent.");
    }
    if (tool === "type_text") {
      if (typeof args.text !== "string" || args.text.length > 10000 || args.text.includes("\0")) {
        throw new Error("Invalid text.");
      }
      if (args.text.length > 0) {
        await runCommand("wtype", ["--", args.text], env, execFn);
      }
    } else {
      if (typeof args.key !== "string" || !/^[A-Za-z0-9_]+$/.test(args.key)) {
        throw new Error("Invalid XKB key.");
      }
      await runCommand("wtype", ["-k", args.key], env, execFn);
    }
  }
  return result({ ok: true, backend: "hyprland", tool, window_id: target, address: target });
}

async function inspectX11(action, args, env, execFn) {
  assertX11Session(env);
  if (action === "list_windows") {
    const windows = await listX11Windows(env, execFn);
    return result({ backend: "x11", windows });
  }
  if (action === "list_apps") {
    const windows = await listX11Windows(env, execFn);
    return result({ backend: "x11", apps: [...new Set(windows.map((w) => w.class).filter(Boolean))] });
  }
  if (action === "window_state") {
    const rawTarget = resolveRawTargetId(args);
    const active = rawTarget ? null : await getX11ActiveWindowId(env, execFn, { requireTool: false });
    const target = normalizeX11WindowId(rawTarget ?? active?.hex ?? "");
    const windows = await listX11Windows(env, execFn);
    const win = windows.find((w) => normalizeX11WindowId(w.window_id).numeric === target.numeric);
    if (!win) throw new Error("Window not found.");
    return result({ backend: "x11", window: win });
  }
  if (action === "desktop_state") {
    const [windows, activeId, workspaces] = await Promise.all([
      listX11Windows(env, execFn),
      getX11ActiveWindowId(env, execFn, { requireTool: false }),
      runCommand("wmctrl", ["-d"], env, execFn)
        .then((out) => parseWmctrlWorkspaces(out))
        .catch(() => []),
    ]);
    const activeWindow = activeId
      ? windows.find((w) => normalizeX11WindowId(w.window_id).numeric === activeId.numeric) || {
          window_id: activeId.hex,
          id: activeId.hex,
        }
      : null;
    return result({ backend: "x11", windows, workspaces, activeWindow });
  }
  if (action === "check_permissions") {
    const [hasWmctrl, hasXdotool] = await Promise.all([
      probeCommandAvailable("wmctrl", ["-m"], env, execFn),
      probeCommandAvailable("xdotool", ["getdisplaygeometry"], env, execFn),
    ]);
    return result({
      backend: "x11",
      wayland: false,
      x11: true,
      windowInspection: hasWmctrl || hasXdotool,
      focusedKeyboardInput: hasXdotool,
      accessibilityTree: false,
      backgroundInput: false,
      tools: { wmctrl: hasWmctrl, xdotool: hasXdotool },
    });
  }
  throw new Error("Unsupported Linux desktop inspection action.");
}

async function actX11(tool, args, env, execFn) {
  assertX11Session(env);
  const target = normalizeX11WindowId(resolveRawTargetId(args));
  const active = await getX11ActiveWindowId(env, execFn, { requireTool: true });
  if (tool === "bring_to_front") {
    if (!active || active.numeric !== target.numeric) {
      const windows = await listX11Windows(env, execFn);
      if (!windows.some((w) => normalizeX11WindowId(w.window_id).numeric === target.numeric)) {
        throw new Error("Window not found.");
      }
      await runCommand("xdotool", ["windowactivate", "--sync", target.decimal], env, execFn);
      const nextActive = await getX11ActiveWindowId(env, execFn, { requireTool: true });
      if (!nextActive || nextActive.numeric !== target.numeric) {
        throw new Error("Window was not focused.");
      }
    }
  } else {
    if (!active || active.numeric !== target.numeric) {
      throw new Error("Target is not the currently focused window; input was not sent.");
    }
    if (tool === "type_text") {
      if (typeof args.text !== "string" || args.text.length > 10000 || args.text.includes("\0")) {
        throw new Error("Invalid text.");
      }
      if (args.text.length > 0) {
        await runCommand("xdotool", ["type", "--clearmodifiers", "--delay", "12", "--", args.text], env, execFn);
      }
    } else {
      if (typeof args.key !== "string" || !/^[A-Za-z0-9_]+$/.test(args.key)) {
        throw new Error("Invalid XKB key.");
      }
      await runCommand("xdotool", ["key", "--clearmodifiers", "--", args.key], env, execFn);
    }
  }
  return result({ ok: true, backend: "x11", tool, window_id: target.hex });
}

function unsupportedWaylandResult(env) {
  return {
    backend: "wayland",
    wayland: true,
    desktop: env.XDG_CURRENT_DESKTOP || "",
    sessionType: env.XDG_SESSION_TYPE || "wayland",
    windowInspection: false,
    focusedKeyboardInput: false,
    accessibilityTree: false,
    backgroundInput: false,
    screenshotSupported: true,
    reason: "Window inspection and focused keyboard input are only implemented for Hyprland and X11; GNOME/KDE Wayland compositors are not yet supported.",
  };
}

export async function inspectLinuxDesktop(action, args = {}, { config = null, env: baseEnv = process.env, execFn = execFileAsync } = {}) {
  const env = await resolveLinuxDisplayEnv(effectiveDesktopEnv(baseEnv, config), { execFn });
  const backend = resolveLinuxDesktopBackend(env);

  if (action === "list_tools") {
    if (backend === "wayland") {
      return result({
        ...unsupportedWaylandResult(env),
        count: 0,
        allowedActTools: [],
        tools: [],
      });
    }
    const label = backend === "none" ? "auto" : backend;
    return result({
      backend: label,
      count: LINUX_DESKTOP_TOOLS.length,
      allowedActTools: LINUX_DESKTOP_TOOLS.map((t) => t.name),
      tools: LINUX_DESKTOP_TOOLS,
    });
  }

  if (action === "describe") {
    if (backend === "wayland") {
      throw new Error("No desktop_act tools are available on this Wayland compositor.");
    }
    const targetName = String(args.tool || args.name || "").trim();
    const match = LINUX_DESKTOP_TOOLS.find((t) => t.name === targetName);
    if (!match) {
      throw new Error("Unsupported Linux desktop action. Use list_tools.");
    }
    return result({ ...match, allowedInDesktopAct: true });
  }

  if (backend === "hyprland") {
    return inspectHyprland(action, args, env, execFn);
  }
  if (backend === "x11") {
    return inspectX11(action, args, env, execFn);
  }
  if (backend === "wayland") {
    if (action === "check_permissions") {
      return result(unsupportedWaylandResult(env));
    }
    throw new Error(
      `Window inspection is not supported on this Wayland compositor (${env.XDG_CURRENT_DESKTOP || "wayland"}); only Hyprland and X11 are currently supported.`
    );
  }
  throw new Error("No active Linux desktop session (DISPLAY or WAYLAND_DISPLAY is not set).");
}

export async function actLinuxDesktop(tool, args = {}, { config = null, env: baseEnv = process.env, execFn = execFileAsync } = {}) {
  const env = await resolveLinuxDisplayEnv(effectiveDesktopEnv(baseEnv, config), { execFn });
  const backend = resolveLinuxDesktopBackend(env);
  if (backend === "wayland") {
    throw new Error(
      `Window keyboard control is not supported on this Wayland compositor (${env.XDG_CURRENT_DESKTOP || "wayland"}); only Hyprland and X11 are currently supported.`
    );
  }
  if (backend === "none") {
    throw new Error("No active Linux desktop session (DISPLAY or WAYLAND_DISPLAY is not set).");
  }
  if (!LINUX_DESKTOP_TOOLS.some((t) => t.name === tool)) {
    throw new Error("Unsupported Linux desktop action. Use desktop_inspect list_tools.");
  }
  if (backend === "hyprland") {
    return actHyprland(tool, args, env, execFn);
  }
  return actX11(tool, args, env, execFn);
}

export function buildLinuxScreenshotCandidates(outFile, env = process.env) {
  const mode = parseLinuxDesktopMode(env);
  const desktop = String(env?.XDG_CURRENT_DESKTOP || "").trim().toLowerCase();
  const sessionType = String(env?.XDG_SESSION_TYPE || "").trim().toLowerCase();
  const isHyprland =
    mode === "hyprland" || Boolean(String(env?.HYPRLAND_INSTANCE_SIGNATURE || "").trim()) || desktop.includes("hyprland");
  const isKde = desktop.includes("kde") || desktop.includes("plasma");
  const isGnome = desktop.includes("gnome") || desktop.includes("ubuntu") || desktop.includes("unity");
  const isWayland = isHyprland || sessionType === "wayland" || Boolean(String(env?.WAYLAND_DISPLAY || "").trim());
  const isX11 = mode === "x11" || sessionType === "x11" || Boolean(String(env?.DISPLAY || "").trim());

  const candidates = [];
  const push = (cmd, args) => {
    if (!candidates.some((c) => c.cmd === cmd)) {
      candidates.push({ cmd, args });
    }
  };

  if (mode === "x11") {
    push("scrot", [outFile]);
    push("maim", [outFile]);
    push("import", ["-window", "root", outFile]);
    if (isKde) push("spectacle", ["-b", "-n", "-o", outFile]);
    if (isGnome) push("gnome-screenshot", ["-f", outFile]);
    return candidates;
  }

  if (isHyprland || (isWayland && !isKde && !isGnome)) {
    push("grim", [outFile]);
  }
  if (isKde) {
    push("spectacle", ["-b", "-n", "-o", outFile]);
  }
  if (isGnome) {
    push("gnome-screenshot", ["-f", outFile]);
  }
  if (isWayland && !isHyprland && (isKde || isGnome)) {
    push("grim", [outFile]);
  }
  if (isX11 || (!isWayland && !isKde && !isGnome)) {
    push("scrot", [outFile]);
    push("maim", [outFile]);
    push("import", ["-window", "root", outFile]);
  }
  return candidates;
}

export async function captureLinuxScreenshot(
  outFile,
  { config = null, env: baseEnv = process.env, execFn = execFileAsync, verifyOutput = true } = {}
) {
  const env = await resolveLinuxDisplayEnv(effectiveDesktopEnv(baseEnv, config), { execFn });
  const enabled = useLinuxDesktop({ config, env });
  const hasDisplay = Boolean(
    String(env.WAYLAND_DISPLAY || "").trim() ||
      String(env.DISPLAY || "").trim() ||
      String(env.HYPRLAND_INSTANCE_SIGNATURE || "").trim() ||
      String(env.XDG_CURRENT_DESKTOP || "").trim() ||
      String(env.XDG_SESSION_TYPE || "").trim()
  );
  if (!enabled && !hasDisplay) {
    throw new Error(
      "Screenshot capture requires an active Linux display session (DISPLAY or WAYLAND_DISPLAY) or LOCALMCP_LINUX_DESKTOP."
    );
  }

  const candidates = buildLinuxScreenshotCandidates(outFile, env);
  const missing = [];
  const failures = [];

  for (const candidate of candidates) {
    try {
      await execFn(candidate.cmd, candidate.args, {
        env,
        windowsHide: true,
        timeout: 15000,
      });
      if (verifyOutput && (!existsSync(outFile) || statSync(outFile).size === 0)) {
        failures.push(`${candidate.cmd}: produced empty screenshot file`);
        continue;
      }
      return { tool: candidate.cmd, env };
    } catch (err) {
      if (err?.code === "ENOENT") {
        missing.push(candidate.cmd);
      } else {
        failures.push(`${candidate.cmd}: ${err?.message || String(err)}`);
      }
    }
  }

  if (missing.length > 0 && failures.length === 0) {
    throw new Error(
      `Missing Linux screenshot tool (tried: ${missing.join(", ")}). Install one of them to capture screenshots.`
    );
  }
  throw new Error(
    `Linux screenshot capture failed${missing.length ? ` (missing: ${missing.join(", ")})` : ""}: ${failures.join("; ")}`
  );
}
