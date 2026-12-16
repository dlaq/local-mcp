import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  findExecutableOnPath,
  withExecutableLookupCache,
} from "../../src/agents/availability.js";
import {
  discoverLocalSkills,
  extractSkillDescription,
  invalidateDiscoveryCache,
} from "../../src/core/context-discovery.js";
import {
  clearAllViewCaches,
  clearLogsCache,
  compactLibrarySnapshot,
  fetchLibrarySWR,
  fetchQuotasSWR,
  getCachedLibrary,
  getCachedLogs,
  getCachedQuotas,
  hydrateLibrarySnapshot,
  setCachedLibrary,
  setCachedLogs,
} from "../../desktop/renderer-src/lib/view-cache.js";

const require = createRequire(import.meta.url);
const { RuntimeManager } = require("../../desktop/runtime-manager.cjs");
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function createMockStorage() {
  const map = new Map();
  let setCount = 0;
  return {
    get setCount() {
      return setCount;
    },
    resetCount() {
      setCount = 0;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      setCount += 1;
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
  };
}

test("withExecutableLookupCache matches uncached findExecutableOnPath and does not leak stale state", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-exec-batch-"));
  try {
    const fakeEnv = { PATH: tmpDir };
    const ext = process.platform === "win32" ? ".cmd" : "";
    const binName = `lmcp-probe-test-bin${ext}`;

    const before = withExecutableLookupCache(() => findExecutableOnPath(["lmcp-probe-test-bin"], { env: fakeEnv }));
    assert.equal(before, "");

    writeFileSync(path.join(tmpDir, binName), "@echo off\n", "utf8");

    const after = withExecutableLookupCache(() => findExecutableOnPath(["lmcp-probe-test-bin"], { env: fakeEnv }));
    assert.equal(path.basename(after).toLowerCase(), binName.toLowerCase());
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("discoverLocalSkills head-reads frontmatter including >4KB fallback and invalidates on disk edits", () => {
  const fakeHome = mkdtempSync(path.join(os.tmpdir(), "lmcp-skill-head-"));
  try {
    invalidateDiscoveryCache();
    const skillsRoot = path.join(fakeHome, ".agents", "skills");
    const shortDir = path.join(skillsRoot, "short-skill");
    const longFmDir = path.join(skillsRoot, "long-frontmatter-skill");
    mkdirSync(shortDir, { recursive: true });
    mkdirSync(longFmDir, { recursive: true });

    writeFileSync(
      path.join(shortDir, "SKILL.md"),
      `---\nname: short-skill\ndescription: Fast head read test\n---\n\n${"Body line.\n".repeat(1200)}`,
      "utf8"
    );

    const longPad = "x".repeat(4600);
    const longMd = `---\nname: long-frontmatter-skill\npad: "${longPad}"\ndescription: Parsed past 4KB boundary\n---\n\n# Body\n`;
    writeFileSync(path.join(longFmDir, "SKILL.md"), longMd, "utf8");

    const first = discoverLocalSkills({ homedir: fakeHome, useCache: true });
    const shortItem = first.skills.find((s) => s.name === "short-skill");
    const longItem = first.skills.find((s) => s.name === "long-frontmatter-skill");
    assert.equal(shortItem?.description, "Fast head read test");
    assert.equal(longItem?.description, extractSkillDescription(longMd));

    // Cached second call returns identical result
    const cached = discoverLocalSkills({ homedir: fakeHome, useCache: true });
    assert.equal(cached.skills.length, 2);

    // Adding a new skill updates directory mtime and invalidates cache
    const addedDir = path.join(skillsRoot, "added-skill");
    mkdirSync(addedDir, { recursive: true });
    writeFileSync(path.join(addedDir, "SKILL.md"), "---\nname: added-skill\ndescription: Newly added\n---\n", "utf8");
    const refreshed = discoverLocalSkills({ homedir: fakeHome, useCache: true });
    assert.equal(refreshed.skills.length, 3);
    assert.equal(refreshed.skills.find((s) => s.name === "added-skill")?.description, "Newly added");
  } finally {
    invalidateDiscoveryCache();
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("RuntimeManager.discoverLocalTools caches, deduplicates in-flight calls, and bypasses on force:true", async () => {
  const fakeHome = mkdtempSync(path.join(os.tmpdir(), "lmcp-rt-cache-home-"));
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-rt-cache-data-"));
  const manager = new RuntimeManager(REPO_ROOT, { dataDir, homedir: fakeHome });
  try {
    const s1 = path.join(fakeHome, ".agents", "skills", "alpha-skill");
    mkdirSync(s1, { recursive: true });
    writeFileSync(path.join(s1, "SKILL.md"), "---\nname: alpha-skill\ndescription: Alpha\n---\n", "utf8");

    let internalCalls = 0;
    const origInternal = manager._discoverLocalToolsInternal.bind(manager);
    manager._discoverLocalToolsInternal = async (...args) => {
      internalCalls += 1;
      return await origInternal(...args);
    };

    // Concurrent calls must deduplicate into a single scan
    const [r1, r2] = await Promise.all([
      manager.discoverLocalTools({ autoSync: false, homedir: fakeHome }),
      manager.discoverLocalTools({ autoSync: false, homedir: fakeHome }),
    ]);
    assert.equal(internalCalls, 1);
    assert.equal(r1.skills.length, 1);
    assert.equal(r2.skills.length, 1);

    // Immediate subsequent call hits TTL + mtime cache without re-running internal scan
    const r3 = await manager.discoverLocalTools({ autoSync: false, homedir: fakeHome });
    assert.equal(internalCalls, 1);
    assert.equal(r3.skills.length, 1);

    // Explicit force:true bypasses cache and rescans
    const r4 = await manager.discoverLocalTools({ autoSync: false, homedir: fakeHome, force: true });
    assert.equal(internalCalls, 2);
    assert.equal(r4.skills.length, 1);

    // readLogsPage caches unchanged file and invalidates on append / clearLog
    mkdirSync(manager.auditDir, { recursive: true });
    const auditFile = path.join(manager.auditDir, "actions.jsonl");
    writeFileSync(
      auditFile,
      `${JSON.stringify({ time: "2026-12-16T00:00:00Z", tool: "read_file", ok: true, durationMs: 3 })}\n`,
      "utf8"
    );
    const l1 = manager.readLogsPage("audit", 300);
    const l2 = manager.readLogsPage("audit", 300);
    assert.equal(l1, l2, "unchanged log file should return cached page object");
    assert.equal(l1.totalCount, 1);

    appendFileSync(
      auditFile,
      `${JSON.stringify({ time: "2026-12-16T00:00:01Z", tool: "edit_file", ok: true, durationMs: 5 })}\n`,
      "utf8"
    );
    const l3 = manager.readLogsPage("audit", 300);
    assert.equal(l3.totalCount, 2);

    await manager.clearLog("audit");
    const l4 = manager.readLogsPage("audit", 300);
    assert.equal(l4.totalCount, 0);
  } finally {
    await manager.dispose();
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("view-cache compacts/hydrates SWR snapshots, deduplicates localStorage writes, and coalesces concurrent fetches", async () => {
  const storage = createMockStorage();
  clearAllViewCaches({ storage });

  const mockSkill = {
    name: "demo-skill",
    description: "Demo desc",
    path: "/tmp/demo/SKILL.md",
    dirPath: "/tmp/demo",
    exposed: true,
    pinned: false,
  };
  const mockLib = {
    installed: true,
    autoInjectMesh: true,
    disabledSkills: [],
    pinnedSkills: [],
    maxPinnedSkills: 10,
    disabledSessionEngines: [],
    activeDirectory: { id: "codex", label: "Codex", path: "/tmp/.codex/skills", skillCount: 1 },
    directories: [{ id: "codex", label: "Codex", path: "/tmp/.codex/skills", skillCount: 1, skills: [mockSkill] }],
    skills: [mockSkill],
    skillPacks: [{ id: "calendar", skillName: "localmcp-calendar", installed: false }],
    catalogRows: [
      { id: "codex", engine: "codex", label: "Codex", status: "primary", isPrimary: true, skillCount: 1, dirSkills: [mockSkill] },
    ],
  };

  // Compact omits duplicated dirSkills and hydrate restores it
  const compact = compactLibrarySnapshot(mockLib, "zh");
  assert.equal("dirSkills" in compact.data.catalogRows[0], false);
  const hydrated = hydrateLibrarySnapshot(compact);
  assert.equal(hydrated.catalogRows[0].dirSkills.length, 1);
  assert.equal(hydrated.catalogRows[0].dirSkills[0].name, "demo-skill");

  // Fingerprint dedup: repeated identical writes trigger only 1 setItem
  setCachedLibrary(mockLib, { locale: "zh", storage });
  assert.equal(storage.setCount, 1);
  setCachedLibrary(mockLib, { locale: "zh", storage });
  assert.equal(storage.setCount, 1);

  // Cold-restart simulation: clear memory only by resetting module via clearAllViewCaches on a dummy storage, then hydrate from real storage
  clearAllViewCaches({ storage: null });
  const restored = getCachedLibrary({ storage });
  assert.ok(restored);
  assert.equal(restored.skills[0].name, "demo-skill");
  assert.equal(restored.catalogRows[0].dirSkills[0].name, "demo-skill");

  // Concurrent fetchLibrarySWR coalesces into 1 IPC invoke
  let invokeCount = 0;
  let resolveReq;
  const fakeApi = {
    invoke: (action, payload) => {
      invokeCount += 1;
      if (action === "discoverLocalTools") {
        return new Promise((resolve) => {
          resolveReq = () => resolve({ ...mockLib, _payload: payload });
        });
      }
      if (action === "getAgentQuotas") {
        return Promise.resolve({ ok: true, generatedAt: "2026-12-16T00:00:00Z", engines: [{ engine: "codex" }] });
      }
      return Promise.resolve({});
    },
  };

  const p1 = fetchLibrarySWR(fakeApi, { force: false, autoSync: false, locale: "zh", storage });
  const p2 = fetchLibrarySWR(fakeApi, { force: false, autoSync: false, locale: "zh", storage });
  assert.equal(invokeCount, 1);
  resolveReq();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.skills.length, 1);
  assert.equal(res2.skills.length, 1);

  // Fresh memory hit skips IPC entirely
  await fetchLibrarySWR(fakeApi, { force: false, autoSync: false, locale: "zh", storage });
  assert.equal(invokeCount, 1);

  // Explicit force:true triggers fresh IPC with force:true
  const forcedPromise = fetchLibrarySWR(fakeApi, { force: true, autoSync: true, locale: "zh", storage });
  assert.equal(invokeCount, 2);
  resolveReq();
  const forced = await forcedPromise;
  assert.equal(forced._payload.force, true);

  // Quotas SWR + dedup
  const q1 = await fetchQuotasSWR(fakeApi, { forceRefresh: false, storage });
  assert.equal(q1.engines.length, 1);
  assert.equal(getCachedQuotas({ storage }).engines.length, 1);

  // Memory-only logs cache never touches storage
  const setsBeforeLogs = storage.setCount;
  setCachedLogs("audit", { records: [{ id: "1", message: "ok" }], meta: { totalCount: 1, truncated: false, omittedCount: 0 } });
  assert.equal(getCachedLogs("audit").records.length, 1);
  assert.equal(storage.setCount, setsBeforeLogs);
  clearLogsCache("audit");
  assert.equal(getCachedLogs("audit"), null);

  clearAllViewCaches({ storage });
  assert.equal(getCachedLibrary({ storage }), null);
  assert.equal(getCachedQuotas({ storage }), null);
});
