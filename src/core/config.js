import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { getStandardSkillCandidates } from "./context-discovery.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, "..", "..");

const DEFAULT_SAFE_EXECUTABLES = [
  "pwd",
  "ls",
  "find",
  "cat",
  "head",
  "tail",
  "wc",
  "du",
  "df",
  "ps",
  "whoami",
  "hostname",
  "git",
  "git.exe",
  "node",
  "node.exe",
  "npm",
  "npm.cmd",
  "npx",
  "npx.cmd",
  "python",
  "python.exe",
  "python3",
  "python3.exe",
  "rg",
  "rg.exe",
  "sed",
  "where",
  "where.exe",
  "ipconfig",
  "tasklist",
];

export function childEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(SECRET_KEY|LOCAL_CONTROL_PIN|MCP_GUIDE_FILE|DOTENV_CONFIG_PATH|ELECTRON_RUN_AS_NODE|NODE_CHANNEL_FD|NODE_CHANNEL_SERIALIZATION_MODE)$/i.test(key)) delete env[key];
  }
  return env;
}

export function platformLabel(platform = process.platform) {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return platform;
}

export function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    return String(pkg.version || "0.0.10").trim() || "0.0.10";
  } catch {
    return "0.0.10";
  }
}

export function resolveDefaultServerName(platform = process.platform) {
  const host = String(os.hostname() || "").trim();
  if (host) return `LocalMCP (${host})`;
  return `LocalMCP (${platformLabel(platform)})`;
}

export function resolveServerName(rawValue, platform = process.platform) {
  const custom = String(rawValue || "").trim();
  return custom ? custom.slice(0, 80) : resolveDefaultServerName(platform);
}

export function isPathInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

export function isQuickTunnelMode(rawMode) {
  const mode = String(rawMode ?? "").trim().toLowerCase();
  return mode === "cloudflare" || mode === "cloudflare_quick" || mode === "tunnl_gg" || mode === "localhost_run";
}

export function createRuntimeConfig({ cwd = process.cwd(), env = process.env } = {}) {
  const platform = process.platform;
  const envFilePath = env.DOTENV_CONFIG_PATH
    ? path.resolve(cwd, env.DOTENV_CONFIG_PATH)
    : path.join(cwd, ".env");

  if (existsSync(envFilePath)) {
    env = { ...dotenv.parse(readFileSync(envFilePath)), ...env };
  }

  const runtimeDir = env.LOCALMCP_RUNTIME_DIR || cwd;
  const artifactDir = path.join(runtimeDir, ".mcp-artifacts");
  const auditDir = path.join(runtimeDir, ".mcp-audit");
  const guideFilePath = String(env.MCP_GUIDE_FILE || "").trim() || path.join(cwd, "GUIDE.md");
  const version = readPackageVersion();

  const resolveOrCreateSecretKey = () => {
    const fromEnv = String(env.SECRET_KEY || "").trim();
    if (fromEnv) return fromEnv;
    const keyFile = path.join(artifactDir, "secret-key.txt");
    if (existsSync(keyFile)) {
      const stored = readFileSync(keyFile, "utf8").trim();
      if (stored) return stored;
    }
    const generated = randomBytes(24).toString("hex");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(keyFile, generated, { mode: 0o600 });
    return generated;
  };

  const parseRoots = (rawValue) => {
    const raw = String(rawValue ?? cwd);
    const items = raw
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => path.resolve(cwd, expandHome(entry)));
    return Array.from(new Set(items));
  };

  const parseSafeExecutables = (rawValue) => {
    const source = rawValue ? String(rawValue).split(",") : DEFAULT_SAFE_EXECUTABLES;
    return new Set(source.map((item) => item.trim()).filter(Boolean));
  };

  const state = {
    cwd,
    platform,
    version,
    startedAt: new Date(),
    envFilePath,
    artifactDir,
    auditDir,
    guideFilePath,
    port: Number(env.PORT ?? 8787),
    connectionMode: env.CONNECTION_MODE === "local" ? "local" : "tunnel",
    primarySkillDir: expandHome(env.PRIMARY_SKILL_DIR || ""),
    disabledSkills: String(env.DISABLED_SKILLS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    disabledSessionEngines: String(env.DISABLED_SESSION_ENGINES || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    host: env.CONNECTION_MODE === "local" ? "127.0.0.1" : String(env.HOST ?? "127.0.0.1").trim() || "127.0.0.1",
    mcpPath: String(env.MCP_PATH ?? "/mcp").trim() || "/mcp",
    secretKey: resolveOrCreateSecretKey(),
    publicMcpUrl: String(env.PUBLIC_MCP_URL ?? "").trim(),
    quickTunnel: env.CONNECTION_MODE !== "local" && isQuickTunnelMode(env.TUNNEL_MODE),
    serverName: resolveServerName(env.MCP_SERVER_NAME, platform),
    uiLanguage: String(env.UI_LANGUAGE || "auto").trim().toLowerCase() || "auto",
    allowedRoots: parseRoots(env.LOCAL_CONTROL_ROOTS),
    allowWrites: env.ALLOW_WRITES === "1",
    allowShell: env.ALLOW_SHELL === "1",
    allowUnsafeShell: env.ALLOW_UNSAFE_SHELL === "1",
    allowScreenshot: env.ALLOW_SCREENSHOT === "1",
    allowOpen: env.ALLOW_OPEN === "1",
    allowAppleScript: (env.ALLOW_APPLESCRIPT ?? (platform === "darwin" ? "1" : "0")) === "1",
    allowGui: env.ALLOW_GUI === "1",
    allowAgents: (env.ALLOW_AGENTS ?? "1") === "1",
    controlPin: String(env.LOCAL_CONTROL_PIN ?? ""),
    requireOAuthApprovalPin: env.OAUTH_REQUIRE_APPROVAL_PIN === "1",
    oauthTokenTtlSeconds: Number(env.OAUTH_TOKEN_TTL_SECONDS ?? 2592000),
    maxCommandOutputChars: Number(env.MAX_COMMAND_OUTPUT_CHARS ?? 20000),
    maxReadBytes: Number(env.MAX_READ_BYTES ?? 262144),
    maxDirectoryEntries: Number(env.MAX_DIRECTORY_ENTRIES ?? 300),
    commandTimeoutMs: Number(env.COMMAND_TIMEOUT_MS ?? 15000),
    safeExecutables: parseSafeExecutables(env.SAFE_EXECUTABLES),
  };

  let lastEnvMtimeMs = -1;
  let lastReloadCheckAt = 0;
  state.configGeneration = 1;

  function reload({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - lastReloadCheckAt < 2000) return false;
    lastReloadCheckAt = now;
    try {
      if (!existsSync(state.envFilePath)) return false;
      const mtimeMs = statSync(state.envFilePath).mtimeMs;
      if (!force && mtimeMs === lastEnvMtimeMs) return false;
      const parsed = dotenv.parse(readFileSync(state.envFilePath, "utf8"));
      lastEnvMtimeMs = mtimeMs;

      const pick = (key) => (Object.prototype.hasOwnProperty.call(parsed, key) ? parsed[key] : env[key]);
      state.allowWrites = pick("ALLOW_WRITES") === "1";
      state.allowShell = pick("ALLOW_SHELL") === "1";
      state.allowUnsafeShell = pick("ALLOW_UNSAFE_SHELL") === "1";
      state.allowScreenshot = pick("ALLOW_SCREENSHOT") === "1";
      state.allowOpen = pick("ALLOW_OPEN") === "1";
      state.allowAppleScript = (pick("ALLOW_APPLESCRIPT") ?? (platform === "darwin" ? "1" : "0")) === "1";
      state.allowGui = pick("ALLOW_GUI") === "1";
      state.allowAgents = (pick("ALLOW_AGENTS") ?? "1") === "1";
      state.controlPin = String(pick("LOCAL_CONTROL_PIN") ?? "");
      state.requireOAuthApprovalPin = pick("OAUTH_REQUIRE_APPROVAL_PIN") === "1";
      state.publicMcpUrl = String(pick("PUBLIC_MCP_URL") ?? "").trim();
      state.primarySkillDir = expandHome(pick("PRIMARY_SKILL_DIR") || "");
      state.disabledSkills = String(pick("DISABLED_SKILLS") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      state.disabledSessionEngines = String(pick("DISABLED_SESSION_ENGINES") || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      state.secretKey = pick("SECRET_KEY") || state.secretKey;
      state.quickTunnel = state.connectionMode !== "local" && isQuickTunnelMode(pick("TUNNEL_MODE"));
      state.serverName = resolveServerName(pick("MCP_SERVER_NAME"), platform);
      state.uiLanguage = String(pick("UI_LANGUAGE") || "auto").trim().toLowerCase() || "auto";

      if (pick("LOCAL_CONTROL_ROOTS") !== undefined) {
        state.allowedRoots = parseRoots(pick("LOCAL_CONTROL_ROOTS"));
      }
      if (pick("SAFE_EXECUTABLES")) {
        state.safeExecutables = parseSafeExecutables(pick("SAFE_EXECUTABLES"));
      }
      state.configGeneration += 1;
      return true;
    } catch {
      return false;
    }
  }

  function hasConfiguredControlPin() {
    return Boolean(state.controlPin && state.controlPin !== "change-me-to-a-long-random-secret");
  }

  function getCapabilities() {
    return {
      writes: state.allowWrites,
      shell: state.allowShell,
      unsafeShell: state.allowUnsafeShell,
      screenshot: state.allowScreenshot,
      open: state.allowOpen,
      appleScript: state.allowAppleScript,
      gui: state.allowGui,
      agents: state.allowAgents,
      powerShell: platform === "win32",
      readToolsRequireAuth: state.connectionMode !== "local",
      oauth: state.connectionMode !== "local" && !state.quickTunnel,
      pinFallbackForControl: hasConfiguredControlPin(),
    };
  }

  async function canonicalizeGuidePath() {
    if (!state.guideFilePath) return "";
    try {
      const parentReal = await realpath(path.dirname(state.guideFilePath));
      return path.join(parentReal, path.basename(state.guideFilePath));
    } catch {
      return path.resolve(state.guideFilePath);
    }
  }

  async function assertAllowedRealPath(candidateRealPath, { accessMode = "write" } = {}) {
    const guideReal = await canonicalizeGuidePath();
    if (guideReal && path.relative(guideReal, candidateRealPath) === "") {
      return;
    }

    const extraReadRoots =
      accessMode === "read"
        ? [...getStandardSkillCandidates(), { dir: state.primarySkillDir }]
            .map((item) => item.dir)
            .filter((dir) => dir && existsSync(dir))
        : [];

    const resolvedRoots = await Promise.all(
      [...state.allowedRoots, ...extraReadRoots].map(async (root) => {
        try {
          return await realpath(root);
        } catch {
          return root;
        }
      })
    );
    if (!resolvedRoots.some((root) => isPathInside(root, candidateRealPath))) {
      throw new Error(`Path "${candidateRealPath}" is outside LOCAL_CONTROL_ROOTS.`);
    }
  }

  function assertPublicPath(candidate) {
    const parts = candidate.split(path.sep);
    if (parts.some(part => /^(?:\.env(?:\..*)?|\.mcp-(?:audit|artifacts|logs))$/i.test(part)) ||
        path.relative(state.envFilePath, candidate) === "") {
      throw new Error("Private runtime path.");
    }
  }

  async function resolveAllowedPath(inputPath, { mustExist = true, accessMode = "write" } = {}) {
    const candidate = path.resolve(cwd, expandHome(inputPath || "."));
    assertPublicPath(candidate);
    if (mustExist) {
      const real = await realpath(candidate);
      assertPublicPath(real);
      await assertAllowedRealPath(real, { accessMode });
      return real;
    }

    let probe = candidate;
    while (!(await lstat(probe).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    }))) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const realBase = await realpath(probe);
    const finalPath = path.join(realBase, path.relative(probe, candidate));
    assertPublicPath(finalPath);
    await assertAllowedRealPath(finalPath, { accessMode });
    return finalPath;
  }

  reload({ force: true });

  return {
    state,
    reload,
    hasConfiguredControlPin,
    getCapabilities,
    resolveAllowedPath,
    assertPublicPath,
  };
}
