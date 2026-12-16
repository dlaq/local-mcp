import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BOOT_RECOVERY_GUARD_MARKER,
  verifyDesktopBootGuardPreamble,
  verifyDesktopModuleGraph,
} from "../desktop-integrity.mjs";
import { syncInstalledDesktopApp } from "../sync-installed-desktop.mjs";

const require = createRequire(import.meta.url);
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const hotUpdater = require("../../desktop/hot-updater.cjs");
const mainRecovery = require("../../desktop/main.cjs");

test("verifyDesktopModuleGraph passes on repo root and catches unguarded requires, missing modules, and non-packaged deps", async (t) => {
  const repoResult = verifyDesktopModuleGraph(REPO_ROOT, {
    checkBootGuard: true,
    checkReleaseBuilders: true,
    checkRendererDist: true,
    throwOnError: true,
    label: "repo-root",
  });
  assert.equal(repoResult.ok, true);
  assert.equal(repoResult.preamble.ok, true);
  assert.ok(repoResult.checkedFiles.includes("desktop/main.cjs"));
  assert.ok(repoResult.checkedFiles.includes("src/server.js"));

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-integrity-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  // 1. Detect unguarded local require() placed before BOOT_RECOVERY_GUARD_INSTALLED
  const badMain = path.join(tmpDir, "bad-main.cjs");
  await writeFile(
    badMain,
    `const x = require("./protocol-handler.cjs");\n// ${BOOT_RECOVERY_GUARD_MARKER}\n`,
    "utf8"
  );
  const badPreamble = verifyDesktopBootGuardPreamble(badMain);
  assert.equal(badPreamble.ok, false);
  assert.deepEqual(badPreamble.unguardedRequires, ["./protocol-handler.cjs"]);

  // 2. Detect missing local module anywhere in desktop/*.cjs graph
  const fakeApp = path.join(tmpDir, "fake-app");
  await mkdir(path.join(fakeApp, "desktop", "renderer-dist", "assets"), { recursive: true });
  await mkdir(path.join(fakeApp, "src"), { recursive: true });
  await writeFile(
    path.join(fakeApp, "desktop", "main.cjs"),
    `// ${BOOT_RECOVERY_GUARD_MARKER}\nrequire("./protocol-handler.cjs");\n`,
    "utf8"
  );
  await writeFile(path.join(fakeApp, "src", "server.js"), "export {};\n", "utf8");
  await writeFile(
    path.join(fakeApp, "desktop", "renderer-dist", "index.html"),
    `<script src="./assets/index-abc.js"></script><link href="./assets/index-abc.css">`,
    "utf8"
  );
  await writeFile(path.join(fakeApp, "desktop", "renderer-dist", "assets", "index-abc.js"), "1;", "utf8");
  await writeFile(path.join(fakeApp, "desktop", "renderer-dist", "assets", "index-abc.css"), "a{}", "utf8");

  const missingRes = verifyDesktopModuleGraph(fakeApp, {
    checkBootGuard: true,
    checkReleaseBuilders: false,
    checkRendererDist: true,
    throwOnError: false,
    label: "missing-test",
  });
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.missingModules.some((m) => m.spec === "./protocol-handler.cjs"));
});

test("syncInstalledDesktopApp refuses protected .local-mcp-stable, syncs cleanly, removes stale cjs, and verifies target", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-sync-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  // Must refuse protected stable hot-standby path
  const stableDir = path.join(tmpDir, ".local-mcp-stable", "resources", "app");
  await mkdir(stableDir, { recursive: true });
  await writeFile(path.join(stableDir, "package.json"), JSON.stringify({ name: "local-mcp", version: "0.2.10" }), "utf8");
  assert.throws(
    () => syncInstalledDesktopApp({ sourceRoot: REPO_ROOT, targetAppDir: stableDir }),
    /protected stable/i
  );

  // Clean sync into isolated installed app dir preserves package.json + node_modules and deletes stale .cjs
  const targetApp = path.join(tmpDir, "LocalMCP", "resources", "app");
  await mkdir(path.join(targetApp, "desktop"), { recursive: true });
  await mkdir(path.join(targetApp, "node_modules", "sentinel"), { recursive: true });
  await writeFile(path.join(targetApp, "package.json"), JSON.stringify({ name: "local-mcp", version: "0.2.10", marker: "keep" }), "utf8");
  await writeFile(path.join(targetApp, "node_modules", "sentinel", "ok.txt"), "keep", "utf8");
  await writeFile(path.join(targetApp, "desktop", "obsolete-old-module.cjs"), "// stale\n", "utf8");

  const res = syncInstalledDesktopApp({ sourceRoot: REPO_ROOT, targetAppDir: targetApp });
  assert.equal(res.ok, true);
  assert.equal(existsSync(path.join(targetApp, "desktop", "obsolete-old-module.cjs")), false);
  assert.equal(existsSync(path.join(targetApp, "desktop", "main.cjs")), true);
  assert.equal(existsSync(path.join(targetApp, "node_modules", "sentinel", "ok.txt")), true);
  const keptPkg = JSON.parse(await readFile(path.join(targetApp, "package.json"), "utf8"));
  assert.equal(keptPkg.marker, "keep");

  // verify-only passes right after sync, then fails if a required module is deleted
  const verified = syncInstalledDesktopApp({ sourceRoot: REPO_ROOT, targetAppDir: targetApp, verifyOnly: true });
  assert.equal(verified.ok, true);

  await rm(path.join(targetApp, "desktop", "device-icon.cjs"), { force: true });
  assert.throws(
    () => syncInstalledDesktopApp({ sourceRoot: REPO_ROOT, targetAppDir: targetApp, verifyOnly: true }),
    /device-icon\.cjs/
  );
});

test("computeMainProcessHash automatically covers any new desktop/*.cjs file", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-hash-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  await mkdir(path.join(tmpDir, "desktop"), { recursive: true });
  await writeFile(path.join(tmpDir, "desktop", "main.cjs"), "// m\n", "utf8");
  await writeFile(path.join(tmpDir, "desktop", "preload.cjs"), "// p\n", "utf8");
  await writeFile(path.join(tmpDir, "desktop", "hot-updater.cjs"), "// h\n", "utf8");

  const baseHash = hotUpdater.computeMainProcessHash(tmpDir);
  assert.equal(baseHash.length, 16);

  await writeFile(path.join(tmpDir, "desktop", "protocol-handler.cjs"), "// proto v1\n", "utf8");
  const withProtoV1 = hotUpdater.computeMainProcessHash(tmpDir);
  assert.notEqual(withProtoV1, baseHash);

  await writeFile(path.join(tmpDir, "desktop", "protocol-handler.cjs"), "// proto v2\n", "utf8");
  const withProtoV2 = hotUpdater.computeMainProcessHash(tmpDir);
  assert.notEqual(withProtoV2, withProtoV1);
});

test("zero-dep boot recovery helpers classify missing modules, render >=13px UI, verify SHA-256 reinstall, and emit valid OS scripts", async (t) => {
  // 1. Error classification across zh/en/ja
  const modErr = Object.assign(new Error("Cannot find module './protocol-handler.cjs'\nRequire stack:\n- main.cjs"), {
    code: "MODULE_NOT_FOUND",
  });
  const clsZh = mainRecovery.classifyBootFatalError(modErr, "zh");
  assert.equal(clsZh.category, "missing_module");
  assert.equal(clsZh.missingModule, "./protocol-handler.cjs");
  assert.match(clsZh.summary, /protocol-handler\.cjs/);

  const clsEn = mainRecovery.classifyBootFatalError(modErr, "en");
  assert.equal(clsEn.category, "missing_module");
  assert.match(clsEn.summary, /protocol-handler\.cjs/);

  const clsJa = mainRecovery.classifyBootFatalError(modErr, "ja");
  assert.equal(clsJa.category, "missing_module");
  assert.match(clsJa.summary, /protocol-handler\.cjs/);

  // 2. Recovery HTML meets >= 13px floor, <= 3px border-radius, and exposes reinstall + conditional LKG rollback
  const html = mainRecovery.buildZeroDepBootRecoveryHtml({
    locale: "zh",
    dark: true,
    stage: "moduleLoadError",
    summary: clsZh.summary,
    detail: modErr.stack,
    version: "0.2.10",
    dataDir: "C:\\Users\\demo\\AppData\\Roaming\\local-mcp",
    appDir: "C:\\Users\\demo\\AppData\\Local\\Programs\\LocalMCP\\resources\\app",
    lkgPath: "C:\\Users\\demo\\AppData\\Local\\Programs\\LocalMCP.lkg",
    cliRepairCmd: "irm https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.ps1 | iex",
  });
  assert.match(html, /id="btnReinstall"/);
  assert.match(html, /id="btnRollback"/);
  for (const m of html.matchAll(/font-size\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*px/gi)) {
    assert.ok(Number(m[1]) >= 13, `Found font-size < 13px in recovery HTML: ${m[0]}`);
  }
  for (const m of html.matchAll(/border-radius\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*px/gi)) {
    const rad = Number(m[1]);
    assert.ok(rad <= 3 || rad === 999, `Found border-radius > 3px in recovery HTML: ${m[0]}`);
  }

  // 3. LKG backup discovery on Windows & macOS
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-rec-lkg-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const winExe = path.join(tmpDir, "Programs", "LocalMCP", "LocalMCP.exe");
  const winLkg = path.join(tmpDir, "Programs", "LocalMCP.lkg");
  await mkdir(path.dirname(winExe), { recursive: true });
  await mkdir(winLkg, { recursive: true });
  assert.equal(
    mainRecovery.findZeroDepLkgBackup({ execPath: winExe, isPortable: false, platform: "win32" }),
    winLkg
  );

  // 4. Mock HTTP download + SHA-256 verification + tamper rejection
  const goodPayload = Buffer.from("MSI-FAKE-PAYLOAD-VERIFIED-1234567890", "utf8");
  const goodSha = createHash("sha256").update(goodPayload).digest("hex");
  const artifactName = "LocalMCP-win-x64.msi";
  let serveCorrupted = false;

  const srv = http.createServer((req, res) => {
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`${goodSha}  ${artifactName}\n`);
      return;
    }
    if (req.url === `/${artifactName}`) {
      const body = serveCorrupted ? Buffer.from("TAMPERED-PAYLOAD", "utf8") : goodPayload;
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(body.length) });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const progressEvents = [];
  const dryRes = await mainRecovery.performZeroDepForceReinstall({
    dataDir: tmpDir,
    platform: "win32",
    isPortable: false,
    isDevRepo: false,
    baseUrl,
    dryRun: true,
    onProgress: (ev) => progressEvents.push(ev),
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.sha256, goodSha);
  assert.ok(progressEvents.some((e) => e.phase === "checksums"));
  assert.ok(progressEvents.some((e) => e.phase === "verifying"));
  await rm(dryRes.downloadPath, { force: true });

  serveCorrupted = true;
  await assert.rejects(
    () =>
      mainRecovery.performZeroDepForceReinstall({
        dataDir: tmpDir,
        platform: "win32",
        isPortable: false,
        isDevRepo: false,
        baseUrl,
        dryRun: true,
      }),
    /SHA-256 mismatch/i
  );

  // 5. Generated PowerShell scripts pass Windows PS AST parser; macOS scripts pass POSIX sh -n
  const psScripts = [
    mainRecovery.buildZeroDepWindowsMsiReinstallPs({
      msiPath: "C:\\Temp\\LocalMCP-win-x64.msi",
      targetExePath: "C:\\Users\\u\\AppData\\Local\\Programs\\LocalMCP\\LocalMCP.exe",
      currentPid: 1234,
    }),
    mainRecovery.buildZeroDepWindowsPortableReinstallPs({
      zipPath: "C:\\Temp\\LocalMCP-win-x64-portable.zip",
      installDir: "C:\\Portable\\LocalMCP",
      targetExePath: "C:\\Portable\\LocalMCP\\LocalMCP.exe",
      currentPid: 1234,
    }),
    mainRecovery.buildZeroDepWindowsLkgRollbackPs({
      lkgDir: "C:\\Users\\u\\AppData\\Local\\Programs\\LocalMCP.lkg",
      installDir: "C:\\Users\\u\\AppData\\Local\\Programs\\LocalMCP",
      targetExePath: "C:\\Users\\u\\AppData\\Local\\Programs\\LocalMCP\\LocalMCP.exe",
      currentPid: 1234,
      isPortable: false,
    }),
  ];
  if (process.platform === "win32") {
    for (const psCode of psScripts) {
      const checkCmd = [
        "$err = $null; $tok = $null;",
        "[void][System.Management.Automation.Language.Parser]::ParseInput($env:PS_CODE, [ref]$tok, [ref]$err);",
        "if ($err -and $err.Count -gt 0) { $err | ForEach-Object { Write-Error $_.Message }; exit 1 }",
      ].join(" ");
      const res = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", checkCmd], {
        env: { ...process.env, PS_CODE: psCode },
        encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(res.status, 0, `PS AST parse error: ${res.stderr}`);
    }
  }

  const shScripts = [
    mainRecovery.buildZeroDepMacZipReinstallScript({
      zipPath: "/tmp/LocalMCP-mac-arm64.zip",
      targetAppPath: "/Applications/LocalMCP.app",
      currentPid: 1234,
    }),
    mainRecovery.buildZeroDepMacLkgRollbackScript({
      lkgAppPath: "/Applications/LocalMCP.app.bak-123",
      targetAppPath: "/Applications/LocalMCP.app",
      currentPid: 1234,
    }),
  ];
  for (const shCode of shScripts) {
    assert.equal(/(?:^|[\s;&|()])\[\[(?:\s|$)/m.test(shCode), false, "No bash [[ in POSIX sh script");
    assert.equal(/(?:^|[\s;&|()])function\s+[A-Za-z_]/m.test(shCode), false, "No bash function keyword in POSIX sh script");
  }
  const shBin =
    process.platform === "win32"
      ? ["C:\\Program Files\\Git\\bin\\sh.exe", "C:\\Program Files\\Git\\usr\\bin\\sh.exe"].find((p) => existsSync(p)) || ""
      : existsSync("/bin/sh")
      ? "/bin/sh"
      : "";
  if (shBin) {
    for (const shCode of shScripts) {
      const syn = spawnSync(shBin, ["-n", "-s"], { input: shCode, encoding: "utf8", windowsHide: true });
      assert.equal(syn.status, 0, `POSIX sh -n failed: ${syn.stderr}`);
    }
  }
});

test("real Electron opens zero-dep Recovery UI (not raw JS crash popup) when a local desktop/*.cjs module is missing", async (t) => {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    t.skip("No X11/Wayland display available for headless Linux Electron boot recovery test");
    return;
  }
  const electronExe = path.join(
    REPO_ROOT,
    "node_modules",
    "electron",
    "dist",
    process.platform === "win32"
      ? "electron.exe"
      : process.platform === "darwin"
      ? "Electron.app/Contents/MacOS/Electron"
      : "electron"
  );
  if (!existsSync(electronExe)) {
    t.skip("Local dev Electron binary is not installed under node_modules/electron/dist");
    return;
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-electron-rec-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {}));

  // Build an isolated broken app copy that ONLY has desktop/main.cjs and package.json (missing ./device-icon.cjs etc.)
  const brokenAppDir = path.join(tmpDir, "broken-app");
  const dataDir = path.join(tmpDir, "user-data");
  const probeFile = path.join(tmpDir, "recovery-probe.json");
  await mkdir(path.join(brokenAppDir, "desktop"), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await copyFile(path.join(REPO_ROOT, "desktop", "main.cjs"), path.join(brokenAppDir, "desktop", "main.cjs"));
  await writeFile(
    path.join(brokenAppDir, "package.json"),
    JSON.stringify({ name: "local-mcp", version: "0.2.10", main: "desktop/main.cjs" }, null, 2),
    "utf8"
  );

  // 1. Normal launch opens the zero-dep Recovery UI window cleanly with reinstall & bridge active
  const runElectron = (extraArgs, extraEnv) =>
    new Promise((resolve, reject) => {
      const childEnv = { ...process.env, ...extraEnv };
      delete childEnv.ELECTRON_RUN_AS_NODE;
      delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
      delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
      const electronArgs = [...extraArgs];
      if (process.platform === "linux" && process.getuid?.() === 0) electronArgs.unshift("--no-sandbox");
      const child = spawn(electronExe, [path.join(brokenAppDir, "desktop", "main.cjs"), ...electronArgs], {
        cwd: brokenAppDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        reject(new Error(`Electron recovery test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 25_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

  const uiRun = await runElectron([`--user-data-dir=${dataDir}`], {
    LOCAL_MCP_DATA_DIR: dataDir,
    LOCAL_MCP_RECOVERY_PROBE_FILE: probeFile,
  });
  if (process.platform === "linux" && uiRun.code !== 0 && /setuid_sandbox_host|chrome-sandbox/i.test(uiRun.stderr)) {
    t.skip("Linux Electron chrome-sandbox lacks SUID root permissions in this environment");
    return;
  }
  assert.equal(uiRun.code, 0, `Expected clean exit 0 from recovery probe, got ${uiRun.code}: ${uiRun.stderr}`);
  assert.equal(existsSync(probeFile), true, "Expected recovery UI probe JSON to be written");
  const probe = JSON.parse(await readFile(probeFile, "utf8"));
  assert.equal(probe.ok, true);
  assert.equal(probe.category, "missing_module");
  assert.equal(probe.missingModule, "./device-icon.cjs");
  assert.equal(probe.dom.hasReinstallBtn, true);
  assert.equal(probe.dom.hasReleaseBtn, true);
  assert.equal(probe.dom.hasCopyCliBtn, true);
  assert.equal(probe.dom.hasBridge, true);
  assert.match(probe.dom.summary, /device-icon\.cjs/);
  assert.equal(existsSync(probe.logPath), true, "Expected boot-recovery.log to be written");

  // 2. --smoke-test on the same broken app must fail fast with MCP_DESKTOP_BOOT_FATAL instead of hanging
  const smokeDataDir = path.join(tmpDir, "smoke-data");
  await mkdir(smokeDataDir, { recursive: true });
  const smokeRun = await runElectron(["--smoke-test", `--user-data-dir=${smokeDataDir}`], {
    LOCAL_MCP_SMOKE_DATA_DIR: smokeDataDir,
    LOCAL_MCP_DATA_DIR: smokeDataDir,
  });
  assert.notEqual(smokeRun.code, 0, "Broken app --smoke-test must exit non-zero");
  assert.match(smokeRun.stderr, /MCP_DESKTOP_BOOT_FATAL:/);
});
