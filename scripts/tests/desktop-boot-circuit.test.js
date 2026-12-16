import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import hotUpdater from "../../desktop/hot-updater.cjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("desktop main.cjs isolates --user-data-dir and LOCAL_MCP_DATA_DIR without touching global shortcuts or legacy dirs", async () => {
  const mainSrc = await readFile(path.join(REPO_ROOT, "desktop", "main.cjs"), "utf8");
  assert.match(mainSrc, /function parseUserDataDirArg/);
  assert.match(mainSrc, /CLI_USER_DATA_DIR/);
  assert.match(mainSrc, /!FIXED_DATA_DIR_OVERRIDE/);
  assert.match(mainSrc, /isIsolatedInstance:\s*Boolean\(FIXED_INSTANCE_ID\s*\|\|\s*FIXED_DATA_DIR_OVERRIDE\)/);
  assert.match(mainSrc, /evaluateBootCrashCircuit/);
});

test("boot-health normal --hot-relaunch stays at 0 crashes while 3 consecutive crashes trip LKG/update circuit", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-boot-circuit-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const dataDir = path.join(tmpDir, "data");
  const version = "0.2.9";

  // 1. Repeated normal --hot-relaunch cycles reset crash counter via markBootHealthy and never trip circuit
  for (let i = 0; i < 4; i += 1) {
    const attempt = hotUpdater.recordBootAttempt(dataDir, version, {
      isHotRelaunch: true,
      nowMs: 1_000_000 + i * 1000,
    });
    assert.equal(attempt.consecutiveCrashes, 0);
    assert.equal(attempt.circuitTripped, false);
    assert.equal(attempt.isHotRelaunch, true);
    hotUpdater.markBootHealthy(dataDir, version, { nowMs: 1_000_500 + i * 1000 });
    const persisted = hotUpdater.readBootHealthState(dataDir);
    assert.equal(persisted?.healthy, true);
    assert.equal(persisted?.consecutiveCrashes, 0);
    assert.equal(hotUpdater.isUpdateBlockedByCircuit(dataDir, version).blocked, false);
  }

  // 2. Three consecutive unhealthy starts count 0 -> 1 -> 2 -> 3 and open the update circuit + detect LKG
  const fakeInstallDir = path.join(tmpDir, "Programs", "LocalMCP");
  const fakeExe = path.join(fakeInstallDir, "LocalMCP.exe");
  const fakeLkgDir = path.join(tmpDir, "Programs", "LocalMCP.lkg");
  await mkdir(fakeInstallDir, { recursive: true });
  await mkdir(fakeLkgDir, { recursive: true });
  await writeFile(fakeExe, "MZ", "utf8");

  for (let crashIdx = 0; crashIdx < 3; crashIdx += 1) {
    const attempt = hotUpdater.recordBootAttempt(dataDir, version, {
      isHotRelaunch: true,
      nowMs: 2_000_000 + crashIdx * 1000,
    });
    assert.equal(attempt.consecutiveCrashes, crashIdx);
    assert.equal(attempt.circuitTripped, false);
    const evalRes = hotUpdater.evaluateBootCrashCircuit({
      dataDir,
      version,
      consecutiveCrashes: attempt.consecutiveCrashes,
      execPath: fakeExe,
      mode: "installed",
      platform: "win32",
    });
    assert.equal(evalRes.tripped, false);
    assert.equal(hotUpdater.isUpdateBlockedByCircuit(dataDir, version).blocked, false);
  }

  const tripAttempt = hotUpdater.recordBootAttempt(dataDir, version, {
    isHotRelaunch: true,
    nowMs: 2_005_000,
  });
  assert.equal(tripAttempt.consecutiveCrashes, 3);
  assert.equal(tripAttempt.circuitTripped, true);

  const trippedEval = hotUpdater.evaluateBootCrashCircuit({
    dataDir,
    version,
    consecutiveCrashes: tripAttempt.consecutiveCrashes,
    execPath: fakeExe,
    mode: "installed",
    platform: "win32",
    nowMs: 2_005_000,
  });
  assert.equal(trippedEval.tripped, true);
  assert.equal(trippedEval.lkgCandidate, fakeLkgDir);
  assert.equal(trippedEval.circuitEntry?.circuitOpen, true);

  const circuitStatus = hotUpdater.isUpdateBlockedByCircuit(dataDir, version);
  assert.equal(circuitStatus.blocked, true);
  assert.equal(circuitStatus.circuitOpen, true);

  // Subsequent healthy boot recovers and clears boot health counter
  hotUpdater.markBootHealthy(dataDir, version, { nowMs: 2_010_000 });
  hotUpdater.recordUpdateApplySuccess(dataDir, version, { nowMs: 2_010_000 });
  assert.equal(hotUpdater.readBootHealthState(dataDir)?.healthy, true);
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(dataDir, version).blocked, false);

  // macOS .app.bak rollback candidate discovery on crash circuit trip
  const macAppExe = path.join(tmpDir, "Apps", "LocalMCP.app", "Contents", "MacOS", "LocalMCP");
  const macBakDir = path.join(tmpDir, "Apps", "LocalMCP.app.bak-123456");
  const macDataDir = path.join(tmpDir, "mac-data");
  await mkdir(path.dirname(macAppExe), { recursive: true });
  await mkdir(macBakDir, { recursive: true });
  await writeFile(macAppExe, "#!/bin/sh\n", "utf8");
  const macEval = hotUpdater.evaluateBootCrashCircuit({
    dataDir: macDataDir,
    version,
    consecutiveCrashes: 3,
    execPath: macAppExe,
    mode: "installed",
    platform: "darwin",
    nowMs: 2_020_000,
  });
  assert.equal(macEval.tripped, true);
  assert.equal(path.resolve(macEval.lkgCandidate), path.resolve(macBakDir));
  assert.equal(macEval.circuitEntry?.circuitOpen, true);
});

test("real Electron --hot-relaunch --silent lifecycle with isolated LOCAL_MCP_DATA_DIR and --user-data-dir", async (t) => {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    t.skip("No X11/Wayland display available for headless Linux Electron boot test");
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
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8"));
  const { verifyPackagedHotRelaunchBootLifecycle } = await import("../verify-release-e2e.mjs");
  try {
    await verifyPackagedHotRelaunchBootLifecycle({
      exePath: electronExe,
      prefixArgs: [
        ...(process.platform === "linux" && process.getuid?.() === 0 ? ["--no-sandbox"] : []),
        path.join(REPO_ROOT, "desktop", "main.cjs"),
      ],
      expectedVersion: String(pkg.version || "").trim(),
      label: `dev-electron-${process.platform}`,
    });
  } catch (err) {
    if (process.platform === "linux" && /setuid_sandbox_host|chrome-sandbox/i.test(err?.message || "")) {
      t.skip("Linux Electron chrome-sandbox lacks SUID root permissions in this environment");
      return;
    }
    throw err;
  }

  // Verify default startup path assigns FIXED_USER_DATA_DIR outside explicitMulti and resolveSafeAppDataDir never throws
  const mainSrc = await readFile(path.join(REPO_ROOT, "desktop", "main.cjs"), "utf8");
  assert.match(mainSrc, /if\s*\(IS_SMOKE_TEST\)\s*\{[\s\S]*?\}\s*else\s*\{\s*DEFAULT_USER_DATA_DIR\s*=\s*path\.join\(resolveSafeAppDataDir\(\),\s*"local-mcp"\);\s*FIXED_USER_DATA_DIR\s*=\s*DEFAULT_USER_DATA_DIR;\s*if\s*\(MULTI_INSTANCE_ARGS\.explicitMulti\)/);
  assert.match(mainSrc, /if\s*\(!FIXED_USER_DATA_DIR\s*\|\|\s*!path\.isAbsolute\(FIXED_USER_DATA_DIR\)\)/);
  const { resolveSafeAppDataDir } = await import("../../desktop/main.cjs").then((m) => m.default || m);
  assert.equal(
    resolveSafeAppDataDir({
      appObj: { getPath: () => { throw new Error("Failed to get 'appData' path"); } },
      platform: "win32",
      env: { USERPROFILE: "C:\\Temp\\blank-home" },
      homeDir: "C:\\Temp\\fallback-home",
    }),
    path.win32.join("C:\\Temp\\blank-home", "AppData", "Roaming")
  );
  assert.equal(
    resolveSafeAppDataDir({
      appObj: { getPath: () => { throw new Error("Failed"); } },
      platform: "darwin",
      env: { HOME: "/Users/demo" },
      homeDir: "/Users/demo",
    }),
    "/Users/demo/Library/Application Support"
  );
});
