import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { childEnvironment, platformLabel } from "../core/config.js";
import { buildDefaultHints, discoverLocalSkills, loadGuideState } from "../core/context-discovery.js";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta, truncateText } from "../core/protocol.js";
import { invokeSelfUpdate } from "../core/updater-client.js";

const execFileAsync = promisify(execFile);

let cachedPwshBinary = null;

function resolvePowerShellBinary() {
  if (cachedPwshBinary) return cachedPwshBinary;
  const candidates = [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "pwsh.exe")
      : "",
  ].filter(Boolean);

  for (const bin of candidates) {
    if (existsSync(bin)) {
      const check = spawnSync(bin, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
        timeout: 3000,
        windowsHide: true,
        stdio: "ignore",
      });
      if (check.status === 0) {
        cachedPwshBinary = { bin, edition: "pwsh" };
        return cachedPwshBinary;
      }
    }
  }

  const wherePwsh = spawnSync("where.exe", ["pwsh.exe"], {
    timeout: 2000,
    windowsHide: true,
    encoding: "utf8",
  });
  if (wherePwsh.status === 0 && wherePwsh.stdout) {
    const first = wherePwsh.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && existsSync(first)) {
      cachedPwshBinary = { bin: first, edition: "pwsh" };
      return cachedPwshBinary;
    }
  }

  cachedPwshBinary = { bin: "powershell.exe", edition: "powershell" };
  return cachedPwshBinary;
}

function resolvePosixShellBinary() {
  for (const candidate of ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/bin/sh"]) {
    if (existsSync(candidate)) {
      return { bin: candidate, shell: path.basename(candidate) };
    }
  }
  return { bin: "sh", shell: "sh" };
}

async function captureLinuxScreenshot(outFile) {
  const hasDisplay = Boolean(process.env.WAYLAND_DISPLAY || process.env.DISPLAY);
  const env = childEnvironment();
  const candidates = [];
  if (process.env.WAYLAND_DISPLAY) {
    candidates.push(
      ["grim", [outFile]],
      ["gnome-screenshot", ["-f", outFile]],
      ["spectacle", ["-b", "-n", "-o", outFile]]
    );
  }
  candidates.push(
    ["gnome-screenshot", ["-f", outFile]],
    ["scrot", [outFile]],
    ["import", ["-window", "root", outFile]],
    ["xfce4-screenshooter", ["-f", "-s", outFile]]
  );

  const seen = new Set();
  const errors = [];
  for (const [bin, args] of candidates) {
    const key = `${bin}:${args.join(" ")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await execFileAsync(bin, args, { timeout: 15000, env });
      if (existsSync(outFile)) {
        return bin;
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        errors.push(`${bin}: ${err?.stderr?.trim() || err?.message || err}`);
      }
    }
  }
  if (!hasDisplay) {
    throw new Error("Screenshot capture requires an active Wayland/X11 desktop session (DISPLAY or WAYLAND_DISPLAY is not set).");
  }
  const detail = errors.length > 0 ? ` Errors: ${errors.join("; ")}` : "";
  throw new Error(
    `No Linux screenshot tool succeeded. On Ubuntu 24.04 install gnome-screenshot, grim (Wayland), or scrot (X11).${detail}`
  );
}

function openLinuxTarget(resolvedTarget) {
  return new Promise((resolve, reject) => {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      reject(new Error("Cannot open target on headless Linux (DISPLAY / WAYLAND_DISPLAY not set)."));
      return;
    }
    const child = spawn("xdg-open", [resolvedTarget], {
      detached: true,
      stdio: "ignore",
      env: childEnvironment(),
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    }, 300);
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 || code === null) resolve();
      else reject(new Error(`xdg-open exited with code ${code}`));
    });
  });
}

function killSpawnedTree(child, platform) {
  const pid = child?.pid;
  if (!pid) return;
  if (platform === "win32") {
    try {
      spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 4000,
      });
    } catch {
      try { child.kill("SIGKILL"); } catch {}
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}

function spawnCollected(bin, args, { cwd, env, timeoutMs, maxOutputChars, platform }) {
  return new Promise((resolve, reject) => {
    const maxBytes = Math.max(maxOutputChars * 4, 1024 * 1024);
    const detached = platform !== "win32";
    const child = spawn(bin, args, {
      cwd,
      env,
      detached,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;

    child.stdout?.on("data", (chunk) => {
      if (outLen < maxBytes) {
        outChunks.push(chunk);
        outLen += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (errLen < maxBytes) {
        errChunks.push(chunk);
        errLen += chunk.length;
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killSpawnedTree(child, platform);
    }, timeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      const stdoutRaw = Buffer.concat(outChunks).toString("utf8");
      const stderrRaw = Buffer.concat(errChunks).toString("utf8");
      resolve({
        exitCode: timedOut ? 124 : typeof code === "number" ? code : 1,
        timedOut,
        stdout: truncateText(stdoutRaw, maxOutputChars),
        stderr: truncateText(
          timedOut && !stderrRaw ? `Command timed out after ${timeoutMs}ms.` : stderrRaw,
          maxOutputChars
        ),
      });
    });
  });
}

export async function runPowerShell(script, { config, cwd, timeoutMs, env = {}, sta = false } = {}) {
  if (config.state.platform !== "win32") {
    throw new Error("PowerShell automation is only supported on Windows. Use run_shell on macOS/Linux.");
  }
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const { bin, edition } = resolvePowerShellBinary();

  const mergedEnv = {
    ...childEnvironment(),
    PYTHONIOENCODING: "utf-8",
    ...env,
  };

  // Write script to a temporary UTF-8 BOM .ps1 file so both pwsh 7 and powershell 5.1 parse Unicode/Chinese
  // losslessly without command-line length limits, quote mangling, or premature $variable expansion.
  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-ps-${randomUUID()}.ps1`);
  mergedEnv.__LOCAL_MCP_PS1 = tempScriptPath;
  const bomScript = `\uFEFF${String(script ?? "")}\r\n`;
  await writeFile(tempScriptPath, bomScript, "utf8");

  const bootstrap =
    "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.Encoding]::UTF8; " +
    "$global:LASTEXITCODE = 0; " +
    "& $env:__LOCAL_MCP_PS1; " +
    "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }";

  const args = [
    ...(sta ? ["-STA"] : []),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    bootstrap,
  ];

  try {
    const res = await spawnCollected(bin, args, {
      cwd: workDir,
      env: mergedEnv,
      timeoutMs: effectiveTimeout,
      maxOutputChars: config.state.maxCommandOutputChars,
      platform: "win32",
    });
    return {
      shell: edition,
      cwd: workDir,
      ...res,
    };
  } finally {
    await rm(tempScriptPath, { force: true }).catch(() => {});
  }
}

export async function runPosixShell(script, { config, cwd, timeoutMs, env = {} } = {}) {
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const { bin, shell } = resolvePosixShellBinary();
  const baseEnv = childEnvironment();
  const mergedEnv = {
    ...baseEnv,
    LANG: baseEnv.LANG || "en_US.UTF-8",
    PYTHONIOENCODING: "utf-8",
    LOCAL_MCP_WORKDIR: workDir,
    ...env,
  };

  const wrappedScript = `cd "$LOCAL_MCP_WORKDIR" || exit 1\n${String(script ?? "")}`;
  const res = await spawnCollected(bin, ["-lc", wrappedScript], {
    cwd: workDir,
    env: mergedEnv,
    timeoutMs: effectiveTimeout,
    maxOutputChars: config.state.maxCommandOutputChars,
    platform: config.state.platform,
  });
  return {
    shell,
    cwd: workDir,
    ...res,
  };
}

export function createSystemTools({ config, auth }) {
  return [
    {
      name: "computer_status",
      title: "Computer status",
      description: "Return server status, allowed roots, capabilities, GUIDE.md rules, and local skill summary.",
      inputSchema: {
        type: "object",
        properties: {
          includeSkillDetails: { type: "boolean", description: "Include full skill descriptions." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Checking LocalMCP status", "LocalMCP status ready"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const guide = loadGuideState(config.state.guideFilePath);
        const rawSkills = discoverLocalSkills({
          primarySkillDir: config.state.primarySkillDir,
          disabledSkills: config.state.disabledSkills || [],
          useCache: true,
        });
        const localSkills = {
          activeDirectory: rawSkills.activeDirectory,
          totalCount: rawSkills.skills.length,
          directories: rawSkills.directories.map((d) => ({
            id: d.id,
            label: d.label,
            path: d.path,
            skillCount: d.skillCount,
          })),
          skills: args?.includeSkillDetails
            ? rawSkills.skills
            : rawSkills.skills.map((s) => s.name),
          mostRecentSkill: rawSkills.mostRecentSkill,
        };
        const payload = {
          name: config.state.serverName,
          version: config.state.version,
          platform: config.state.platform,
          platformLabel: platformLabel(config.state.platform),
          arch: process.arch,
          hostname: os.hostname(),
          cwd: config.state.cwd,
          allowedRoots: config.state.allowedRoots,
          capabilities: config.getCapabilities(),
          guide: {
            path: guide.path,
            exists: guide.exists,
            rules: guide.rules,
          },
          localSkills,
          hints: buildDefaultHints(config.state.platform, config.state.uiLanguage || "auto"),
          uptimeSeconds: Math.round(process.uptime()),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "self_update",
      title: "Self update LocalMCP",
      description: "Check or apply an in-place zero-drop hot-update without disconnecting active tunnels.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["check", "apply"],
            description: "'check' queries latest version; 'apply' verifies SHA-256 & ABI and hot-swaps in ~300ms.",
          },
          force: { type: "boolean" },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
      _meta: toolMeta("Managing LocalMCP self-update", "LocalMCP self-update handled", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = args.action === "apply" ? "apply" : "check";
        if (action === "apply") {
          auth.requireControlAuth(args.control_pin, authContext);
        } else {
          auth.requireReadAuth(authContext);
        }
        const payload = await invokeSelfUpdate(action, {
          currentVersion: config.state.version,
          force: Boolean(args.force),
        });
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_shell",
      title: "Run shell",
      description: "Run a shell script inside LOCAL_CONTROL_ROOTS (bash/zsh on macOS/Linux, UTF-8 PowerShell on Windows).",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", minLength: 1 },
          cwd: { type: "string" },
          workdir: { type: "string", description: "Alias for cwd." },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          control_pin: { type: "string" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running shell command", "Shell command finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability(
          "ALLOW_SHELL + ALLOW_UNSAFE_SHELL",
          config.state.allowShell && config.state.allowUnsafeShell,
          args.control_pin,
          authContext
        );
        const rawCwd = args.cwd || args.workdir || config.state.allowedRoots[0] || ".";
        const workDir = await config.resolveAllowedPath(rawCwd, { mustExist: true });
        const payload =
          config.state.platform === "win32"
            ? await runPowerShell(String(args.command || ""), { config, cwd: workDir, timeoutMs: args.timeoutMs })
            : await runPosixShell(String(args.command || ""), { config, cwd: workDir, timeoutMs: args.timeoutMs });
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_command",
      title: "Run command",
      description: "Run an executable argv array directly without a shell inside LOCAL_CONTROL_ROOTS.",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description: "Argv array, e.g. ['git', 'status', '-s'].",
          },
          cwd: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          control_pin: { type: "string" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running local command", "Local command finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_SHELL", config.state.allowShell, args.control_pin, authContext);
        if (!Array.isArray(args.command) || args.command.length === 0) {
          throw new Error("command must be a non-empty array of strings.");
        }
        const [executable, ...cmdArgs] = args.command.map(String);
        if (!config.state.allowUnsafeShell && !config.state.safeExecutables.has(executable)) {
          throw new Error(`Executable "${executable}" is not in SAFE_EXECUTABLES. Enable ALLOW_UNSAFE_SHELL=1 for trusted sessions.`);
        }
        const workDir = await config.resolveAllowedPath(args.cwd || config.state.allowedRoots[0] || ".", { mustExist: true });
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);

        let result;
        try {
          const out = await execFileAsync(executable, cmdArgs, {
            cwd: workDir,
            timeout: timeoutMs,
            maxBuffer: Math.max(config.state.maxCommandOutputChars * 4, 1024 * 1024),
            env: childEnvironment(),
          });
          result = {
            command: args.command,
            cwd: workDir,
            exitCode: 0,
            stdout: truncateText(out.stdout ?? "", config.state.maxCommandOutputChars),
            stderr: truncateText(out.stderr ?? "", config.state.maxCommandOutputChars),
          };
        } catch (error) {
          if (error && typeof error === "object" && "stdout" in error) {
            result = {
              command: args.command,
              cwd: workDir,
              exitCode: typeof error.code === "number" ? error.code : 1,
              stdout: truncateText(error.stdout ?? "", config.state.maxCommandOutputChars),
              stderr: truncateText(error.stderr ?? String(error.message ?? ""), config.state.maxCommandOutputChars),
            };
          } else {
            throw error;
          }
        }
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "take_screenshot",
      title: "Take screenshot",
      description: "Capture screen as PNG.",
      inputSchema: {
        type: "object",
        properties: { control_pin: { type: "string" } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Taking screenshot", "Screenshot ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_SCREENSHOT", config.state.allowScreenshot, args.control_pin, authContext);
        await mkdir(config.state.artifactDir, { recursive: true });
        const outFile = path.join(config.state.artifactDir, `screenshot-${Date.now()}.png`);
        try {
          if (config.state.platform === "darwin") {
            await execFileAsync("screencapture", ["-x", outFile], { timeout: 15000 });
          } else if (config.state.platform === "win32") {
            const capRes = await runPowerShell(
              `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bitmap.Save($env:LOCAL_MCP_SCREENSHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bitmap.Dispose()
`,
              { config, timeoutMs: 15000, sta: true, env: { LOCAL_MCP_SCREENSHOT_PATH: outFile } }
            );
            if (capRes.exitCode !== 0) {
              throw new Error(capRes.stderr.text || "Screenshot PowerShell script failed.");
            }
          } else if (config.state.platform === "linux") {
            await captureLinuxScreenshot(outFile);
          } else {
            throw new Error(`Screenshot capture is not supported on ${config.state.platform}.`);
          }
          const bytes = await readFile(outFile);
          return {
            content: [
              { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
              { type: "text", text: `Captured screenshot (${bytes.length} bytes).` },
            ],
            structuredContent: { mimeType: "image/png", bytes: bytes.length },
          };
        } finally {
          await rm(outFile, { force: true }).catch(() => {});
        }
      },
    },
    {
      name: "open_target",
      title: "Open target",
      description: "Open a URL, local path, or app.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", minLength: 1 },
          control_pin: { type: "string" },
        },
        required: ["target"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Opening local target", "Local target opened", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_OPEN", config.state.allowOpen, args.control_pin, authContext);
        const rawTarget = String(args.target || "").trim();
        if (!rawTarget) throw new Error("target is required.");
        const isUrl = /^https?:\/\//i.test(rawTarget);
        const resolvedTarget = isUrl
          ? rawTarget
          : rawTarget.includes("/") || rawTarget.includes("\\") || rawTarget.startsWith(".") || rawTarget.startsWith("~")
          ? await config.resolveAllowedPath(rawTarget, { mustExist: true })
          : rawTarget;

        if (config.state.platform === "darwin") {
          await execFileAsync("open", [resolvedTarget], { timeout: 10000 });
        } else if (config.state.platform === "win32") {
          const openRes = await runPowerShell("$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:LOCAL_MCP_OPEN_TARGET", {
            config,
            timeoutMs: 10000,
            env: { LOCAL_MCP_OPEN_TARGET: resolvedTarget },
          });
          if (openRes.exitCode !== 0) {
            throw new Error(openRes.stderr.text || "Failed to open target.");
          }
        } else if (config.state.platform === "linux") {
          await openLinuxTarget(resolvedTarget);
        } else {
          await execFileAsync("xdg-open", [resolvedTarget], { timeout: 10000 });
        }
        const payload = { ok: true, target: resolvedTarget };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_applescript",
      title: "Run AppleScript",
      description: "Run AppleScript on macOS.",
      inputSchema: {
        type: "object",
        properties: {
          script: { type: "string", minLength: 1 },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
          control_pin: { type: "string" },
        },
        required: ["script"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running AppleScript", "AppleScript finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_APPLESCRIPT", config.state.allowAppleScript, args.control_pin, authContext);
        if (config.state.platform !== "darwin") {
          throw new Error("AppleScript automation is only supported on macOS.");
        }
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 60000);
        const lineArgs = String(args.script || "").split("\n").flatMap((line) => ["-e", line]);
        const out = await execFileAsync("osascript", lineArgs, {
          timeout: timeoutMs,
          maxBuffer: Math.max(config.state.maxCommandOutputChars * 4, 1024 * 1024),
        });
        const payload = {
          exitCode: 0,
          stdout: truncateText(out.stdout ?? "", config.state.maxCommandOutputChars),
          stderr: truncateText(out.stderr ?? "", config.state.maxCommandOutputChars),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_powershell",
      title: "Run PowerShell",
      description: "Run UTF-8 PowerShell (.ps1) on Windows. Use @'...'@ here-strings, & $exe @argList, -LiteralPath, and curl.exe.",
      inputSchema: {
        type: "object",
        properties: {
          script: { type: "string", minLength: 1 },
          cwd: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          control_pin: { type: "string" },
        },
        required: ["script"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running PowerShell", "PowerShell finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability(
          "ALLOW_SHELL + ALLOW_UNSAFE_SHELL",
          config.state.allowShell && config.state.allowUnsafeShell,
          args.control_pin,
          authContext
        );
        const workDir = args.cwd
          ? await config.resolveAllowedPath(args.cwd, { mustExist: true })
          : await config.resolveAllowedPath(config.state.allowedRoots[0] || ".", { mustExist: true });
        const payload = await runPowerShell(String(args.script || ""), {
          config,
          cwd: workDir,
          timeoutMs: args.timeoutMs,
        });
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
