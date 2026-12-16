import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { autoSyncMesh, compareMeshSemver, extractManagedSkillVersion } from "../../src/core/mesh.js";
import { createQuotaService } from "../../src/ui/engine-quota.js";
import { createSessionController } from "../../src/ui/sessions/controller.js";

test("mesh.js: compareMeshSemver and autoSyncMesh prevent older version from downgrading managed SKILL.md", () => {
  assert.ok(compareMeshSemver("0.3.0", "0.2.10") > 0);
  assert.ok(compareMeshSemver("0.2.10", "0.3.0") < 0);
  assert.equal(compareMeshSemver("0.2.10", "0.2.10"), 0);
  assert.ok(compareMeshSemver("0.3.0", "0.3.0-preview.1") > 0);
  assert.equal(extractManagedSkillVersion("> 同步快照：LocalMCP v0.3.1（权限、语言或版本更新时自动刷新）"), "0.3.1");

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-mesh-ver-"));
  try {
    fs.mkdirSync(path.join(tmpHome, ".codex"), { recursive: true });
    const newer = autoSyncMesh("", tmpHome, new Set(["codex"]), "zh", {
      version: "0.3.0",
      localPort: 20549,
      platform: process.platform,
    });
    assert.equal(newer.ok, true);
    assert.equal(newer.skippedDowngrade, undefined);

    const skillMdPath = path.join(tmpHome, ".agents", "skills", "localmcp-mesh", "SKILL.md");
    const v030Content = fs.readFileSync(skillMdPath, "utf8");
    assert.ok(v030Content.includes("LocalMCP v0.3.0"));

    // Older instance must not downgrade v0.3.0 to v0.2.10
    const older = autoSyncMesh("", tmpHome, new Set(["codex"]), "zh", {
      version: "0.2.10",
      localPort: 35039,
      platform: process.platform,
    });
    assert.equal(older.ok, true);
    assert.equal(older.skippedDowngrade, true);
    assert.equal(older.existingVersion, "0.3.0");
    assert.equal(older.currentVersion, "0.2.10");
    assert.equal(fs.readFileSync(skillMdPath, "utf8"), v030Content);

    // Same or newer version updates normally
    const upgrade = autoSyncMesh("", tmpHome, new Set(["codex"]), "zh", {
      version: "0.3.1",
      localPort: 20549,
      platform: process.platform,
    });
    assert.equal(upgrade.ok, true);
    assert.equal(upgrade.skippedDowngrade, undefined);
    assert.ok(fs.readFileSync(skillMdPath, "utf8").includes("LocalMCP v0.3.1"));

    // Explicit allowDowngrade still works when intentionally requested
    const forced = autoSyncMesh("", tmpHome, new Set(["codex"]), "zh", {
      version: "0.2.10",
      localPort: 20549,
      platform: process.platform,
      allowDowngrade: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.skippedDowngrade, undefined);
    assert.ok(fs.readFileSync(skillMdPath, "utf8").includes("LocalMCP v0.2.10"));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("engine-quota: shouldBackgroundRefresh suppresses idle ticks while on-demand getOverview still works", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-quota-idle-"));
  let allowBg = false;
  let probeCalls = 0;
  const svc = createQuotaService({
    homeDir: tmpHome,
    getProbes: () => {
      probeCalls += 1;
      return [];
    },
    refreshIntervalMs: 30,
    cacheTtlMs: 10,
    autoStart: true,
    shouldBackgroundRefresh: () => allowBg,
  });

  try {
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(probeCalls, 0, "idle background ticks must be skipped when shouldBackgroundRefresh returns false");

    const onDemand = await svc.getOverview({ forceRefresh: true });
    assert.ok(onDemand && Array.isArray(onDemand.engines));
    assert.equal(probeCalls, 1, "on-demand getOverview must still execute when idle");

    allowBg = true;
    await new Promise((r) => setTimeout(r, 95));
    assert.ok(probeCalls >= 2, "background ticks must resume once shouldBackgroundRefresh returns true");
  } finally {
    svc.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("sessions/controller: quota refresh does not cold-boot snapshot disk scan when UI is idle", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ctl-idle-"));
  let probeEngineCalls = 0;
  const fakeHub = {
    store: {
      listTasks: () => [],
      listRegistered: () => [],
      baseDir: path.join(tmpHome, "hub"),
    },
    events: { on() {}, off() {} },
    probeEngines: () => {
      probeEngineCalls += 1;
      return [];
    },
    acpManager: { listKnownSessions: () => [], hasSession: () => false },
  };
  const fakeConfig = {
    state: {
      allowedRoots: [tmpHome],
      disabledSessionEngines: [],
      allowAgents: true,
    },
  };

  const ctl = createSessionController({
    config: fakeConfig,
    agentHub: fakeHub,
    homeDir: tmpHome,
    dbPath: ":memory:",
    enableTurnIndexer: false,
    hasActiveConsumers: () => false,
  });

  try {
    // Seed one session in uiDb so quota lookup reads persisted usage without cold-booting a disk scan
    ctl.uiDb.upsertSessions([
      {
        id: "codex:seed-1",
        sessionId: "seed-1",
        engine: "codex",
        title: "Seed",
        cwd: tmpHome,
        status: "ready",
        mtimeMs: Date.now(),
        sourcePath: path.join(tmpHome, "seed.jsonl"),
        usage: { model: "gpt-5.3-codex", totalTokens: 100 },
      },
    ]);
    const overview = await ctl.getQuotaOverview({ forceRefresh: true });
    assert.ok(overview && Array.isArray(overview.engines));
    // Only quota's own probeEngines call should run, NOT snapshotStore.getSnapshot()!
    assert.equal(probeEngineCalls, 1);
  } finally {
    ctl.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
