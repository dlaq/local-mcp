import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildSilentCliEnv, childEnvironment } from "../core/config.js";

const execFileAsync = promisify(execFile);
const PLATFORM = os.platform();

const KNOWN_NPM_CLI_PACKAGES = {
  codex: "@openai/codex",
  gemini: "@google/gemini-cli",
  claude: "@anthropic-ai/claude-code",
  "claude-agent-acp": "@agentclientprotocol/claude-agent-acp",
  "codex-acp": "@agentclientprotocol/codex-acp",
  codebuddy: "@tencent-ai/codebuddy-code",
  cbc: "@tencent-ai/codebuddy-code",
  opencode: "opencode-ai",
  kimi: "@moonshot-ai/kimi-code",
  "kimi-code": "@moonshot-ai/kimi-code",
  "qwen-code": "@qwen-code/qwen-code",
  qwen: "@qwen-code/qwen-code",
};

/**
 * Check whether a process PID is currently alive.
 */
export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Terminate a process and its descendants cleanly across Windows and POSIX.
 */
export async function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;
  try {
    if (PLATFORM === "win32") {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        timeout: 5000,
        windowsHide: true,
      }).catch(() => {});
      return !isPidAlive(pid);
    }
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      process.kill(pid, "SIGTERM");
    }
    await new Promise((r) => setTimeout(r, 300));
    if (isPidAlive(pid)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
    return !isPidAlive(pid);
  } catch {
    return !isPidAlive(pid);
  }
}

/**
 * Synchronously terminate a process tree when disposing synchronously.
 */
export function killProcessTreeSync(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (PLATFORM === "win32") {
    try {
      spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3000,
      });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function resolveNodeEntryFromNpmCmdShim(cmdPath, binName) {
  const binDir = path.dirname(cmdPath);
  const pkgName = KNOWN_NPM_CLI_PACKAGES[binName];
  if (pkgName) {
    const dir = path.join(binDir, "node_modules", pkgName);
    const pkgPath = path.join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[binName] || Object.values(pkg.bin || {})[0];
        if (rel) {
          const entry = path.resolve(dir, rel);
          if (/\.(?:mjs|cjs|js)$/i.test(entry) && existsSync(entry)) {
            return entry;
          }
        }
      } catch {}
    }
  }

  // Fallback: inspect standard npm .cmd wrapper ("%dp0%\node_modules\...\entry.js")
  try {
    const raw = readFileSync(cmdPath, "utf8");
    const match = raw.match(/%dp0%\\([^"\r\n]+\.(?:mjs|cjs|js))"?/i);
    if (match?.[1]) {
      const candidate = path.resolve(binDir, match[1]);
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return "";
}

/**
 * Return true when spawning a Node script through process.execPath requires ELECTRON_RUN_AS_NODE=1
 * to avoid launching a second Electron GUI instance that exits on the single-instance lock.
 */
export function shouldInjectElectronRunAsNode(execPath = process.execPath, versions = process.versions) {
  return Boolean(versions?.electron || /\bLocalMCP(?:\s+Helper)?(?:\.exe)?$/i.test(String(execPath || "")));
}

/**
 * Resolve a macOS Electron main app binary (`.../<App>.app/Contents/MacOS/<App>`) to its
 * bundled `LSUIElement=true` Helper binary so background Node child processes (and any
 * workers they spawn via `process.execPath`) never flash bouncing `exec` icons in the Dock.
 */
export function resolveElectronNodeExecPath(
  execPath = process.execPath,
  { platform = PLATFORM, existsSyncFn = existsSync } = {}
) {
  const raw = String(execPath || "").trim();
  if (!raw || platform !== "darwin") return raw;
  const m = raw.match(/^(.*\/[^/]+\.app)\/Contents\/MacOS\/([^/]+)$/);
  if (!m) return raw;
  const [, appBundle, binName] = m;
  if (/Helper$/i.test(binName)) return raw;
  const helperCandidates = [
    path.posix.join(appBundle, "Contents", "Frameworks", `${binName} Helper.app`, "Contents", "MacOS", `${binName} Helper`),
    path.posix.join(appBundle, "Contents", "Frameworks", "Electron Helper.app", "Contents", "MacOS", "Electron Helper"),
  ];
  for (const candidate of helperCandidates) {
    if (existsSyncFn(candidate)) return candidate;
  }
  return raw;
}

/**
 * Resolve a CLI binary and arguments into a shell-free spawn specification.
 */
export function resolveCliInvocation(bin, args = [], baseEnv = childEnvironment()) {
  const env = { ...buildSilentCliEnv(baseEnv), FORCE_COLOR: "0" };
  const needsElectronNode = shouldInjectElectronRunAsNode();
  const nodeExec = needsElectronNode ? resolveElectronNodeExecPath() : process.execPath;
  const electronNodeEnv = needsElectronNode ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env;
  if (/\.(?:cjs|mjs|js)$/i.test(bin)) {
    return { bin: nodeExec, args: [bin, ...args], env: electronNodeEnv };
  }
  if (PLATFORM === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const name = path.basename(bin, path.extname(bin)).toLowerCase();
    const nodeEntry = resolveNodeEntryFromNpmCmdShim(bin, name);
    if (nodeEntry) {
      return { bin: nodeExec, args: [nodeEntry, ...args], env: electronNodeEnv };
    }
    if (name === "dsh") {
      const binDir = path.dirname(bin);
      const hostExe = path.resolve(binDir, "..", "..", "..", "..", "DeepSeek Harness.exe");
      const cliEntry = path.resolve(
        binDir,
        "..",
        "..",
        "..",
        "app.asar",
        "dsh",
        "node_modules",
        "@deepseek-ai",
        "dsh-desktop-host",
        "lib",
        "cli.js"
      );
      if (existsSync(hostExe)) {
        return {
          bin: hostExe,
          args: ["--expose-internals", cliEntry, ...args],
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        };
      }
    }
    const comSpec = process.env.ComSpec || "cmd.exe";
    return { bin: comSpec, args: ["/d", "/c", bin, ...args], env };
  }
  return { bin, args, env };
}
