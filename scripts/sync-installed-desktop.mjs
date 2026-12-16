import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyDesktopModuleGraph } from "./desktop-integrity.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function resolveDefaultInstalledAppDir({ platform = process.platform, env = process.env } = {}) {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Programs", "LocalMCP", "resources", "app");
  }
  if (platform === "darwin") {
    return "/Applications/LocalMCP.app/Contents/Resources/app";
  }
  return "";
}

function assertSafeTargetDir(targetAppDir) {
  const resolved = path.resolve(String(targetAppDir || ""));
  if (!resolved) {
    throw new Error("Target installed app directory could not be resolved.");
  }
  if (/\.local-mcp-stable/i.test(resolved)) {
    throw new Error(`Refusing to touch protected stable escape-hatch instance: ${resolved}`);
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`Installed desktop app directory does not exist: ${resolved}`);
  }
  if (!fs.existsSync(path.join(resolved, "package.json"))) {
    throw new Error(`Target directory does not look like a LocalMCP resources/app folder: ${resolved}`);
  }
  return resolved;
}

function copyDirectoryClean(srcDir, dstDir) {
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.cpSync(srcDir, dstDir, { recursive: true });
}

/**
 * Synchronize all runtime code from a repo/worktree into an installed desktop resources/app
 * directory, then run full module-graph & renderer-dist integrity verification on the target.
 */
export function syncInstalledDesktopApp({
  sourceRoot = ROOT_DIR,
  targetAppDir = resolveDefaultInstalledAppDir(),
  verifyOnly = false,
  skipSourceVerify = false,
} = {}) {
  const srcRoot = path.resolve(sourceRoot);
  const dstApp = assertSafeTargetDir(targetAppDir);

  if (verifyOnly) {
    const targetCheck = verifyDesktopModuleGraph(dstApp, {
      checkBootGuard: true,
      checkReleaseBuilders: false,
      checkRendererDist: true,
      throwOnError: true,
      label: "installed-desktop",
    });
    return {
      ok: true,
      mode: "verify-only",
      targetAppDir: dstApp,
      checkedFiles: targetCheck.checkedFiles.length,
    };
  }

  if (!skipSourceVerify) {
    verifyDesktopModuleGraph(srcRoot, {
      checkBootGuard: true,
      checkReleaseBuilders: false,
      checkRendererDist: true,
      throwOnError: true,
      label: "source-repo",
    });
  }

  const srcDesktopDir = path.join(srcRoot, "desktop");
  const dstDesktopDir = path.join(dstApp, "desktop");
  fs.mkdirSync(dstDesktopDir, { recursive: true });

  const syncedDesktopFiles = [];
  const srcDesktopFileNames = new Set();
  for (const ent of fs.readdirSync(srcDesktopDir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (!ent.name.endsWith(".cjs") && ent.name !== "win-uninstall-cleanup.ps1") continue;
    srcDesktopFileNames.add(ent.name);
    fs.copyFileSync(path.join(srcDesktopDir, ent.name), path.join(dstDesktopDir, ent.name));
    syncedDesktopFiles.push(`desktop/${ent.name}`);
  }

  const removedStaleDesktopFiles = [];
  for (const ent of fs.readdirSync(dstDesktopDir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (!ent.name.endsWith(".cjs")) continue;
    if (!srcDesktopFileNames.has(ent.name)) {
      fs.rmSync(path.join(dstDesktopDir, ent.name), { force: true });
      removedStaleDesktopFiles.push(`desktop/${ent.name}`);
    }
  }

  const srcRendererDist = path.join(srcDesktopDir, "renderer-dist");
  const dstRendererDist = path.join(dstDesktopDir, "renderer-dist");
  if (fs.existsSync(srcRendererDist)) {
    copyDirectoryClean(srcRendererDist, dstRendererDist);
  }

  const srcBackendDir = path.join(srcRoot, "src");
  const dstBackendDir = path.join(dstApp, "src");
  copyDirectoryClean(srcBackendDir, dstBackendDir);

  const srcSkillFile = path.join(srcRoot, "skills", "localmcp", "SKILL.md");
  const dstSkillFile = path.join(dstApp, "skills", "localmcp", "SKILL.md");
  if (fs.existsSync(srcSkillFile) && fs.existsSync(path.dirname(dstSkillFile))) {
    fs.copyFileSync(srcSkillFile, dstSkillFile);
  }

  const targetCheck = verifyDesktopModuleGraph(dstApp, {
    checkBootGuard: true,
    checkReleaseBuilders: false,
    checkRendererDist: true,
    throwOnError: true,
    label: "installed-desktop-post-sync",
  });

  return {
    ok: true,
    mode: "sync",
    sourceRoot: srcRoot,
    targetAppDir: dstApp,
    syncedDesktopFiles,
    removedStaleDesktopFiles,
    checkedFiles: targetCheck.checkedFiles.length,
  };
}

function restartInstalledDesktopApp(targetAppDir) {
  if (process.platform === "win32") {
    const exePath = path.resolve(targetAppDir, "..", "..", "LocalMCP.exe");
    if (!fs.existsSync(exePath)) {
      throw new Error(`LocalMCP.exe not found next to ${targetAppDir}`);
    }
    const taskName = `LocalMCP-SyncRelaunch-${Date.now()}`;
    const exeEscaped = exePath.replace(/'/g, "''");
    const psStop = [
      `$exe = '${exeEscaped}'`,
      `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -ieq $exe } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      `Start-Sleep -Milliseconds 1200`,
    ].join("; ");
    execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psStop],
      { stdio: "inherit", windowsHide: true }
    );
    const xmlEscape = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const userDomain = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : "";
    const currentUser = `${userDomain}${process.env.USERNAME || os.userInfo().username}`;
    const taskXml = [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      "  <Principals>",
      '    <Principal id="Author">',
      `      <UserId>${xmlEscape(currentUser)}</UserId>`,
      "      <LogonType>InteractiveToken</LogonType>",
      "      <RunLevel>LeastPrivilege</RunLevel>",
      "    </Principal>",
      "  </Principals>",
      "  <Settings>",
      "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
      "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
      "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
      "    <Priority>5</Priority>",
      "  </Settings>",
      '  <Actions Context="Author">',
      "    <Exec>",
      `      <Command>${xmlEscape(exePath)}</Command>`,
      "      <Arguments>--show-window --reconnect-once</Arguments>",
      "    </Exec>",
      "  </Actions>",
      "</Task>",
    ].join("\r\n");
    const xmlPath = path.join(os.tmpdir(), `${taskName}.xml`);
    fs.writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml, "utf16le")]));
    try {
      execFileSync("schtasks.exe", ["/Create", "/TN", taskName, "/XML", xmlPath, "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      execFileSync("schtasks.exe", ["/Run", "/TN", taskName], { stdio: "ignore", windowsHide: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    } finally {
      try {
        fs.rmSync(xmlPath, { force: true });
      } catch {}
      try {
        execFileSync("schtasks.exe", ["/Delete", "/TN", taskName, "/F"], { stdio: "ignore", windowsHide: true });
      } catch {}
    }
    return exePath;
  }
  if (process.platform === "darwin") {
    const appBundle = path.resolve(targetAppDir, "..", "..", "..");
    const procPattern = `${appBundle}/Contents/MacOS/LocalMCP`;
    try {
      execFileSync("pkill", ["-TERM", "-f", procPattern], { stdio: "ignore" });
    } catch {}
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 20; i += 1) {
      let alive = false;
      try {
        execFileSync("pgrep", ["-f", procPattern], { stdio: "ignore" });
        alive = true;
      } catch {}
      if (!alive) break;
      Atomics.wait(waitBuf, 0, 0, 400);
    }
    try {
      execFileSync("pgrep", ["-f", procPattern], { stdio: "ignore" });
      execFileSync("pkill", ["-KILL", "-f", procPattern], { stdio: "ignore" });
      Atomics.wait(waitBuf, 0, 0, 600);
    } catch {}
    execFileSync("open", ["-a", appBundle, "--args", "--show-window", "--reconnect-once"], { stdio: "ignore" });
    return appBundle;
  }
  throw new Error(`Unsupported restart platform: ${process.platform}`);
}

function parseCliArgs(argv) {
  const opts = {
    sourceRoot: ROOT_DIR,
    targetAppDir: resolveDefaultInstalledAppDir(),
    verifyOnly: false,
    restart: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--verify-only") opts.verifyOnly = true;
    else if (arg === "--restart") opts.restart = true;
    else if (arg === "--source" && argv[i + 1]) opts.sourceRoot = path.resolve(argv[++i]);
    else if (arg === "--target" && argv[i + 1]) opts.targetAppDir = path.resolve(argv[++i]);
  }
  return opts;
}

const isDirectCliEntry = (() => {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === selfPath) return true;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
})();

if (isDirectCliEntry) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const res = syncInstalledDesktopApp({
      sourceRoot: opts.sourceRoot,
      targetAppDir: opts.targetAppDir,
      verifyOnly: opts.verifyOnly,
    });
    if (opts.verifyOnly) {
      console.log(`[desktop:sync] VERIFIED OK (${res.checkedFiles} modules) at ${res.targetAppDir}`);
    } else {
      console.log(
        `[desktop:sync] SYNCED & VERIFIED OK (${res.syncedDesktopFiles.length} desktop files, ${res.checkedFiles} graph modules) -> ${res.targetAppDir}`
      );
      if (opts.restart) {
        const target = restartInstalledDesktopApp(res.targetAppDir);
        console.log(`[desktop:sync] Relaunched desktop app: ${target}`);
      }
    }
  } catch (err) {
    console.error(`[desktop:sync] FAILED: ${err?.message || err}`);
    process.exit(1);
  }
}
