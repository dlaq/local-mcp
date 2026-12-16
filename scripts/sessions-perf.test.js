import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  clearCanonicalProjectCache,
  isNoiseProjectPath,
  readCodexSqliteProjects,
  resolveCanonicalGitProject,
  resolveSessionProjectMeta,
  stripExtendedPathPrefix,
} from "../src/agents/project-grouping.js";
import { discoverAgentProjects } from "../src/agents/projects.js";
import {
  classifyToolVariant,
  convertCodexHistoryItems,
  convertDshExtraEvent,
  normalizeToolStep,
  unwrapStructuredToolOutput,
} from "../src/ui/tool-normalizer.js";
import {
  buildFastDshIndexEntries,
  listAllCodexRolloutFiles,
  loadCodexThreadHistoryItems,
  paginateSessionsIndex,
  readCodexSqliteThreads,
} from "../src/ui/session-index.js";

const deferredTempDirs = [];
test.after(async () => {
  for (const dir of deferredTempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-perf-"));
  t.after(async () => {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      if (err && (err.code === "EBUSY" || err.code === "EPERM" || err.code === "ENOTEMPTY")) {
        deferredTempDirs.push(dir);
        return;
      }
      throw err;
    }
  });
  return dir;
}

test("project-grouping cleans noise paths, strips \\\\?\\ prefix, and folds live & deleted Git worktrees into canonical repo", async (t) => {
  clearCanonicalProjectCache();
  const root = await realpath(await temporary(t));
  const mainRepo = path.join(root, "up_amz");
  const wtDir = path.join(mainRepo, ".worktrees", "v2");
  const wtGitMeta = path.join(mainRepo, ".git", "worktrees", "v2");
  const forkDir = path.join(mainRepo, "up_amz-fork-20261210-0945-22a9a8aa");
  const noiseUuid = path.join(root, "workspace", "1795424931473-93a77681-7511-40d6-b1cd-d2eaedba7c74");
  const noiseTs = path.join(root, "WorkBuddy", "2026-11-02-15-40-53");

  await mkdir(wtGitMeta, { recursive: true });
  await mkdir(wtDir, { recursive: true });
  await mkdir(forkDir, { recursive: true });
  await mkdir(noiseUuid, { recursive: true });
  await mkdir(noiseTs, { recursive: true });
  await writeFile(path.join(mainRepo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  await writeFile(path.join(wtGitMeta, "commondir"), "../..\n", "utf8");
  await writeFile(path.join(wtDir, ".git"), `gitdir: ${wtGitMeta}\n`, "utf8");

  assert.equal(stripExtendedPathPrefix("\\\\?\\C:\\Users\\demo\\repo"), "C:\\Users\\demo\\repo");
  assert.equal(isNoiseProjectPath("C:\\"), true);
  assert.equal(isNoiseProjectPath("/"), true);
  assert.equal(isNoiseProjectPath(noiseUuid), true);
  assert.equal(isNoiseProjectPath(noiseTs), true);
  assert.equal(isNoiseProjectPath(mainRepo, { isGitRepo: true }), false);

  const liveWt = resolveCanonicalGitProject(`\\\\?\\${wtDir}`);
  assert.equal(liveWt.isWorktree, true);
  assert.equal(liveWt.worktreeName, "v2");
  assert.equal(liveWt.canonicalName, "up_amz");
  assert.equal(path.resolve(liveWt.canonicalPath).toLowerCase(), path.resolve(mainRepo).toLowerCase());

  const deletedWt = resolveCanonicalGitProject(path.join(mainRepo, ".worktrees", "old-branch"));
  assert.equal(deletedWt.isWorktree, true);
  assert.equal(deletedWt.worktreeName, "old-branch");
  assert.equal(deletedWt.canonicalName, "up_amz");

  const deletedSibling = resolveCanonicalGitProject(path.join(root, "up_amz-wt-hotfix"));
  assert.equal(deletedSibling.isWorktree, true);
  assert.equal(deletedSibling.worktreeName, "hotfix");
  assert.equal(deletedSibling.canonicalName, "up_amz");

  const forkCanon = resolveCanonicalGitProject(forkDir);
  assert.equal(forkCanon.isWorktree, true);
  assert.equal(forkCanon.canonicalName, "up_amz");

  const discovered = discoverAgentProjects({
    homeDir: root,
    allowedRoots: [root],
    sessions: [
      { cwd: wtDir, engine: "codex", updatedAt: new Date().toISOString() },
      { cwd: noiseUuid, engine: "dsh", updatedAt: new Date().toISOString() },
      { cwd: noiseTs, engine: "workbuddy", updatedAt: new Date().toISOString() },
      { cwd: "C:\\", engine: "codex", updatedAt: new Date().toISOString() },
    ],
  });

  const upAmz = discovered.find((p) => p.name === "up_amz");
  assert.ok(upAmz, "canonical main repo should be discovered");
  assert.equal(upAmz.sessionCount, 1);
  assert.ok(Array.isArray(upAmz.worktrees) && upAmz.worktrees.some((w) => w.name === "v2"));
  assert.equal(discovered.some((p) => p.name === "v2"), false, "worktree should fold into parent repo");
  assert.equal(discovered.some((p) => p.path.includes("93a77681")), false, "UUID sandbox dir should be filtered");
  assert.equal(discovered.some((p) => p.name === "2026-11-02-15-40-53"), false, "timestamp dir should be filtered");
  assert.equal(discovered.some((p) => /^c:\\?$/i.test(p.path)), false, "drive root should be filtered");
});

test("tool-normalizer classifies camelCase/built-in shell/ask/todo tools, unwraps structured shell output, and converts Codex SQLite & DSH events", () => {
  assert.equal(classifyToolVariant("AskUserQuestion"), "ask");
  assert.equal(classifyToolVariant("request_user_input"), "ask");
  assert.equal(classifyToolVariant("TodoWrite"), "todo");
  assert.equal(classifyToolVariant("WebSearch"), "web");
  assert.equal(classifyToolVariant("MultiEdit"), "edit");
  assert.equal(classifyToolVariant("ListProjects"), "read");
  assert.equal(classifyToolVariant("exec"), "bash");
  assert.equal(classifyToolVariant("shell_command"), "bash");
  assert.equal(classifyToolVariant("commandExecution"), "bash");
  assert.equal(classifyToolVariant("mcp_win.run_powershell"), "bash");

  const askStep = normalizeToolStep({
    id: "ask-1",
    name: "AskUserQuestion",
    arguments: {
      questions: [
        {
          header: "Mode",
          question: "Which mode should we enable?",
          options: [
            { label: "Fast", description: "Cached index" },
            { label: "Full", description: "Deep scan" },
          ],
        },
      ],
    },
  });
  assert.equal(askStep.variant, "ask");
  assert.ok(askStep.summary.includes("[Mode] Which mode should we enable?"));
  assert.ok(askStep.inputPreview.includes("- Fast: Cached index"));

  const execStep = normalizeToolStep({
    id: "exec-1",
    name: "exec",
    arguments: 'const r = await tools.mcp__codex_apps__mcp_win_run_powershell({script: "git status"});',
    output: JSON.stringify({ output: "On branch main\n", metadata: { exit_code: 0, duration_seconds: 0.42 } }),
  });
  assert.equal(execStep.variant, "bash");
  assert.ok(execStep.summary.includes("mcp_win_run_powershell"));
  assert.equal(execStep.exitCode, 0);
  assert.equal(execStep.durationMs, 420);
  assert.equal(execStep.outputPreview, "On branch main");

  const unwrapped = unwrapStructuredToolOutput('{"output":"boom","metadata":{"exit_code":2,"duration_seconds":1.5}}');
  assert.equal(unwrapped.exitCode, 2);
  assert.equal(unwrapped.durationMs, 1500);

  const planStep = normalizeToolStep({
    id: "plan-1",
    name: "update_plan",
    arguments: { plan: [{ step: "Index SQLite", status: "completed" }, { step: "Wire UI", status: "in_progress" }] },
  });
  assert.equal(planStep.variant, "todo");
  assert.equal(planStep.summary, "Wire UI");
  assert.equal(planStep.suffix, "1/2");

  const codexHistory = convertCodexHistoryItems(
    [
      {
        item_type: "userMessage",
        created_at_ms: 1700000001000,
        item_json: JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "Fix build" }] }),
      },
      {
        item_type: "commandExecution",
        created_at_ms: 1700000002000,
        started_at_ms: 1700000002000,
        completed_at_ms: 1700000002500,
        item_json: JSON.stringify({
          type: "commandExecution",
          id: "c1",
          command: "npm test",
          aggregatedOutput: "ok 1",
          exitCode: 0,
        }),
      },
      {
        item_type: "fileChange",
        created_at_ms: 1700000003000,
        item_json: JSON.stringify({
          type: "fileChange",
          id: "f1",
          changes: [{ path: "/repo/src/a.js", diff: "@@ -1 +1 @@\n-old\n+new" }],
        }),
      },
      {
        item_type: "agentMessage",
        created_at_ms: 1700000004000,
        item_json: JSON.stringify({ type: "agentMessage", text: "Done!" }),
      },
    ],
    "/repo"
  );
  assert.equal(codexHistory.length, 4);
  assert.equal(codexHistory[1].variant, "bash");
  assert.equal(codexHistory[1].durationMs, 500);
  assert.equal(codexHistory[2].variant, "edit");
  assert.equal(codexHistory[2].diffAdded, 1);
  assert.equal(codexHistory[2].diffRemoved, 1);

  const toolMap = new Map();
  const dshCmd = convertDshExtraEvent(
    { type: "command/run", seq: 1, time: 1700000005000, data: { commandId: "cmd-1", name: "permission", args: "full" } },
    { cwd: "/repo", toolMap }
  );
  assert.equal(dshCmd.variant, "bash");
  assert.equal(dshCmd.summary, "/permission full");
  convertDshExtraEvent(
    { type: "command/done", seq: 2, time: 1700000006000, data: { commandId: "cmd-1", output: "updated", ok: true } },
    { cwd: "/repo", toolMap }
  );
  assert.equal(toolMap.get("cmd-1").outputPreview, "updated");

  const dshAppr = convertDshExtraEvent(
    { type: "approval/asked", seq: 3, time: 1700000007000, data: { id: "a-1", toolName: "pwsh", reason: "Need git push" } },
    { cwd: "/repo", toolMap }
  );
  assert.equal(dshAppr.variant, "ask");
  assert.ok(dshAppr.summary.includes("pwsh: Need git push"));
});

test("session-index sorts Codex rollout files strictly by mtime (not YYYY/MM/DD folder) and reads SQLite threads + history + DSH projcache", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const home = await realpath(await temporary(t));
  const oldDay = path.join(home, ".codex", "sessions", "2026", "11", "14");
  const newDay = path.join(home, ".codex", "sessions", "2026", "12", "09");
  await mkdir(oldDay, { recursive: true });
  await mkdir(newDay, { recursive: true });

  const resumedOldFile = path.join(oldDay, "rollout-2026-11-14-01a1d8af-7a1d-7a13-98c8-c40bccb1a094.jsonl");
  await writeFile(resumedOldFile, '{"type":"session_meta"}\n', "utf8");
  for (let i = 0; i < 30; i += 1) {
    const f = path.join(newDay, `rollout-2026-12-09-${String(i).padStart(2, "0")}.jsonl`);
    await writeFile(f, '{"type":"session_meta"}\n', "utf8");
    const past = new Date(Date.now() - (i + 10) * 60_000);
    await utimes(f, past, past);
  }
  const nowDate = new Date();
  await utimes(resumedOldFile, nowDate, nowDate);

  const allFiles = listAllCodexRolloutFiles(path.join(home, ".codex", "sessions"));
  assert.equal(allFiles.length, 31);
  assert.equal(allFiles[0].full, resumedOldFile, "recently modified old-folder rollout must be #1");

  // Seed Codex state_5.sqlite + thread_history_1.sqlite
  const repoDir = path.join(home, "projA");
  await mkdir(repoDir, { recursive: true });
  const sdb = new DatabaseSync(path.join(home, ".codex", "state_5.sqlite"));
  sdb.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
    CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, first_user_message TEXT, preview TEXT, updated_at INTEGER, updated_at_ms INTEGER, created_at INTEGER, git_branch TEXT, archived INTEGER);
  `);
  sdb.prepare("INSERT INTO projects VALUES ('p1', 'projA', '{}', 0, 1000, 2000)").run();
  sdb.prepare("INSERT INTO project_roots VALUES ('p1', 0, ?)").run(`\\\\?\\${repoDir}`);
  sdb
    .prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)")
    .run("sid-sqlite-1", "", `\\\\?\\${repoDir}`, "Migrated SQLite Thread", "Hello", "Latest preview", 1796900000, 1796900000000, 1796800000, "main");
  sdb.close();

  const codexProjs = readCodexSqliteProjects(home);
  assert.equal(codexProjs.length, 1);
  assert.equal(codexProjs[0].path, repoDir);

  const sqliteThreads = readCodexSqliteThreads(home);
  assert.equal(sqliteThreads.length, 1);
  assert.equal(sqliteThreads[0].cwd, repoDir);
  assert.equal(sqliteThreads[0].title, "Migrated SQLite Thread");

  const thDb = new DatabaseSync(path.join(home, ".codex", "thread_history_1.sqlite"));
  thDb.exec(
    "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, item_type TEXT, item_json TEXT, created_at_ms INTEGER, started_at_ms INTEGER, completed_at_ms INTEGER)"
  );
  thDb
    .prepare("INSERT INTO thread_items VALUES (?, 1, 'userMessage', ?, 1700000001000, 0, 0)")
    .run("sid-sqlite-1", JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "Check sqlite" }] }));
  thDb.close();

  const hist = loadCodexThreadHistoryItems(home, "sid-sqlite-1", repoDir);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].kind, "user");
  assert.equal(hist[0].text, "Check sqlite");

  // Seed DSH session with projcache (invalid zstd bytes proves zero zstd decompression on list scan!)
  const dshSessDir = path.join(home, ".dsh", "sessions", "ws1", "session-abc12345");
  const dshCacheDir = path.join(home, ".dsh", "storages", "session_projcache", "sessions");
  await mkdir(dshSessDir, { recursive: true });
  await mkdir(dshCacheDir, { recursive: true });
  await writeFile(path.join(dshSessDir, "session.v4.jsonl.zstd"), Buffer.from("not-valid-zstd-bytes"));
  await writeFile(
    path.join(dshCacheDir, "session-abc12345.json"),
    JSON.stringify({
      record: {
        identity: { cwd: repoDir },
        rows: {
          title: { val: { title: "Fast DSH Summary" } },
          turnOutline: { val: { turns: [{ assistantSummary: "Finished cleanly" }] } },
          turnBoundary: { val: { openTurnStartSeq: null } },
        },
      },
    }),
    "utf8"
  );

  const dshEntries = buildFastDshIndexEntries(home);
  assert.equal(dshEntries.length, 1);
  assert.equal(dshEntries[0].title, "Fast DSH Summary");
  assert.equal(dshEntries[0].preview, "Finished cleanly");
  assert.equal(dshEntries[0].cwd, repoDir);
});

test("paginateSessionsIndex enforces 7-day / 5-per-project + 20-ungrouped window, preserves usage fields, and supports load-more & full-index search", async (t) => {
  const root = await realpath(await temporary(t));
  const projA = path.join(root, "projA");
  const projB = path.join(root, "projB");
  await mkdir(path.join(projA, ".git"), { recursive: true });
  await mkdir(path.join(projB, ".git"), { recursive: true });

  const now = Date.now();
  const DAY = 86_400_000;
  const sessions = [];

  // projA: 8 recent sessions (within 7d) + 4 old sessions (> 7d)
  for (let i = 0; i < 8; i += 1) {
    sessions.push({
      id: `codex:a-recent-${i}`,
      sessionId: `a-recent-${i}`,
      engine: "codex",
      title: `ProjA Recent ${i}`,
      cwd: projA,
      status: "ready",
      mtimeMs: now - (i + 1) * 3600_000,
      updatedAt: new Date(now - (i + 1) * 3600_000).toISOString(),
      usage: { inputTokens: 100 + i },
    });
  }
  for (let i = 0; i < 4; i += 1) {
    sessions.push({
      id: `codex:a-old-${i}`,
      sessionId: `a-old-${i}`,
      engine: "codex",
      title: `ProjA Old ${i} special-needle`,
      cwd: projA,
      status: "ready",
      mtimeMs: now - (10 + i) * DAY,
      updatedAt: new Date(now - (10 + i) * DAY).toISOString(),
    });
  }

  // projB: only 3 old sessions (> 7d)
  for (let i = 0; i < 3; i += 1) {
    sessions.push({
      id: `dsh:b-old-${i}`,
      sessionId: `b-old-${i}`,
      engine: "dsh",
      title: `ProjB Old ${i}`,
      cwd: projB,
      status: "ready",
      mtimeMs: now - (14 + i) * DAY,
      updatedAt: new Date(now - (14 + i) * DAY).toISOString(),
    });
  }

  // Ungrouped: 25 sessions (no cwd)
  for (let i = 0; i < 25; i += 1) {
    sessions.push({
      id: `antigravity:u-${i}`,
      sessionId: `u-${i}`,
      engine: "antigravity",
      title: `Ungrouped ${i}`,
      cwd: "",
      status: "ready",
      mtimeMs: now - (i + 1) * 60_000,
      updatedAt: new Date(now - (i + 1) * 60_000).toISOString(),
    });
  }

  const projects = [
    { name: "projA", path: projA, inAllowedRoots: true },
    { name: "projB", path: projB, inAllowedRoots: true },
  ];

  // 1. Project-partitioned initial window
  const page = paginateSessionsIndex(sessions, projects, {
    view: "projects",
    perProject: 5,
    recentDays: 7,
    ungroupedLimit: 20,
    nowMs: now,
  });

  assert.equal(page.stats.totalCount, 40);
  assert.equal(page.stats.engineCounts.codex, 12);
  assert.equal(page.stats.engineCounts.dsh, 3);
  assert.equal(page.stats.engineCounts.antigravity, 25);

  const gA = page.stats.projectGroups.find((g) => g.name === "projA");
  const gB = page.stats.projectGroups.find((g) => g.name === "projB");
  const gU = page.stats.projectGroups.find((g) => g.isUngrouped);
  assert.equal(gA.totalCount, 12);
  assert.equal(gA.loadedCount, 5, "named project initially loads 5 recent sessions");
  assert.equal(gA.hasMore, true);
  assert.equal(gB.totalCount, 3);
  assert.equal(gB.loadedCount, 0, "project with only >7d sessions starts collapsed with 0 loaded until expanded");
  assert.equal(gB.hasMore, true);
  assert.equal(gU.totalCount, 25);
  assert.equal(gU.loadedCount, 20, "ungrouped defaults to 20");
  assert.equal(gU.hasMore, true);
  assert.equal(page.sessions[0].usage.inputTokens, 100, "extra fields like usage must pass through intact");

  // 2. Load more inside projA
  const moreA = paginateSessionsIndex(sessions, projects, {
    view: "projects",
    projectFilter: projA,
    offset: 5,
    limit: 10,
    nowMs: now,
  });
  assert.equal(moreA.sessions.length, 7);
  assert.equal(moreA.hasMore, false);

  // 3. Search spans the FULL index including >7d old sessions
  const searchRes = paginateSessionsIndex(sessions, projects, {
    view: "projects",
    q: "special-needle",
    nowMs: now,
  });
  assert.equal(searchRes.sessions.length, 4);

  // 4. Flat recent mode paging
  const recentPage1 = paginateSessionsIndex(sessions, projects, { view: "recent", offset: 0, limit: 20, nowMs: now });
  assert.equal(recentPage1.sessions.length, 20);
  assert.equal(recentPage1.hasMore, true);
  assert.equal(recentPage1.nextOffset, 20);
});

test("createSessionController supports >24 Codex sessions, direct SQLite detail loading, usage telemetry pass-through, and project pagination", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const { createSessionController } = await import("../src/ui/sessions.js");

  const home = await realpath(await temporary(t));
  const repoA = path.join(home, "repoA");
  const repoB = path.join(home, "repoB");
  await mkdir(path.join(repoA, ".git"), { recursive: true });
  await mkdir(path.join(repoB, ".git"), { recursive: true });
  await mkdir(path.join(home, ".codex", "sessions", "2026", "12", "10"), { recursive: true });

  // Seed 35 Codex SQLite threads (> 24 old cap!) + 1 live rollout JSONL with usage telemetry
  const nowSec = Math.floor(Date.now() / 1000);
  const sdb = new DatabaseSync(path.join(home, ".codex", "state_5.sqlite"));
  sdb.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
    CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, first_user_message TEXT, preview TEXT, updated_at INTEGER, updated_at_ms INTEGER, created_at INTEGER, git_branch TEXT, archived INTEGER);
  `);
  sdb.prepare("INSERT INTO projects VALUES ('pa', 'repoA', '{}', 0, 1000, 2000)").run();
  sdb.prepare("INSERT INTO project_roots VALUES ('pa', 0, ?)").run(repoA);
  sdb.prepare("INSERT INTO projects VALUES ('pb', 'repoB', '{}', 1, 1000, 2000)").run();
  sdb.prepare("INSERT INTO project_roots VALUES ('pb', 0, ?)").run(repoB);

  const insertThread = sdb.prepare(
    "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)"
  );
  for (let i = 0; i < 35; i += 1) {
    const sid = `01a20000-0000-7000-8000-${String(i).padStart(12, "0")}`;
    const cwd = i < 20 ? repoA : repoB;
    const ts = nowSec - (i + 1) * 120;
    insertThread.run(sid, "", `\\\\?\\${cwd}`, `Codex Thread #${i}`, `Prompt ${i}`, `Preview ${i}`, ts, ts * 1000, ts - 60, "main");
  }
  sdb.close();

  // Seed thread_history_1.sqlite for thread #30 (no rollout file on disk)
  const targetMigratedSid = `01a20000-0000-7000-8000-${String(30).padStart(12, "0")}`;
  const thDb = new DatabaseSync(path.join(home, ".codex", "thread_history_1.sqlite"));
  thDb.exec(
    "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, item_type TEXT, item_json TEXT, created_at_ms INTEGER, started_at_ms INTEGER, completed_at_ms INTEGER)"
  );
  thDb
    .prepare("INSERT INTO thread_items VALUES (?, 1, 'userMessage', ?, 1700000001000, 0, 0)")
    .run(targetMigratedSid, JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "Run checks" }] }));
  thDb
    .prepare("INSERT INTO thread_items VALUES (?, 2, 'commandExecution', ?, 1700000002000, 1700000002000, 1700000002300)")
    .run(targetMigratedSid, JSON.stringify({ type: "commandExecution", id: "cmd1", command: "npm run check", aggregatedOutput: "OK", exitCode: 0 }));
  thDb
    .prepare("INSERT INTO thread_items VALUES (?, 3, 'agentMessage', ?, 1700000003000, 0, 0)")
    .run(targetMigratedSid, JSON.stringify({ type: "agentMessage", text: "All checks passed." }));
  thDb.close();

  // Seed 1 rollout JSONL with usage telemetry (12610fd compatibility!)
  const liveSid = "01a2ffff-0000-7000-8000-000000000001";
  const rolloutFile = path.join(home, ".codex", "sessions", "2026", "12", "10", `rollout-2026-12-10T01-00-00-${liveSid}.jsonl`);
  await writeFile(
    rolloutFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: liveSid, cwd: repoA } }),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Check usage telemetry" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5-codex" } }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { total_tokens: 12345 }, model_context_window: 200000 },
          rate_limits: { primary: { used_percent: 18 } },
        },
      }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "Telemetry ok" } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const fakeHub = {
    events: { on() {}, off() {} },
    probeEngines: () => [{ engine: "codex", installed: true, available: true, supportsPush: true }],
    store: { listRegistered: () => [], listTasks: () => [], baseDir: path.join(home, "hub") },
  };
  const ctl = createSessionController({
    config: { state: { allowAgents: true, allowedRoots: [home], disabledSessionEngines: [] } },
    agentHub: fakeHub,
    homeDir: home,
  });
  t.after(() => ctl.close());

  const projView = ctl.listSessions({ view: "projects", perProject: 5, recentDays: 7 });
  assert.equal(projView.stats.totalCount, 36, "all 35 sqlite + 1 rollout codex sessions must be counted (>24)");
  assert.equal(projView.stats.engineCounts.codex, 36);
  const gA = projView.stats.projectGroups.find((g) => g.name === "repoA");
  const gB = projView.stats.projectGroups.find((g) => g.name === "repoB");
  assert.equal(gA.totalCount, 21);
  assert.equal(gA.loadedCount, 5);
  assert.equal(gB.totalCount, 15);
  assert.equal(gB.loadedCount, 5);

  const liveSession = projView.sessions.find((s) => s.sessionId === liveSid);
  assert.ok(liveSession?.usage, "12610fd usage telemetry must pass through intact");
  assert.equal(liveSession.usage.model, "gpt-5-codex");
  assert.equal(liveSession.usage.contextTokens, 12345);
  assert.equal(liveSession.usage.quotaPct, 18);

  // Direct detail loading for migrated SQLite thread (no .jsonl on disk!)
  const detail = ctl.getSessionDetail(`codex:${targetMigratedSid}`);
  assert.ok(detail.session, "migrated sqlite session detail must load directly");
  assert.equal(detail.session.timeline.length, 3);
  assert.equal(detail.session.timeline[1].kind, "process_group");
  assert.equal(detail.session.timeline[1].steps[0].variant, "bash");
});

test("ui-cache.sqlite WAL persistence, FTS5 trigram/CJK queries, multi-select filtering, cold-start cache, and 130-turn cursor pagination", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createSessionController } = await import("../src/ui/sessions.js");

  const home = await realpath(await temporary(t));
  const repoAlpha = path.join(home, "workspace", "alpha-app");
  const repoBeta = path.join(home, "workspace", "beta-workbench");
  await mkdir(repoAlpha, { recursive: true });
  await mkdir(repoBeta, { recursive: true });
  await mkdir(path.join(repoAlpha, ".git"), { recursive: true });
  await mkdir(path.join(repoBeta, ".git"), { recursive: true });

  // 1. Seed a 130-turn Antigravity session (65 user + 65 DONE planner responses) with token usage
  const longAgSid = "1d24a0ab-71a7-4138-933e-250f2a3e9001";
  const agLog = path.join(home, ".gemini", "antigravity", "brain", longAgSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agLog), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "antigravity", "brain", longAgSid, "metadata.json"),
    JSON.stringify({ workspace: repoAlpha }),
    "utf8"
  );
  const agLines = [];
  for (let i = 1; i <= 65; i += 1) {
    const tsUser = new Date(Date.now() - (200 - i * 2) * 1000).toISOString();
    const tsDone = new Date(Date.now() - (199 - i * 2) * 1000).toISOString();
    agLines.push(JSON.stringify({ source: "USER", type: "USER_INPUT", content: `Question turn ${i} 在线工作台优化`, created_at: tsUser }));
    agLines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-3.5-pro",
        input_tokens: 30000 + i * 100,
        cache_read_tokens: 5000,
        output_tokens: 420,
        content: `Answer turn ${i}: completed step \`npm run check\`.`,
        tool_calls: [],
        created_at: tsDone,
      })
    );
  }
  await writeFile(agLog, agLines.join("\n") + "\n", "utf8");

  // 2. Seed additional Claude + Codex sessions with CJK & ASCII FTS keywords
  const claudeSid = "11112222-3333-4444-5555-666677778888";
  const claudeFile = path.join(home, ".claude", "projects", "beta-workbench", `${claudeSid}.jsonl`);
  await mkdir(path.dirname(claudeFile), { recursive: true });
  await writeFile(
    claudeFile,
    [
      JSON.stringify({ type: "user", cwd: repoBeta, message: { role: "user", content: "排查部署问题 special-needle-cjk 在线工作台检索" }, timestamp: new Date().toISOString() }),
      JSON.stringify({ type: "assistant", cwd: repoBeta, message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "Completed CJK FTS check" }], usage: { input_tokens: 2100, output_tokens: 180 } }, timestamp: new Date().toISOString() }),
    ].join("\n") + "\n",
    "utf8"
  );

  const codexSid = "019c7777-0000-7000-8000-000000000077";
  const codexFile = path.join(home, ".codex", "sessions", "2026", "12", "10", `rollout-2026-12-10-${codexSid}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  await writeFile(
    codexFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexSid, cwd: repoBeta } }),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Benchmark SQLite WAL index" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "Index ready" } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const dbPath = path.join(home, ".local-mcp", "ui-cache.sqlite");
  const fakeHub = {
    events: { on() {}, off() {} },
    probeEngines: () => [
      { engine: "antigravity", installed: true, available: true, supportsPush: true },
      { engine: "claude", installed: true, available: true, cliInstalled: true, supportsPush: true },
      { engine: "codex", installed: true, available: true, cliInstalled: true, supportsPush: true },
    ],
    store: { listRegistered: () => [], listTasks: () => [], baseDir: path.join(home, "hub") },
  };
  const cfg = createRuntimeConfig({ cwd: repoAlpha, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });

  const ctl1 = createSessionController({ config: cfg, agentHub: fakeHub, homeDir: home, dbPath });
  const tCold0 = performance.now();
  const list1 = ctl1.listSessions({ view: "recent", limit: 30 });
  const coldListMs = performance.now() - tCold0;
  assert.equal(list1.sessions.length, 3);
  assert.equal(ctl1.uiDb.ftsMode, "trigram");

  // Warm FTS5 CJK + ASCII search + multi-select filtering benchmark
  const tFts0 = performance.now();
  const cjkHit = ctl1.listSessions({ view: "recent", q: "工作台检索" });
  const ascHit = ctl1.listSessions({ view: "recent", engineFilters: ["codex", "claude"], projectFilters: [repoBeta] });
  const ftsQueryMs = (performance.now() - tFts0) / 2;
  assert.equal(cjkHit.sessions.length, 1);
  assert.equal(cjkHit.sessions[0].id, `claude:${claudeSid}`);
  assert.equal(ascHit.sessions.length, 2);
  const maxFtsMs = process.env.CI ? 150 : 50;
  assert.ok(ftsQueryMs < maxFtsMs, `Expected fast SQLite query < ${maxFtsMs}ms, got ${ftsQueryMs.toFixed(2)}ms`);

  // Cold detail parse populates session_turns SQLite table
  const fullKey = `antigravity:${longAgSid}`;
  const tParse0 = performance.now();
  const page1 = ctl1.getSessionDetail(fullKey, { limit: 30 });
  const coldDetailMs = performance.now() - tParse0;
  assert.equal(page1.unchanged, false);
  assert.equal(page1.session.totalTurns, 130);
  assert.equal(page1.session.timeline.length, 30);
  assert.equal(page1.session.oldestSeq, 101);
  assert.equal(page1.session.newestSeq, 130);
  assert.equal(page1.session.hasOlder, true);
  assert.equal(page1.session.olderCount, 100);
  assert.equal(page1.session.usage?.model, "gemini-3.5-pro");
  assert.ok(page1.session.usage?.contextTokens > 0);
  assert.equal(page1.session.usage?.outputTokens, 420);

  // Version unchanged short-circuit + warm SQLite hit timing
  const unchangedRes = ctl1.getSessionDetail(fullKey, { limit: 30, version: page1.session.version });
  assert.equal(unchangedRes.unchanged, true);
  assert.equal(unchangedRes.version, page1.session.version);

  const tWarmDetail0 = performance.now();
  const warmPage1 = ctl1.getSessionDetail(fullKey, { limit: 30 });
  const warmDetailMs = performance.now() - tWarmDetail0;
  assert.equal(warmPage1.session.timeline.length, 30);

  // Cursor paginate backward all the way to seq=1 without gaps/duplicates
  const collectedSeqs = warmPage1.session.timeline.map((x) => x.seq);
  let cursor = warmPage1.session.oldestSeq;
  let hasOlder = warmPage1.session.hasOlder;
  while (hasOlder) {
    const olderPage = ctl1.getSessionDetail(fullKey, { before: cursor, limit: 30 });
    assert.ok(olderPage.session.timeline.length > 0);
    const pageSeqs = olderPage.session.timeline.map((x) => x.seq);
    assert.ok(pageSeqs[pageSeqs.length - 1] < cursor, "older page seqs must be strictly before cursor");
    collectedSeqs.unshift(...pageSeqs);
    cursor = olderPage.session.oldestSeq;
    hasOlder = olderPage.session.hasOlder;
  }
  assert.equal(cursor, 1);
  assert.equal(collectedSeqs.length, 130);
  for (let i = 0; i < 130; i += 1) {
    assert.equal(collectedSeqs[i], i + 1);
  }
  ctl1.close();

  // Verify WAL journal mode directly + cold-start SQLite instant index on ctl2 restart
  const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
  const jMode = verifyDb.prepare("PRAGMA journal_mode").get();
  assert.equal(String(jMode?.journal_mode || "").toLowerCase(), "wal");
  verifyDb.close();

  const ctl2 = createSessionController({ config: cfg, agentHub: fakeHub, homeDir: home, dbPath });
  t.after(() => ctl2.close());
  const tRestart0 = performance.now();
  const coldStartList = ctl2.listSessions({ view: "recent", limit: 30 });
  const restartColdHitMs = performance.now() - tRestart0;
  assert.equal(coldStartList.sessions.length, 3);
  console.log(
    `[PERF] coldList=${coldListMs.toFixed(2)}ms restartColdHit=${restartColdHitMs.toFixed(2)}ms ftsQuery=${ftsQueryMs.toFixed(2)}ms coldDetail130=${coldDetailMs.toFixed(2)}ms warmDetail30=${warmDetailMs.toFixed(2)}ms`
  );
});

test("authoritative cross-engine status calibration prevents old working tasks and crashed DB rows from poisoning finished sessions", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createAgentHub } = await import("../src/agents/hub.js");
  const { createSessionController, scanWorkBuddySessions } = await import("../src/ui/sessions.js");

  const home = await realpath(await temporary(t));
  const workDir = path.join(home, "repo");
  await mkdir(workDir, { recursive: true });

  // 1. Seed repro session antigravity:1d24a0ab-... finished 14h ago with PLANNER_RESPONSE status DONE
  const sidRepro = "1d24a0ab-71a7-4138-933e-250f2a3e82f4";
  const agReproLog = path.join(home, ".gemini", "antigravity", "brain", sidRepro, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agReproLog), { recursive: true });
  await writeFile(
    agReproLog,
    [
      JSON.stringify({ source: "USER", type: "USER_INPUT", content: "Fix status bug" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "All fixed.", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );
  const fourteenHoursAgo = new Date(Date.now() - 14 * 3600 * 1000);
  await utimes(agReproLog, fourteenHoursAgo, fourteenHoursAgo);

  // 2. Seed session where latest task itself is stuck working (pid: null) AFTER DONE was written post-baseline
  const sidPostBaseline = "2e35b1bc-71a7-4138-933e-250f2a3e82f5";
  const agDoneLog = path.join(home, ".gemini", "antigravity", "brain", sidPostBaseline, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agDoneLog), { recursive: true });
  await writeFile(
    agDoneLog,
    [
      JSON.stringify({ source: "USER", type: "USER_INPUT", content: "Latest prompt" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Finished cleanly.", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );

  // 3. Seed stale crashed WorkBuddy DB row ('running' 3 hours ago)
  const wbDir = path.join(home, ".workbuddy");
  await mkdir(wbDir, { recursive: true });
  const wbDb = new DatabaseSync(path.join(wbDir, "workbuddy.db"));
  wbDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, updated_at INTEGER, created_at INTEGER, deleted_at INTEGER)");
  const threeHoursAgoMs = Date.now() - 3 * 3600 * 1000;
  wbDb
    .prepare("INSERT INTO sessions VALUES (?, ?, ?, '', 'running', ?, ?, NULL)")
    .run("wb-crashed-1", workDir, "Old crashed WB turn", threeHoursAgoMs, threeHoursAgoMs - 60_000);
  wbDb.close();
  const wbScanned = scanWorkBuddySessions(home);
  assert.equal(wbScanned.length, 1);
  assert.equal(wbScanned[0].status, "ready", "stale WorkBuddy SQLite running row must degrade to ready");

  const hubDir = path.join(home, "hub");
  const hub1 = createAgentHub({ baseDir: hubDir, homeDir: home, defaultCwd: workDir });

  // Seed: two old stuck working tasks (pid: null) + one newer completed task on sidRepro
  const tOld1 = hub1.store.createTask({ engine: "antigravity", sessionId: sidRepro, prompt: "turn 1", cwd: workDir, pid: null, status: "working" });
  const tOld2 = hub1.store.createTask({ engine: "antigravity", sessionId: sidRepro, prompt: "turn 2", cwd: workDir, pid: null, status: "working" });
  await new Promise((r) => setTimeout(r, 15));
  const tNewDone = hub1.store.createTask({ engine: "antigravity", sessionId: sidRepro, prompt: "turn 6", cwd: workDir, status: "completed" });
  assert.equal(tNewDone.status, "completed");

  // Latest task stuck at working with baseline earlier than DONE log
  const postBaseTask = hub1.store.createTask({
    engine: "antigravity",
    sessionId: sidPostBaseline,
    prompt: "done after baseline",
    cwd: workDir,
    pid: null,
    status: "working",
  });
  hub1.store.updateTask(postBaseTask.taskId, {
    baseline: { mtimeMs: Date.now() - 60_000, size: 10 },
  });

  // Orphaned ACP task across restart + dead OS pid task
  const acpOrphan = hub1.store.createTask({
    engine: "codex",
    sessionId: "019c0000-0000-7000-8000-000000000999",
    prompt: "orphaned acp",
    cwd: workDir,
    status: "working",
  });
  hub1.store.updateTask(acpOrphan.taskId, { transport: "acp" });
  const deadPidTask = hub1.store.createTask({
    engine: "antigravity",
    sessionId: "33334444-0000-0000-0000-000000000001",
    prompt: "dead agy cli",
    cwd: workDir,
    pid: 99999999,
    status: "working",
  });
  hub1.store.updateTask(deadPidTask.taskId, { transport: "agy_cli" });

  // Simulate restart: new AgentHub reconciles orphaned ACP + dead agy_cli PID + superseded older tasks
  const hub2 = createAgentHub({ baseDir: hubDir, homeDir: home, defaultCwd: workDir });
  assert.equal(hub2.store.getTask(acpOrphan.taskId).status, "failed");
  assert.equal(hub2.store.getTask(deadPidTask.taskId).status, "failed");
  assert.equal(hub2.store.getTask(tOld1.taskId).status, "completed");
  assert.equal(hub2.store.getTask(tOld2.taskId).status, "completed");

  const cfg = createRuntimeConfig({ cwd: workDir, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });
  const ctl = createSessionController({
    config: cfg,
    agentHub: hub2,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => ctl.close());

  const listing = ctl.listSessions({ view: "recent", limit: 20 });
  const reproList = listing.sessions.find((s) => s.id === `antigravity:${sidRepro}`);
  const postBaseList = listing.sessions.find((s) => s.id === `antigravity:${sidPostBaseline}`);
  assert.equal(reproList?.status, "ready", "list status must not stay poisoned as running");
  assert.equal(reproList?.canStop, false);
  assert.equal(postBaseList?.status, "ready", "post-baseline DONE log must calibrate stuck working task to ready");

  const reproDetail = ctl.getSessionDetail(`antigravity:${sidRepro}`);
  const postBaseDetail = ctl.getSessionDetail(`antigravity:${sidPostBaseline}`);
  assert.equal(reproDetail.session?.status, "ready", "detail status must match list ready");
  assert.equal(reproDetail.session?.canStop, false);
  assert.equal(postBaseDetail.session?.status, "ready", "detail status must match list ready");
});

test("quota overview returns real Codex/other-engine telemetry and model/effort pass-through respects defaults & engine caps", async (t) => {
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createSessionController } = await import("../src/ui/sessions.js");

  const home = await realpath(await temporary(t));
  const repo = path.join(home, "repo");
  await mkdir(path.join(home, ".codex", "sessions", "2026", "12", "10"), { recursive: true });
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await mkdir(repo, { recursive: true });

  await writeFile(
    path.join(home, ".codex", "config.toml"),
    'model = "gpt-5.3-codex"\nmodel_reasoning_effort = "medium"\n',
    "utf8"
  );
  await writeFile(
    path.join(home, ".codex", "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "gpt-5.3-codex",
          visibility: "list",
          supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
        },
      ],
    }),
    "utf8"
  );
  await writeFile(
    path.join(home, ".codex", "sessions", "2026", "12", "10", "rollout-2026-12-10-019c8888-0000-7000-8000-000000000001.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { id: "019c8888-0000-7000-8000-000000000001", cwd: repo } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { total_tokens: 45000 }, model_context_window: 258400 },
          rate_limits: { plan_type: "plus", primary: { used_percent: 25, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 } },
        },
      }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "ok" } }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({ model: "sonnet", effortLevel: "high" }),
    "utf8"
  );

  const dispatched = [];
  const pushed = [];
  const fakeHub = {
    events: { on() {}, off() {} },
    probeEngines: () => [
      { engine: "codex", installed: true, available: true, cliInstalled: true, supportsPush: true },
      { engine: "claude", installed: true, available: true, cliInstalled: true, supportsPush: true },
      { engine: "dsh", installed: true, available: true, cliInstalled: true, supportsPush: false },
    ],
    providers: new Map([
      [
        "codex",
        {
          probe: () => ({ engine: "codex", installed: true, available: true, supportsPush: true }),
          async pushMessage(opts) {
            pushed.push(opts);
            return { delivered: true, transport: "codex_exec_resume" };
          },
        },
      ],
    ]),
    store: {
      listRegistered: () => [],
      listTasks: () => [],
      createTask: (tObj) => ({ taskId: "task-1", ...tObj }),
      updateTask: () => null,
      baseDir: path.join(home, "hub"),
    },
    async dispatchTask(opts) {
      dispatched.push(opts);
      return { task: { taskId: "t-new", engine: opts.engine, sessionId: "new-1" } };
    },
    async pushTask(prov, task, params) {
      return await prov.pushMessage(params);
    },
  };

  const cfg = createRuntimeConfig({ cwd: repo, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });
  const ctl = createSessionController({
    config: cfg,
    agentHub: fakeHub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => ctl.close());

  const quota = await ctl.getQuotaOverview({ refresh: true });
  const codexQuota = quota.engines.find((e) => e.engine === "codex");
  const claudeQuota = quota.engines.find((e) => e.engine === "claude");
  assert.equal(codexQuota?.quotaStatus, "ok");
  assert.equal(codexQuota?.planType, "plus");
  assert.equal(codexQuota?.buckets?.[0]?.remainingPercent, 75);
  assert.equal(codexQuota?.usageSummary?.latestModel, "gpt-5.3-codex");
  assert.equal(claudeQuota?.quotaSupported, false);
  assert.equal(claudeQuota?.quotaStatus, "not_exposed");

  const catalog = ctl.getModelsCatalogSync();
  assert.equal(catalog.codex.supportsEffort, true);
  assert.ok(catalog.codex.efforts.includes("xhigh"));
  assert.equal(catalog.claude.supportsEffort, true);
  assert.equal(catalog.dsh.supportsEffort, false);

  await ctl.createNewSession({ engine: "codex", cwd: repo, prompt: "hi", model: "gpt-5.3-codex", effort: "xhigh" });
  assert.equal(dispatched[0].model, "gpt-5.3-codex");
  assert.equal(dispatched[0].effort, "xhigh");

  // Default empty model/effort does not pass overrides
  await ctl.createNewSession({ engine: "codex", cwd: repo, prompt: "default", model: "", effort: "" });
  assert.equal("model" in dispatched[1], false);
  assert.equal("effort" in dispatched[1], false);

  ctl.listSessions();
  await ctl.sendToSession({ id: "codex:019c8888-0000-7000-8000-000000000001", prompt: "follow", model: "gpt-5.3-codex", effort: "high" });
  assert.equal(pushed[0].model, "gpt-5.3-codex");
  assert.equal(pushed[0].effort, "high");
});

test("quota overview supports ZCode and OpenCode official quota, mixed/third-party provider lists, unauthenticated state, timeouts, and secret redaction", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createSessionController } = await import("../src/ui/sessions.js");

  const secretOfficialZCode = "zhipu-secret-official-998877665544";
  const secretOpenCodeGo = "ocg-secret-official-112233445566";
  const secretOpenRouter = "sk-or-v1-secret-openrouter-778899";
  const secretDeepSeek = "sk-deepseek-secret-44556677";
  const secretRelay = "sk-relay-secret-33445566";
  const secretBigModelThirdParty = "zhipu-thirdparty-secret-55667788";

  // Case 1: ZCode official logged in with live quota + third-party + local db.sqlite usage;
  //         OpenCode official logged in (no quota API) + third-party BigModel & custom relay
  {
    const home = await realpath(await temporary(t));
    const repo = path.join(home, "repo");
    await mkdir(repo, { recursive: true });
    await mkdir(path.join(home, ".zcode", "v2"), { recursive: true });
    await mkdir(path.join(home, ".zcode", "cli", "db"), { recursive: true });
    await mkdir(path.join(home, ".config", "opencode"), { recursive: true });
    await mkdir(path.join(home, ".local", "share", "opencode"), { recursive: true });

    await writeFile(
      path.join(home, ".zcode", "v2", "config.json"),
      JSON.stringify({
        provider: {
          "builtin:bigmodel-coding-plan": {
            name: "BigModel - Coding Plan",
            enabled: true,
            options: { apiKey: secretOfficialZCode, baseURL: "https://open.bigmodel.cn/api/anthropic" },
            models: { "GLM-5.3": {}, "GLM-5.3-Flash": {} },
          },
          "builtin:bigmodel-start-plan": {
            name: "BigModel Start",
            enabled: false,
            options: { apiKey: "disabled-key", baseURL: "https://zcode.z.ai/api/v1/zcode-plan/anthropic" },
          },
        },
      }),
      "utf8"
    );
    await writeFile(
      path.join(home, ".zcode", "v2", "provider_config.json"),
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "opencode-go-chat",
                providerName: "OpenCode Go (Chat)",
                enabled: true,
                config: {
                  access: { type: "api-key", apiKey: secretRelay },
                  api: { type: "openai-chat-completions", baseUrl: "https://opencode.ai/zen/go/v1" },
                  modelOrder: ["glm-5.3-flash", "deepseek-v4.1-flash"],
                },
              },
              {
                providerId: "openrouter-custom",
                providerName: "OpenRouter",
                enabled: true,
                config: {
                  access: { type: "api-key", apiKey: secretOpenRouter },
                  api: { type: "anthropic-messages", baseUrl: "https://openrouter.ai/api" },
                  modelOrder: ["claude-sonnet-4"],
                },
              },
            ],
          },
        },
      }),
      "utf8"
    );

    const zdb = new DatabaseSync(path.join(home, ".zcode", "cli", "db", "db.sqlite"));
    zdb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, version TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER, last_outcome TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER);
      CREATE TABLE model_usage (id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, status TEXT, started_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, computed_total_tokens INTEGER);
    `);
    const nowMs = Date.now();
    zdb.prepare("INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, last_outcome) VALUES (?, 'p1', 's1', ?, 'ZCode Task', '1', ?, ?, 'done')").run("z1", repo, nowMs, nowMs);
    zdb.prepare("INSERT INTO model_usage (id, provider_id, model_id, status, started_at, input_tokens, output_tokens, computed_total_tokens) VALUES (?, ?, ?, 'completed', ?, ?, ?, ?)").run("u1", "account:bigmodel-individual-coding-plan", "GLM-5.3", nowMs, 12000, 800, 12800);
    zdb.prepare("INSERT INTO model_usage (id, provider_id, model_id, status, started_at, input_tokens, output_tokens, computed_total_tokens) VALUES (?, ?, ?, 'completed', ?, ?, ?, ?)").run("u2", "opencode-go-chat", "glm-5.3-flash", nowMs - 1000, 5000, 500, 5500);
    zdb.close();

    await writeFile(
      path.join(home, ".local", "share", "opencode", "auth.json"),
      JSON.stringify({ "opencode-go": { type: "api", key: secretOpenCodeGo } }),
      "utf8"
    );
    await writeFile(
      path.join(home, ".config", "opencode", "opencode.json"),
      JSON.stringify({
        model: "zhipuai-coding-plan/glm-4.6",
        provider: {
          "zhipuai-coding-plan": { options: { apiKey: secretBigModelThirdParty } },
          "custom-relay": { options: { baseURL: "https://relay.example.com/v1", apiKey: secretRelay }, models: { "gpt-x": {} } },
        },
      }),
      "utf8"
    );

    const mockFetch = async (url, opts) => {
      if (url === "https://open.bigmodel.cn/api/monitor/usage/quota/limit") {
        const auth = opts?.headers?.Authorization;
        if (auth === secretOfficialZCode) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              code: 200,
              success: true,
              data: {
                level: "lite",
                limits: [
                  { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 12 },
                  { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 68, nextResetTime: nowMs + 86400_000 },
                  { type: "TIME_LIMIT", unit: 5, number: 1, usage: 100, currentValue: 5, remaining: 95, percentage: 5 },
                ],
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            success: true,
            data: { level: "pro", limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 25 }] },
          }),
        };
      }
      if (url === "https://open.bigmodel.cn/api/biz/subscription/list") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 200, data: [{ productName: "GLM Coding Lite", status: "VALID" }] }),
        };
      }
      if (url === "https://openrouter.ai/api/v1/key") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { limit: 20, limit_remaining: 15.5, limit_reset: "monthly", usage: 4.5 } }),
        };
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    const fakeHub = {
      events: { on() {}, off() {} },
      probeEngines: () => [
        { engine: "zcode", installed: true, available: true },
        { engine: "opencode", installed: true, available: true },
      ],
      providers: new Map(),
      store: { listRegistered: () => [], listTasks: () => [], baseDir: path.join(home, "hub") },
    };
    const cfg = createRuntimeConfig({ cwd: repo, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });
    const ctl = createSessionController({ config: cfg, agentHub: fakeHub, homeDir: home, dbPath: null, env: {}, fetchFn: mockFetch });
    t.after(() => ctl.close());

    const quota = await ctl.getQuotaOverview({ refresh: true });
    const serialized = JSON.stringify(quota);
    for (const secret of [secretOfficialZCode, secretOpenCodeGo, secretOpenRouter, secretRelay, secretBigModelThirdParty]) {
      assert.equal(serialized.includes(secret), false, "Plaintext secret must never appear in quota payload");
    }

    const zq = quota.engines.find((e) => e.engine === "zcode");
    assert.equal(zq?.quotaSupported, true);
    assert.equal(zq?.quotaStatus, "ok");
    assert.equal(zq?.planType, "GLM Coding Lite");
    assert.equal(zq?.buckets?.length, 3);
    assert.equal(zq?.buckets?.[0]?.remainingPercent, 88);
    assert.equal(zq?.buckets?.[1]?.remainingPercent, 32);
    assert.equal(zq?.usageSummary?.totalTokensObserved, 18300);
    assert.equal(zq?.providers?.find((p) => p.id === "opencode-go-chat")?.observedUsage?.totalTokens, 5500);
    assert.equal(zq?.providers?.find((p) => p.id === "openrouter-custom")?.quotaText, "$15.50 / $20");

    const oq = quota.engines.find((e) => e.engine === "opencode");
    assert.equal(oq?.quotaSupported, false);
    assert.equal(oq?.quotaStatus, "logged_in_unexposed");
    assert.equal(oq?.officialAuth?.loggedIn, true);
    assert.equal(oq?.officialAuth?.provider, "OpenCode Go");
    assert.equal(oq?.providers?.[0]?.sourceType, "official");
    const bmThird = oq?.providers?.find((p) => p.id === "zhipuai-coding-plan");
    assert.equal(bmThird?.sourceType, "third_party");
    assert.equal(bmThird?.isDefault, true);
    assert.equal(bmThird?.quotaStatus, "ok");
    assert.equal(bmThird?.buckets?.[0]?.remainingPercent, 75);
    const customThird = oq?.providers?.find((p) => p.id === "custom-relay");
    assert.equal(customThird?.quotaStatus, "not_exposed");
    assert.equal(customThird?.host, "relay.example.com");
  }

  // Case 2: Official unauthenticated + multiple third-party providers + timeout/auth failure graceful degradation
  {
    const home = await realpath(await temporary(t));
    const repo = path.join(home, "repo");
    await mkdir(repo, { recursive: true });
    await mkdir(path.join(home, ".zcode", "v2"), { recursive: true });
    await mkdir(path.join(home, ".config", "opencode"), { recursive: true });

    await writeFile(
      path.join(home, ".zcode", "v2", "provider_config.json"),
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "deepseek-timeout",
                providerName: "DeepSeek",
                enabled: true,
                config: {
                  access: { type: "api-key", apiKey: secretDeepSeek },
                  api: { type: "openai-chat-completions", baseUrl: "https://api.deepseek.com" },
                  modelOrder: ["deepseek-chat"],
                },
              },
              {
                providerId: "inferera-relay",
                providerName: "Inferera",
                enabled: true,
                config: {
                  access: { type: "api-key", apiKey: secretRelay },
                  api: { type: "openai-chat-completions", baseUrl: "https://api.inferera.com/v1" },
                  modelOrder: ["claude-sonnet-4"],
                },
              },
            ],
          },
        },
      }),
      "utf8"
    );

    // JSONC config for OpenCode with comments and trailing commas + DeepSeek success + OpenRouter 401
    await writeFile(
      path.join(home, ".config", "opencode", "opencode.jsonc"),
      `{
        // default model
        "model": "deepseek/deepseek-chat",
        "provider": {
          "deepseek": { "options": { "apiKey": "${secretDeepSeek}" } },
          "openrouter": { "options": { "apiKey": "${secretOpenRouter}" } },
        },
      }`,
      "utf8"
    );

    const mockFetch = async (url, opts) => {
      if (url === "https://api.deepseek.com/user/balance") {
        // Abort / timeout for zcode test or return ok? Let's differentiate by checking if signal aborts or test 401 vs ok
        if (opts?.headers?.Authorization?.includes(secretDeepSeek)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              is_available: true,
              balance_infos: [{ currency: "CNY", total_balance: "110.50" }],
            }),
          };
        }
      }
      if (url === "https://openrouter.ai/api/v1/key") {
        return { ok: false, status: 401, json: async () => ({ error: `invalid ${secretOpenRouter}` }) };
      }
      throw new Error("unexpected");
    };

    // Also verify timeout handling directly via collectZCodeQuota with slow fetch
    const { collectZCodeQuota } = await import("../src/ui/engine-quota.js");
    const timedOutZCode = await collectZCodeQuota({
      homeDir: home,
      env: {},
      timeoutMs: 40,
      fetchFn: () => new Promise(() => {}),
    });
    assert.equal(timedOutZCode.quotaStatus, "third_party_only");
    assert.equal(timedOutZCode.providers.length, 2);
    assert.equal(timedOutZCode.providers[0].quotaStatus, "error");
    assert.equal(timedOutZCode.providers[0].errorCode, "timeout");
    assert.equal(timedOutZCode.providers[1].quotaStatus, "not_exposed");

    const fakeHub = {
      events: { on() {}, off() {} },
      probeEngines: () => [
        { engine: "zcode", installed: true, available: true },
        { engine: "opencode", installed: true, available: true },
      ],
      providers: new Map(),
      store: { listRegistered: () => [], listTasks: () => [], baseDir: path.join(home, "hub") },
    };
    const cfg = createRuntimeConfig({ cwd: repo, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });
    const ctl = createSessionController({ config: cfg, agentHub: fakeHub, homeDir: home, dbPath: null, env: {}, fetchFn: mockFetch });
    t.after(() => ctl.close());

    const quota = await ctl.getQuotaOverview({ refresh: true });
    const serialized = JSON.stringify(quota);
    assert.equal(serialized.includes(secretDeepSeek), false);
    assert.equal(serialized.includes(secretOpenRouter), false);
    assert.equal(serialized.includes(secretRelay), false);

    const zq = quota.engines.find((e) => e.engine === "zcode");
    assert.equal(zq?.quotaStatus, "third_party_only");
    assert.equal(zq?.officialAuth?.loggedIn, false);
    assert.equal(zq?.providers?.length, 2);
    assert.equal(zq?.providers?.[0]?.quotaText, "¥110.50");

    const oq = quota.engines.find((e) => e.engine === "opencode");
    assert.equal(oq?.quotaStatus, "third_party_only");
    assert.equal(oq?.providers?.length, 2);
    assert.equal(oq?.providers?.find((p) => p.id === "deepseek")?.quotaText, "¥110.50");
    assert.equal(oq?.providers?.find((p) => p.id === "openrouter")?.errorCode, "auth_failed");
    assert.equal(oq?.providers?.find((p) => p.id === "openrouter")?.httpStatus, 401);
  }

  // Case 3: Completely unauthenticated ZCode & OpenCode
  {
    const home = await realpath(await temporary(t));
    const repo = path.join(home, "repo");
    await mkdir(repo, { recursive: true });
    const fakeHub = {
      events: { on() {}, off() {} },
      probeEngines: () => [
        { engine: "zcode", installed: true, available: false },
        { engine: "opencode", installed: true, available: false },
      ],
      providers: new Map(),
      store: { listRegistered: () => [], listTasks: () => [], baseDir: path.join(home, "hub") },
    };
    const cfg = createRuntimeConfig({ cwd: repo, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });
    const ctl = createSessionController({ config: cfg, agentHub: fakeHub, homeDir: home, dbPath: null, env: {} });
    t.after(() => ctl.close());

    const quota = await ctl.getQuotaOverview({ refresh: true });
    const zq = quota.engines.find((e) => e.engine === "zcode");
    const oq = quota.engines.find((e) => e.engine === "opencode");
    assert.equal(zq?.quotaStatus, "unauthenticated");
    assert.equal(zq?.providers?.length, 0);
    assert.equal(oq?.quotaStatus, "unauthenticated");
    assert.equal(oq?.providers?.length, 0);
  }
});

test("tool-normalizer unifies cross-platform file reads, images, edits, shell commands, search hits, and inbound collab headers", async () => {
  const { parseInboundCollabHeader } = await import("../src/ui/tool-normalizer.js");

  // 1. Read file across platforms -> clean basename + line range + openFilePath
  const read1 = normalizeToolStep(
    { id: "r1", name: "view_file", arguments: { AbsolutePath: "/repo/desktop/runtime-manager.cjs", StartLine: 42, EndLine: 88 } },
    "/repo"
  );
  assert.equal(read1.variant, "read");
  assert.equal(read1.canonicalName, "read_file");
  assert.equal(read1.target, "runtime-manager.cjs:42-88");
  assert.equal(read1.openFilePath, "/repo/desktop/runtime-manager.cjs");

  const readCat = normalizeToolStep(
    { id: "r2", name: "read_file_content", arguments: { file_path: "src/ui/api.js", offset: 10, limit: 20 } },
    "/repo"
  );
  assert.equal(readCat.variant, "read");
  assert.equal(readCat.target, "api.js:10-29");
  assert.equal(readCat.openFilePath, "/repo/src/ui/api.js");

  // 2. Image files via view_file / read_image / inspect_image -> "image" variant
  assert.equal(classifyToolVariant("read_image"), "image");
  assert.equal(classifyToolVariant("inspect_image"), "image");
  assert.equal(classifyToolVariant("view_file", { AbsolutePath: "/repo/screenshots/preview.webp" }), "image");
  const imgStep = normalizeToolStep(
    { id: "img1", name: "view_file", arguments: { AbsolutePath: "/repo/screenshots/preview.webp" } },
    "/repo"
  );
  assert.equal(imgStep.variant, "image");
  assert.equal(imgStep.canonicalName, "view_image");
  assert.equal(imgStep.target, "preview.webp");
  assert.equal(imgStep.openFilePath, "/repo/screenshots/preview.webp");

  // 3. Edit & Write across Antigravity / Claude / agy-fast
  const multiReplace = normalizeToolStep(
    {
      id: "e1",
      name: "multi_replace_file_content",
      arguments: {
        TargetFile: "/repo/src/ui/app.js",
        ReplacementChunks: [
          { StartLine: 10, TargetContent: "const a = 1;\nconst b = 2;", ReplacementContent: "const a = 1;\nconst b = 3;" },
          { StartLine: 50, TargetContent: "oldCall();", ReplacementContent: "newCall();\nextraCall();" },
        ],
      },
    },
    "/repo"
  );
  assert.equal(multiReplace.variant, "edit");
  assert.equal(multiReplace.target, "app.js");
  assert.equal(multiReplace.diffAdded, 3);
  assert.equal(multiReplace.diffRemoved, 2);
  assert.equal(multiReplace.isDiff, true);

  const writeAgy = normalizeToolStep(
    {
      id: "w1",
      name: "write_to_file",
      arguments: { TargetFile: "/repo/src/ui/new.js", CodeContent: "export const x = 1;\nexport const y = 2;\n" },
    },
    "/repo"
  );
  assert.equal(writeAgy.variant, "write");
  assert.equal(writeAgy.target, "new.js");
  assert.equal(writeAgy.diffAdded, 3);

  // 4. Shell unwrap & concise first line + exit code
  const shStep = normalizeToolStep(
    {
      id: "b1",
      name: "Bash",
      arguments: { command: "bash -lc 'npm run check\necho done'" },
      output: "Syntax OK\n[exit code: 0]",
    },
    "/repo"
  );
  assert.equal(shStep.variant, "bash");
  assert.equal(shStep.target, "npm run check");
  assert.equal(shStep.exitCode, 0);

  // 5. Search hits extraction
  const srchStep = normalizeToolStep(
    {
      id: "s1",
      name: "grep_search",
      arguments: { Query: "process_group", SearchPath: "/repo/src/ui" },
      output: "Found 12 matches in 3 files",
    },
    "/repo"
  );
  assert.equal(srchStep.variant, "search");
  assert.equal(srchStep.stats.hits, 12);

  // 6. Inbound cross-session header parsing
  const parsedTask = parseInboundCollabHeader("[Task tsk_99 | from: codex:019c1234 | reply_to: codex:019c1234]\nRun tests now");
  assert.equal(parsedTask.taskId, "tsk_99");
  assert.equal(parsedTask.fromRef, "codex:019c1234");
  assert.equal(parsedTask.bodyText, "Run tests now");

  const parsedFrom = parseInboundCollabHeader("[FROM antigravity:9dc3b77d] Review diff");
  assert.equal(parsedFrom.fromRef, "antigravity:9dc3b77d");
  assert.equal(parsedFrom.bodyText, "Review diff");
});

test("turn-folding collapses thinking, stage replies, and tools into one process_group per turn and merges cross-session peer polling", async () => {
  const { buildSessionCollaborationContext } = await import("../src/ui/collab-nodes.js");
  const { foldTimelineItems } = await import("../src/ui/turn-folding.js");

  const childId = "codex:019c0000-0000-7000-8000-000000000002";
  const parentId = "antigravity:9dc30000-0000-7000-8000-000000000001";
  const collabCtx = buildSessionCollaborationContext({
    sessions: [
      { id: parentId, sessionId: "9dc30000-0000-7000-8000-000000000001", engine: "antigravity", title: "Parent Planner", status: "ready" },
      { id: childId, sessionId: "019c0000-0000-7000-8000-000000000002", engine: "codex", title: "Codex Test Runner", status: "ready" },
    ],
    tasks: [
      {
        taskId: "tsk_sub_1",
        engine: "codex",
        sessionId: "019c0000-0000-7000-8000-000000000002",
        fromAgent: parentId,
        fromSession: "9dc30000-0000-7000-8000-000000000001",
        title: "Codex Test Runner",
        status: "completed",
      },
    ],
  });

  // Verify sidebar collab summary badges
  assert.equal(collabCtx.collabSummaryBySession.get(parentId).dispatchedCount, 1);
  assert.equal(collabCtx.collabSummaryBySession.get(childId).receivedCount, 1);

  const rawItems = [
    { kind: "user", text: "[Task tsk_in_0 | from: codex:019c0000]\nCheck and delegate tests", time: "2026-12-10T10:00:00.000Z" },
    { kind: "thinking", text: "Let me read the file and delegate the test run.", time: "2026-12-10T10:00:01.000Z" },
    { kind: "assistant", text: "Reading runtime config first...", isStageReply: true, time: "2026-12-10T10:00:02.000Z" },
    { kind: "tool", name: "view_file", arguments: { AbsolutePath: "/repo/src/server.js", StartLine: 1, EndLine: 50 }, output: "content...", time: "2026-12-10T10:00:03.000Z" },
    { kind: "assistant", text: "Now dispatching to Codex...", isStageReply: true, time: "2026-12-10T10:00:04.000Z" },
    { kind: "tool", id: "c1", name: "agent_dispatch", arguments: { target: childId, prompt: "Run npm test" }, output: JSON.stringify({ ok: true, task: { taskId: "tsk_sub_1", sessionId: "019c0000-0000-7000-8000-000000000002", engine: "codex", status: "working" } }), time: "2026-12-10T10:00:05.000Z" },
    { kind: "tool", id: "c2", name: "agent_result", arguments: { task_id: "tsk_sub_1", action: "status" }, output: JSON.stringify({ ok: true, task: { taskId: "tsk_sub_1", status: "working" } }), time: "2026-12-10T10:00:06.000Z" },
    { kind: "tool", id: "c3", name: "agent_notify", arguments: { to_agent: childId, message: "Include perf suite" }, output: JSON.stringify({ ok: true }), time: "2026-12-10T10:00:07.000Z" },
    { kind: "tool", id: "c4", name: "agent_result", arguments: { task_id: "tsk_sub_1", action: "output" }, output: JSON.stringify({ ok: true, task: { taskId: "tsk_sub_1", status: "completed" } }), time: "2026-12-10T10:00:08.000Z" },
    { kind: "assistant", text: "All tests passed cleanly.", isStageReply: false, time: "2026-12-10T10:00:09.000Z" },
  ];

  const folded = foldTimelineItems(rawItems, {
    sessionStatus: "ready",
    cwd: "/repo",
    collabCtx,
    currentSessionId: parentId,
  });

  // Clean 3-part turn: [user, ONE process_group, final assistant]
  assert.equal(folded.length, 3);
  assert.equal(folded[0].kind, "user");
  assert.equal(folded[0].text, "Check and delegate tests");
  assert.equal(folded[0].inboundCollab.fromId, childId);
  assert.equal(folded[0].inboundCollab.canNavigate, true);

  const pg = folded[1];
  assert.equal(pg.kind, "process_group");
  assert.equal(pg.active, false);
  assert.equal(pg.hasFinalOutput, true);
  assert.equal(pg.thinkingCount, 1);
  assert.equal(pg.commentaryCount, 2);
  // 1 read_file + 1 merged collab node = 2 operations (instead of 4 unmerged collab JSON calls + 2 stage bubbles!)
  assert.equal(pg.count, 2);
  const collabNode = pg.steps.find((s) => s.stepKind === "collab");
  assert.ok(collabNode, "repeated dispatch/poll/notify calls to same peer must merge into one collab node");
  assert.equal(collabNode.collab.callCount, 4);
  assert.equal(collabNode.collab.pollCount, 2);
  assert.equal(collabNode.collab.notifyCount, 1);
  assert.equal(collabNode.collab.dispatchCount, 1);
  assert.equal(collabNode.collab.direction, "roundtrip");
  assert.equal(collabNode.collab.peerId, childId);
  assert.equal(collabNode.collab.peerTitle, "Codex Test Runner");
  assert.equal(collabNode.collab.canNavigate, true);
  assert.equal(collabNode.collab.events.length, 4);

  assert.equal(folded[2].kind, "assistant");
  assert.equal(folded[2].text, "All tests passed cleanly.");

  // Live running turn before final answer stays active: true
  const liveFolded = foldTimelineItems(rawItems.slice(0, 6), {
    sessionStatus: "running",
    cwd: "/repo",
    collabCtx,
    currentSessionId: parentId,
  });
  assert.equal(liveFolded.length, 2);
  assert.equal(liveFolded[1].kind, "process_group");
  assert.equal(liveFolded[1].active, true);
});

test("/api/ui/sessions?detail=<id> strips heavy step payloads (>80% size drop) and serves &step=<stepId> from memory & SQLite cache", async (t) => {
  const { createServer: createHttpServer } = await import("node:http");
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createAuthService } = await import("../src/core/auth.js");
  const { createAuditLogger } = await import("../src/core/audit.js");
  const { createAgentHub } = await import("../src/agents/hub.js");
  const { createUiRouter } = await import("../src/ui/api.js");

  const dir = await realpath(await temporary(t));
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  const sid = "019f1111-2222-7333-8444-555555555555";
  await mkdir(path.join(home, ".codex", "sessions", "2026", "12", "10"), { recursive: true });
  await mkdir(repo, { recursive: true });

  const hugeOutput = Array.from({ length: 240 }, (_, i) => `line-${i}: ${"x".repeat(60)}`).join("\n");
  const hugeThinking = Array.from({ length: 40 }, (_, i) => `Reasoning step ${i}: analyzing module boundaries.`).join("\n");
  const rolloutPath = path.join(home, ".codex", "sessions", "2026", "12", "10", `rollout-2026-12-10T10-00-00-${sid}.jsonl`);
  await writeFile(
    rolloutPath,
    [
      JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: repo } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-10T10:00:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run big diagnostics" }] } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-10T10:00:01.000Z", payload: { type: "reasoning", summary: [{ text: hugeThinking }] } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-10T10:00:02.000Z", payload: { type: "function_call", call_id: "call_big_bash", name: "run_shell", arguments: JSON.stringify({ command: "node big-diag.mjs" }) } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-10T10:00:05.000Z", payload: { type: "function_call_output", call_id: "call_big_bash", output: JSON.stringify({ output: hugeOutput, metadata: { exit_code: 0, duration_seconds: 1.2 } }) } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-10T10:00:06.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Diagnostics finished." }] } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-12-10T10:00:06.100Z", payload: { type: "task_complete", last_agent_message: "Diagnostics finished." } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const startRouter = async () => {
    const config = createRuntimeConfig({
      cwd: repo,
      env: { SECRET_KEY: "step-lazy-secret-1234", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: repo },
    });
    const auth = createAuthService({ config });
    const audit = createAuditLogger({ auditDir: config.state.auditDir });
    const hub = createAgentHub({
      baseDir: path.join(home, "hub"),
      homeDir: home,
      defaultCwd: repo,
      getAllowedRoots: () => [repo],
      resolveAllowedCwd: async (p) => p || repo,
      audit: async () => {},
      providers: new Map(),
    });
    const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
    const srv = createHttpServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      void router.handle(req, res, u);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    return {
      origin: `http://127.0.0.1:${srv.address().port}`,
      close: async () => {
        router.close();
        await hub.close();
        srv.closeAllConnections?.();
        await new Promise((r) => srv.close(() => r()));
      },
    };
  };

  const s1 = await startRouter();
  t.after(() => s1.close());
  const detailKey = encodeURIComponent(`codex:${sid}`);

  const fullRes = await (await fetch(`${s1.origin}/api/ui/sessions?detail=${detailKey}&includeStepDetails=1`)).text();
  const slimResText = await (await fetch(`${s1.origin}/api/ui/sessions?detail=${detailKey}`)).text();
  assert.ok(slimResText.length < fullRes.length * 0.35, `Expected >65-80% payload reduction, got slim=${slimResText.length} vs full=${fullRes.length}`);

  const slimJson = JSON.parse(slimResText);
  const pg = slimJson.session.timeline.find((x) => x.kind === "process_group");
  assert.ok(pg);
  const bashStep = pg.steps.find((s) => s.stepKind === "tool");
  assert.equal(bashStep.stepId, "call_big_bash");
  assert.equal(bashStep.category, "bash");
  assert.equal(bashStep.canonicalName, "run_shell");
  assert.equal(bashStep.target, "node big-diag.mjs");
  assert.equal(bashStep.hasDetail, true);
  assert.ok(bashStep.payloadBytes > 2000);
  assert.equal(bashStep.inputPreview, undefined);
  assert.equal(bashStep.outputPreview, undefined);

  // First step fetch hits memory cache
  const stepRes1 = await (await fetch(`${s1.origin}/api/ui/sessions?detail=${detailKey}&step=call_big_bash`)).json();
  assert.equal(stepRes1.ok, true);
  assert.equal(stepRes1.step.cached, "memory");
  assert.match(stepRes1.step.inputPreview, /node big-diag\.mjs/);
  assert.match(stepRes1.step.outputPreview, /line-0:/);

  // Fresh router with same homeDir hits SQLite cache directly
  await s1.close();
  const s2 = await startRouter();
  t.after(() => s2.close());
  const stepRes2 = await (await fetch(`${s2.origin}/api/ui/sessions?detail=${detailKey}&step=call_big_bash`)).json();
  assert.equal(stepRes2.ok, true);
  assert.equal(stepRes2.step.cached, "sqlite");
  assert.match(stepRes2.step.outputPreview, /line-0:/);
});

test("shared quota service enforces minute cache hit, single-flight dedup, forceRefresh, and per-engine timeout", async (t) => {
  const { createQuotaService } = await import("../src/ui/engine-quota.js");

  const home = await realpath(await temporary(t));
  const fakeAgyBin = path.join(home, process.platform === "win32" ? "agy.exe" : "agy");
  await writeFile(fakeAgyBin, "", "utf8");

  let agyCalls = 0;
  let releaseSlowFetch;
  const service = createQuotaService({
    homeDir: home,
    env: { AGY_BIN: fakeAgyBin },
    cacheTtlMs: 120_000,
    refreshIntervalMs: 60_000,
    perEngineTimeoutMs: 120,
    getProbes: () => [{ engine: "antigravity", installed: true, available: true, hasAgyCli: true, executable: fakeAgyBin }],
    execFileFn: async () => {
      agyCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return {
        stdout: JSON.stringify({
          command: {
            data: {
              groups: [
                {
                  name: "Claude",
                  buckets: [{ id: "c1", name: "Claude 4.5", window: "5h", remaining_fraction: 0.82, reset_time: "2026-12-11T12:00:00Z" }],
                },
              ],
            },
          },
        }),
      };
    },
    fetchFn: () => new Promise((r) => { releaseSlowFetch = r; }),
  });
  t.after(() => {
    releaseSlowFetch?.({ ok: false, status: 500, json: async () => ({}) });
    service.close();
  });

  // Concurrent calls coalesce into a single collection (single-flight)
  const [r1, r2] = await Promise.all([service.getOverview(), service.getOverview()]);
  assert.equal(agyCalls, 1);
  assert.equal(r1.engines[0].quotaStatus, "ok");
  assert.equal(r2.engines[0].quotaStatus, "ok");

  // Subsequent normal call hits minute-level memory cache without re-running execFileFn
  const r3 = await service.getOverview();
  assert.equal(agyCalls, 1);
  assert.equal(r3.cacheHit, true);

  // Explicit forceRefresh bypasses cache
  const r4 = await service.getOverview({ forceRefresh: true });
  assert.equal(agyCalls, 2);
  assert.equal(r4.cacheHit, false);

  // Per-engine timeout prevents hanging execFileFn from blocking getOverview
  const timeoutService = createQuotaService({
    homeDir: home,
    env: { AGY_BIN: fakeAgyBin },
    perEngineTimeoutMs: 50,
    autoStart: false,
    getProbes: () => [{ engine: "antigravity", installed: true, available: true, hasAgyCli: true, executable: fakeAgyBin }],
    execFileFn: () => new Promise(() => {}),
  });
  t.after(() => timeoutService.close());
  const tStart = Date.now();
  const timedOut = await timeoutService.getOverview();
  assert.ok(Date.now() - tStart < 500, "per-engine timeout must bound getOverview");
  assert.equal(timedOut.engines[0].quotaStatus, "unavailable");
  assert.equal(timedOut.engines[0].error, "timeout");
});

test("agent_list exposes compact sanitized quota, respects bounded cold-start wait, and redacts secrets", async (t) => {
  const { createAgentHub } = await import("../src/agents/hub.js");
  const { createQuotaService } = await import("../src/ui/engine-quota.js");

  const home = await realpath(await temporary(t));
  const repo = path.join(home, "repo");
  const codexDay = path.join(home, ".codex", "sessions", "2026", "12", "11");
  const zcodeV2 = path.join(home, ".zcode", "v2");
  await mkdir(repo, { recursive: true });
  await mkdir(codexDay, { recursive: true });
  await mkdir(zcodeV2, { recursive: true });

  const secretKey = "sk-zcode-secret-agent-list-998877";
  await writeFile(
    path.join(codexDay, "rollout-2026-12-11-019c8888-0000-7000-8000-000000000009.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { id: "019c8888-0000-7000-8000-000000000009", cwd: repo } }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "pro",
            primary: { used_percent: 30, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 1800 },
            secondary: { used_percent: 12, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86400 },
          },
        },
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    path.join(zcodeV2, "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "deepseek-tp",
              providerName: "DeepSeek",
              enabled: true,
              config: {
                access: { type: "api-key", apiKey: secretKey },
                api: { type: "openai-chat-completions", baseUrl: "https://api.deepseek.com" },
                modelOrder: ["deepseek-chat"],
              },
            },
          ],
        },
      },
    }),
    "utf8"
  );

  const providers = new Map([
    ["codex", { probe: () => ({ engine: "codex", installed: true, available: true, supportsPush: true }) }],
    ["zcode", { probe: () => ({ engine: "zcode", installed: true, available: true, supportsPush: false }) }],
    ["claude", { probe: () => ({ engine: "claude", installed: true, available: false, issue: "not_logged_in", nextStep: "login", supportsPush: false }) }],
  ]);

  let hubQuotaService;
  const mockFetch = async (url) => {
    if (url === "https://api.deepseek.com/user/balance") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "66.00" }] }),
      };
    }
    throw new Error(`unexpected ${secretKey}`);
  };

  const hub = createAgentHub({
    baseDir: path.join(home, "hub"),
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async () => repo,
    providers,
    quotaWaitMs: 1500,
    quotaService: (hubQuotaService = createQuotaService({
      homeDir: home,
      fetchFn: mockFetch,
      autoStart: false,
      getProbes: () => Array.from(providers.values(), (p) => p.probe()),
    })),
  });
  t.after(() => hub.close());

  const res = await hub.listAgents({ include_sessions: false });
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes(secretKey), false, "agent_list must never leak plaintext API keys");

  const codexEng = res.engines.find((e) => e.engine === "codex");
  assert.equal(codexEng?.quota?.status, "ok");
  assert.equal(codexEng?.quota?.planType, "pro");
  assert.equal(codexEng?.quota?.tiers?.length, 2);
  assert.deepEqual(
    codexEng.quota.tiers.map((x) => ({ label: x.label, remainingPct: x.remainingPct, usedPct: x.usedPct })),
    [
      { label: "5h", remainingPct: 70, usedPct: 30 },
      { label: "7d", remainingPct: 88, usedPct: 12 },
    ]
  );

  const zcodeEng = res.engines.find((e) => e.engine === "zcode");
  assert.equal(zcodeEng?.quota?.status, "third_party_only");
  assert.equal(zcodeEng?.quota?.providers?.[0]?.quotaText, "¥66");

  const claudeEng = res.engines.find((e) => e.engine === "claude");
  assert.equal(claudeEng?.quota?.status, "unauthenticated");

  // Cold-start bounded timeout fallback: slow collector must not stall agent_list
  let finishSlow;
  const slowHome = await realpath(await temporary(t));
  const slowProviders = new Map([
    ["antigravity", { probe: () => ({ engine: "antigravity", installed: true, available: true, hasAgyCli: true, executable: "/fake/agy" }) }],
    ["claude", { probe: () => ({ engine: "claude", installed: true, available: false, issue: "not_logged_in", nextStep: "login" }) }],
  ]);
  const slowService = createQuotaService({
    homeDir: slowHome,
    autoStart: false,
    perEngineTimeoutMs: 5000,
    fetchFn: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    getProbes: () => Array.from(slowProviders.values(), (p) => p.probe()),
    execFileFn: () =>
      new Promise((resolve) => {
        finishSlow = () =>
          resolve({
            stdout: JSON.stringify({
              command: { data: { groups: [{ name: "Gemini", buckets: [{ id: "g1", window: "5h", remaining_fraction: 0.9 }] }] } },
            }),
          });
      }),
  });
  const slowHub = createAgentHub({
    baseDir: path.join(slowHome, "hub-slow"),
    homeDir: slowHome,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async () => repo,
    providers: slowProviders,
    quotaWaitMs: 60,
    quotaService: slowService,
  });
  t.after(() => slowHub.close());

  const t0 = Date.now();
  const fastFallback = await slowHub.listAgents({ include_sessions: false });
  assert.ok(Date.now() - t0 < 500, "agent_list must return within cold-start wait budget");
  assert.equal(fastFallback.engines.find((e) => e.engine === "antigravity")?.quota?.status, "unavailable");
  assert.equal(fastFallback.engines.find((e) => e.engine === "claude")?.quota?.status, "unauthenticated");

  // Once the background inflight completes, subsequent agent_list immediately hits cache
  finishSlow?.();
  await new Promise((r) => setTimeout(r, 40));
  const warmed = await slowHub.listAgents({ include_sessions: false });
  assert.equal(warmed.engines.find((e) => e.engine === "antigravity")?.quota?.status, "ok");
  assert.equal(warmed.engines.find((e) => e.engine === "antigravity")?.quota?.tiers?.[0]?.remainingPct, 90);
});

test("unified layered quota ring mapper handles multi-layer pools, severity colors, and restrained dashed states", async () => {
  const { mapEngineQuotaToRingModel, computeConcentricRingLayout } = await import(
    "../desktop/renderer-src/lib/quota-rings.js"
  );

  // 1. Codex 5h + 7d dual concentric rings with warning threshold
  const codexModel = mapEngineQuotaToRingModel(
    {
      engine: "codex",
      quotaSupported: true,
      quotaStatus: "ok",
      planType: "plus",
      buckets: [
        { id: "p", window: "5h", remainingPercent: 28, usedPercent: 72, resetAt: "2026-12-11T15:00:00Z" },
        { id: "s", window: "7d", remainingPercent: 85, usedPercent: 15, resetAt: "2026-12-18T00:00:00Z" },
      ],
      usageSummary: { sessionCount: 5, latestModel: "gpt-5.3-codex", totalTokensObserved: 24500 },
    },
    { engineNames: { codex: "Codex" } }
  );
  assert.equal(codexModel.mode, "layered");
  assert.equal(codexModel.layers.length, 2);
  assert.equal(codexModel.centerPrimary, "28%");
  assert.equal(codexModel.centerSecondary, "5小时");
  assert.equal(codexModel.layers[0].tone, "warn");
  assert.equal(codexModel.layers[1].tone, "ok");
  assert.ok(codexModel.layers[0].r > codexModel.layers[1].r);

  const codexEnModel = mapEngineQuotaToRingModel(
    {
      engine: "codex",
      quotaSupported: true,
      quotaStatus: "ok",
      planType: "plus",
      buckets: [{ id: "p", window: "5h", remainingPercent: 28, usedPercent: 72 }],
    },
    { engineNames: { codex: "Codex" }, uiLocale: "en" }
  );
  assert.equal(codexEnModel.centerSecondary, "5h");

  // 2. Antigravity multi-pool caps concentric rings at 4 and tracks extraTierCount
  const agModel = mapEngineQuotaToRingModel({
    engine: "antigravity",
    quotaSupported: true,
    quotaStatus: "ok",
    groups: [
      {
        name: "Claude",
        buckets: [
          { id: "1", name: "Sonnet", window: "5h", remainingPercent: 92 },
          { id: "2", name: "Opus", window: "5h", remainingPercent: 10 },
        ],
      },
      {
        name: "Gemini",
        buckets: [
          { id: "3", name: "Pro", window: "5h", remainingPercent: 64 },
          { id: "4", name: "Flash", window: "5h", remainingPercent: 78 },
          { id: "5", name: "Lite", window: "5h", remainingPercent: 88 },
        ],
      },
    ],
  });
  assert.equal(agModel.mode, "layered");
  assert.equal(agModel.layers.length, 4);
  assert.equal(agModel.extraTierCount, 1);
  assert.equal(agModel.layers[1].tone, "err");
  assert.equal(computeConcentricRingLayout(4).length, 4);

  // 3. Unauthenticated, third-party-only, and local observed dashed states
  const unauthModel = mapEngineQuotaToRingModel({ engine: "zcode", quotaStatus: "unauthenticated", providers: [] });
  assert.equal(unauthModel.mode, "dashed");
  assert.equal(unauthModel.dashedTone, "muted");
  assert.equal(unauthModel.centerPrimary, "未登录");

  const tpModel = mapEngineQuotaToRingModel({
    engine: "opencode",
    quotaStatus: "third_party_only",
    providers: [
      { id: "ds", name: "DeepSeek", sourceType: "third_party", quotaStatus: "ok", quotaText: "¥110.50" },
      { id: "or", name: "OpenRouter", sourceType: "third_party", quotaStatus: "not_exposed" },
    ],
  });
  assert.equal(tpModel.mode, "dashed");
  assert.equal(tpModel.dashedTone, "accent-muted");
  assert.equal(tpModel.centerPrimary, "第三方");
  assert.equal(tpModel.centerSecondary, "2 源");

  const obsModel = mapEngineQuotaToRingModel({
    engine: "claude",
    quotaStatus: "not_exposed",
    usageSummary: { sessionCount: 3, totalTokensObserved: 15200 },
  });
  assert.equal(obsModel.mode, "dashed");
  assert.equal(obsModel.centerPrimary, "本地观测");
  assert.equal(obsModel.centerSecondary, "15K");
});

test("large JSONL (>2.5MB) cold tail fast-path beats full parse by >= 5x and stays under 30ms", async (t) => {
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createSessionController } = await import("../src/ui/sessions.js");
  const { clearTailHotCache } = await import("../src/ui/sessions/io-cache.js");

  const home = await realpath(await temporary(t));
  const repo = path.join(home, "workspace", "big-bench");
  await mkdir(repo, { recursive: true });
  const agSid = "88889999-aaaa-4bbb-8ccc-ddddeeeeffff";
  const agLog = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agLog), { recursive: true });
  await writeFile(path.join(home, ".gemini", "antigravity", "brain", agSid, "metadata.json"), JSON.stringify({ workspace: repo }), "utf8");

  const pad = "B".repeat(4000);
  const rows = [];
  for (let i = 1; i <= 650; i += 1) {
    rows.push(JSON.stringify({ source: "USER", type: "USER_INPUT", content: i === 1 ? "Benchmark Root Title" : `Msg ${i}` }));
    rows.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: `Reply ${i} ${pad}`,
        tool_calls: [{ id: `tc_${i}`, name: "read_file", args: { Path: path.join(repo, "x.js") }, status: "DONE" }],
      })
    );
    rows.push(JSON.stringify({ type: "TOOL_RESPONSE", tool_call_id: `tc_${i}`, content: `Tool out ${i} ${pad}` }));
  }
  await writeFile(agLog, rows.join("\n") + "\n", "utf8");

  const config = createRuntimeConfig({ cwd: repo, env: { ALLOW_AGENTS: "1", LOCAL_CONTROL_ROOTS: home } });
  const fakeHub = {
    events: { on() {}, off() {} },
    probeEngines: () => [{ engine: "antigravity", installed: true, available: true }],
    store: { baseDir: path.join(home, "hub"), listTasks: () => [], listRegistered: () => [], getTask: () => null },
  };
  const ctl = createSessionController({ config, agentHub: fakeHub, homeDir: home, dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite") });
  t.after(() => ctl.close());
  ctl.listSessions({ force: true });

  clearTailHotCache();
  const tFull0 = performance.now();
  const fullRes = ctl.getSessionDetail(`antigravity:${agSid}`, { limit: 15, forceFullParse: true, bypassTurnCache: true });
  const fullMs = performance.now() - tFull0;
  assert.ok(fullRes.session.totalTurns > 1000);

  // Measure cold tail fast-path on a fresh controller (uncached SQLite & memory)
  const ctl2 = createSessionController({
    config,
    agentHub: fakeHub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache-tail.sqlite"),
  });
  t.after(() => ctl2.close());
  ctl2.listSessions({ force: true });

  const tailSamples = [];
  let tailRes = null;
  for (let sampleIdx = 0; sampleIdx < 3; sampleIdx += 1) {
    clearTailHotCache();
    const tTail0 = performance.now();
    tailRes = ctl2.getSessionDetail(`antigravity:${agSid}`, { limit: 15 });
    tailSamples.push(performance.now() - tTail0);
  }
  const tailMs = Math.min(...tailSamples);

  assert.equal(tailRes.session.timeline.length, 15);
  assert.equal(tailRes.session.hasMore, true);
  assert.equal(tailRes.session.title, "Benchmark Root Title");
  const maxTailMs = process.env.CI ? 100 : 30;
  assert.ok(
    tailMs < maxTailMs,
    `Expected tail fast-path < ${maxTailMs}ms, got best=${tailMs.toFixed(2)}ms (samples=[${tailSamples.map((v) => v.toFixed(2)).join(", ")}])`
  );
  assert.ok(
    fullMs / Math.max(0.1, tailMs) >= 5,
    `Expected >=5x speedup vs full parse (tail=${tailMs.toFixed(2)}ms full=${fullMs.toFixed(2)}ms)`
  );
});

test("mesh.mjs multi-target collab parsing, antigravity outboundCollabHints, turn-folding collab preservation, and TURNS_PARSER_VERSION=8", async (t) => {
  const {
    extractMeshCliCollabCalls,
    extractCollabHintsFromCall,
    extractCollabHintFromCall,
    normalizeToolStep,
  } = await import("../src/ui/tool-normalizer.js");
  const { buildSessionCollaborationContext, mergeCollabStepsInTurn } = await import("../src/ui/collab-nodes.js");
  const { foldTimelineItems } = await import("../src/ui/turn-folding.js");
  const { TURNS_PARSER_VERSION } = await import("../src/ui/sessions/io-cache.js");
  const { parseAntigravityEntries } = await import("../src/ui/sessions/antigravity.js");
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createSessionController } = await import("../src/ui/sessions.js");

  assert.equal(TURNS_PARSER_VERSION, 8);

  // 1. Chained PowerShell / Antigravity JSON-encoded mesh.mjs send commands + list ignore
  const chainedRaw = JSON.stringify(
    'node "C:\\Users\\quietphoenix\\.codex\\skills\\localmcp-mesh\\mesh.mjs" send "antigravity:cc312a09-c129-4608-9a95-7f6c0e55a42c" "通知A；不要推main" --title "锁通知A" --from "release-coordinator"; ' +
      'node "C:\\Users\\quietphoenix\\.codex\\skills\\localmcp-mesh\\mesh.mjs" send "antigravity:17c2cecb-1f9d-4fc7-b132-c5f00f499160" "通知B" --title "锁通知B" --from "release-coordinator"; ' +
      'node "C:\\Users\\quietphoenix\\.codex\\skills\\localmcp-mesh\\mesh.mjs" send "antigravity:24d35344-e19b-4814-a446-63b16d9301fe" "通知C" --title "锁通知C" --from "release-coordinator"'
  );
  const calls1 = extractMeshCliCollabCalls({ CommandLine: chainedRaw });
  assert.equal(calls1.length, 3);
  assert.deepEqual(
    calls1.map((c) => c.targetRef),
    [
      "antigravity:cc312a09-c129-4608-9a95-7f6c0e55a42c",
      "antigravity:17c2cecb-1f9d-4fc7-b132-c5f00f499160",
      "antigravity:24d35344-e19b-4814-a446-63b16d9301fe",
    ]
  );
  assert.equal(calls1[0].engine, "antigravity");
  assert.equal(calls1[0].title, "锁通知A");
  assert.equal(calls1[0].fromRef, "release-coordinator");
  assert.equal(calls1[0].message, "通知A；不要推main");

  // 2. Single/double quotes, PowerShell escaped \", named flags, dispatch/notify/result/inbox, list ignored
  const mixedCmd = [
    `node mesh.mjs list --limit 20`,
    `powershell -Command "node \\"C:\\\\mesh.mjs\\" dispatch --target codex:019c1111 --prompt \\"Run tests\\" --engine codex --title \\"CI\\" --from \\"coord\\""`,
    `bash -lc 'node /opt/localmcp-mesh/mesh.mjs notify --to claude:abc123 --message "Check diff" --from coord'`,
    `node mesh.mjs result --task tsk_998`,
    `node mesh.mjs inbox coord --all`,
  ].join(" && ");
  const calls2 = extractMeshCliCollabCalls(mixedCmd);
  assert.equal(calls2.length, 4);
  assert.equal(calls2[0].actionKind, "dispatch");
  assert.equal(calls2[0].targetRef, "codex:019c1111");
  assert.equal(calls2[0].engine, "codex");
  assert.equal(calls2[0].promptPreview, "Run tests");
  assert.equal(calls2[1].actionKind, "notify");
  assert.equal(calls2[1].targetRef, "claude:abc123");
  assert.equal(calls2[2].actionKind, "result");
  assert.equal(calls2[2].taskId, "tsk_998");
  assert.equal(calls2[3].actionKind, "inbox");
  assert.equal(calls2[3].direction, "inbound");
  assert.equal(calls2[3].fromRef, "coord");

  // 3. extractCollabHintsFromCall + extractCollabHintFromCall backward compatibility
  const hints = extractCollabHintsFromCall("run_command", { CommandLine: chainedRaw });
  assert.equal(hints.length, 3);
  assert.equal(hints[1].targetRef, "antigravity:17c2cecb-1f9d-4fc7-b132-c5f00f499160");
  assert.deepEqual(extractCollabHintFromCall("run_command", { CommandLine: chainedRaw }), hints[0]);
  assert.deepEqual(extractCollabHintsFromCall("run_command", { CommandLine: "node mesh.mjs inbox coord" }), []);

  // 4. mergeCollabStepsInTurn splits extraCalls into independent per-peer collab nodes
  const peerA = "antigravity:cc312a09-c129-4608-9a95-7f6c0e55a42c";
  const peerB = "antigravity:17c2cecb-1f9d-4fc7-b132-c5f00f499160";
  const peerC = "antigravity:24d35344-e19b-4814-a446-63b16d9301fe";
  const ctx = buildSessionCollaborationContext({
    sessions: [
      { id: peerA, sessionId: "cc312a09-c129-4608-9a95-7f6c0e55a42c", engine: "antigravity", title: "Skill Tags Billing", status: "ready" },
      { id: peerB, sessionId: "17c2cecb-1f9d-4fc7-b132-c5f00f499160", engine: "antigravity", title: "Canvas Live SSE", status: "ready" },
      { id: peerC, sessionId: "24d35344-e19b-4814-a446-63b16d9301fe", engine: "antigravity", title: "Spreadsheet Import", status: "ready" },
    ],
  });
  const step22 = normalizeToolStep({ id: "call_22", name: "run_command", arguments: { CommandLine: chainedRaw }, output: "OK" });
  assert.ok(step22.collab);
  assert.equal(step22.collab.extraCalls?.length, 2);
  const merged = mergeCollabStepsInTurn([{ kind: "tool", ...step22 }], ctx, { currentSessionId: "antigravity:d4d75673-2ad4-43f3-b515-cc0c8bf6432f" });
  assert.equal(merged.length, 3);
  assert.deepEqual(
    merged.map((m) => m.collab.peerTitle),
    ["Skill Tags Billing", "Canvas Live SSE", "Spreadsheet Import"]
  );
  assert.ok(merged[0].collab.events[0].inputPreview.includes("通知A"));
  assert.ok(!merged[0].collab.events[0].inputPreview.includes("通知B"), "Per-peer card detail must stay isolated");
  assert.ok(merged[1].collab.events[0].inputPreview.includes("通知B"));
  assert.ok(merged[2].collab.events[0].inputPreview.includes("通知C"));

  // 5. foldTimelineItems preserves early & late collab nodes past -48 truncation without duplicates
  const longRaw = [{ kind: "user", text: "Coordinate release" }];
  for (let i = 0; i < 115; i += 1) {
    if (i === 22) {
      longRaw.push({ kind: "tool", id: "early_multi", name: "run_command", arguments: { CommandLine: chainedRaw }, output: "OK" });
    } else if (i === 105) {
      longRaw.push({ kind: "tool", id: "late_single", name: "run_shell", arguments: { command: 'node mesh.mjs send "codex:019c1111" "Followup"' }, output: "OK" });
    } else {
      longRaw.push({ kind: "tool", id: `r_${i}`, name: "read_file", arguments: { path: `/repo/f${i}.js` }, output: "ok" });
    }
  }
  longRaw.push({ kind: "assistant", text: "Done coordinating.", isStageReply: false });
  const foldedLong = foldTimelineItems(longRaw, { sessionStatus: "ready", collabCtx: ctx });
  const pgLong = foldedLong.find((x) => x.kind === "process_group");
  assert.equal(pgLong.collabCount, 4);
  const keptCollabs = pgLong.steps.filter((s) => s.stepKind === "collab");
  assert.equal(keptCollabs.length, 4);
  assert.deepEqual(
    keptCollabs.slice(0, 3).map((c) => c.collab.peerId),
    [peerA, peerB, peerC]
  );

  // 6. Antigravity head/tail summary scan & sidebar badge + full detail controller integration
  const home = await realpath(await temporary(t));
  const agCoordSid = "d4d75673-2ad4-43f3-b515-cc0c8bf6432f";
  const makeAgLog = async (sid, lines) => {
    const p = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs", "transcript.jsonl");
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    return p;
  };
  await makeAgLog("cc312a09-c129-4608-9a95-7f6c0e55a42c", [{ type: "USER_INPUT", source: "USER", content: "Skill Tags Billing" }]);
  await makeAgLog("17c2cecb-1f9d-4fc7-b132-c5f00f499160", [{ type: "USER_INPUT", source: "USER", content: "Canvas Live SSE" }]);
  await makeAgLog("24d35344-e19b-4814-a446-63b16d9301fe", [{ type: "USER_INPUT", source: "USER", content: "Spreadsheet Import" }]);

  const coordLines = [{ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Release Coordinator" }];
  // Push step 22 past 32KB (around ~48KB) so head window >32KB coverage is exercised
  for (let i = 1; i <= 20; i += 1) {
    coordLines.push({
      step_index: i,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      content: `Step ${i} ${"x".repeat(2200)}`,
      tool_calls: [{ id: `t_${i}`, name: "read_file", args: { Path: "/repo/a.js" }, status: "DONE" }],
    });
  }
  coordLines.push({
    step_index: 22,
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    content: "Sending notices",
    tool_calls: [{ id: "tc_mesh", name: "run_command", args: { CommandLine: chainedRaw }, status: "DONE" }],
  });
  for (let i = 23; i <= 85; i += 1) {
    coordLines.push({
      step_index: i,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      content: `Step ${i} ${"y".repeat(600)}`,
      tool_calls: [{ id: `t_${i}`, name: "read_file", args: { Path: "/repo/b.js" }, status: "DONE" }],
    });
  }
  coordLines.push({ step_index: 86, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "All coordinated." });
  const coordLogPath = await makeAgLog(agCoordSid, coordLines);

  const summaryRes = parseAntigravityEntries(
    (await import("../src/ui/sessions/io-cache.js")).readJsonLinesWindow(coordLogPath, { headBytes: 131072, tailBytes: 65536 }),
    { id: agCoordSid, logFile: coordLogPath, mtimeMs: Date.now() - 120_000, size: 120000, needFull: false }
  );
  assert.equal(summaryRes.outboundCollabHints?.length, 3);

  const config = createRuntimeConfig({ cwd: home, env: { ALLOW_AGENTS: "1", LOCAL_CONTROL_ROOTS: home } });
  const fakeHub = {
    events: { on() {}, off() {} },
    probeEngines: () => [{ engine: "antigravity", installed: true, available: true }],
    store: { baseDir: path.join(home, "hub"), listTasks: () => [], listRegistered: () => [], getTask: () => null },
  };
  const ctl = createSessionController({ config, agentHub: fakeHub, homeDir: home, dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite") });
  t.after(() => ctl.close());

  const list = ctl.listSessions({ force: true });
  const coordMeta = list.sessions.find((s) => s.id === `antigravity:${agCoordSid}`);
  assert.equal(coordMeta?.collabSummary?.dispatchedCount, 3);
  assert.equal(coordMeta?.collabSummary?.peers?.length, 3);

  const detail = ctl.getSessionDetail(`antigravity:${agCoordSid}`, { limit: 15 });
  const detailPg = detail.session.timeline.find((x) => x.kind === "process_group");
  assert.equal(detailPg.settled, true);
  assert.equal(detailPg.collabCount, 3);
  const detailCollabs = detailPg.steps.filter((s) => s.stepKind === "collab");
  assert.equal(detailCollabs.length, 3);
  const stepDetail = ctl.getSessionStepDetail(`antigravity:${agCoordSid}`, detailCollabs[1].stepId);
  assert.ok(stepDetail?.step?.events?.[0]?.inputPreview?.includes("通知B"));
});

test("Antigravity GetUserStatus direct RPC, GetCommandModelConfigs fallback, and agy CLI synergy", async (t) => {
  const { collectAntigravityQuota } = await import("../src/ui/engine-quota.js");
  const { createServer: createHttpServer } = await import("node:http");

  const home = await realpath(await temporary(t));
  const daemonDir = path.join(home, ".gemini", "antigravity", "daemon");
  await mkdir(daemonDir, { recursive: true });

  let useFallbackOnly = false;
  const server = createHttpServer((req, res) => {
    if (req.headers["x-codeium-csrf-token"] !== "test-csrf-token-ag") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "permission_denied" }));
      return;
    }
    if (req.url?.endsWith("/GetUserStatus")) {
      if (useFallbackOnly) {
        res.writeHead(501, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "unimplemented" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          userStatus: {
            planStatus: { planInfo: { planName: "Pro" } },
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: "Gemini 4 Neon (High)", modelId: "gemini-4-neon-high", quotaInfo: { remainingFraction: 0.42, resetTime: "2026-12-14T01:22:04Z" } },
                { label: "Orchestrator (Neon)", modelId: "gemini-pro-orchestrator-neon", quotaInfo: { remainingFraction: 0.42, resetTime: "2026-12-14T01:22:04Z" } },
                { label: "Claude Sonnet 5.5 (High)", modelId: "claude-sonnet-5-5-high", quotaInfo: { remainingFraction: 0.9, resetTime: "2026-12-12T08:17:59Z" } },
              ],
            },
          },
        })
      );
      return;
    }
    if (req.url?.endsWith("/GetCommandModelConfigs")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          clientModelConfigs: [
            { label: "Gemini 4 Carbon", modelId: "gemini-4-carbon", quotaInfo: { remainingFraction: 0.75, resetTime: "2026-12-14T01:00:00Z" } },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(() => r()));
  });
  const port = server.address().port;
  await writeFile(
    path.join(daemonDir, "hub_test.json"),
    JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: "test-csrf-token-ag" }),
    "utf8"
  );

  // 1. Without agy CLI, GetUserStatus yields quotaStatus: "ok", planType: "Pro", and 2 grouped buckets
  const hubOnly = await collectAntigravityQuota({
    agProbe: { engine: "antigravity", installed: true, available: true, hasAgyCli: false },
    homeDir: home,
    env: {},
    timeoutMs: 2000,
  });
  assert.equal(hubOnly.quotaStatus, "ok");
  assert.equal(hubOnly.planType, "Pro");
  assert.equal(hubOnly.groups.length, 2);
  assert.equal(hubOnly.groups[0].name, "Gemini Models");
  assert.equal(hubOnly.groups[0].buckets[0].remainingPercent, 42);
  assert.equal(hubOnly.groups[1].name, "Claude and GPT models");
  assert.equal(hubOnly.groups[1].buckets[0].remainingPercent, 90);

  // 2. With agy CLI installed and succeeding, keeps weekly/5h dual windows and attaches planType from GetUserStatus
  const fakeAgy = path.join(home, process.platform === "win32" ? "agy.exe" : "agy");
  await writeFile(fakeAgy, "", "utf8");
  const combined = await collectAntigravityQuota({
    agProbe: { engine: "antigravity", installed: true, available: true, hasAgyCli: true, executable: fakeAgy },
    homeDir: home,
    env: { AGY_BIN: fakeAgy },
    timeoutMs: 2000,
    execFileFn: async () => ({
      stdout: JSON.stringify({
        command: {
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gw", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.42 },
                  { id: "g5", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.96 },
                ],
              },
            ],
          },
        },
      }),
    }),
  });
  assert.equal(combined.quotaStatus, "ok");
  assert.equal(combined.planType, "Pro");
  assert.equal(combined.groups[0].buckets.length, 2);
  assert.equal(combined.groups[0].buckets[0].window, "weekly");
  assert.equal(combined.groups[0].buckets[1].window, "5h");

  // 3. When agy CLI errors, cleanly falls back to GetUserStatus
  const cliFailedFallback = await collectAntigravityQuota({
    agProbe: { engine: "antigravity", installed: true, available: true, hasAgyCli: true, executable: fakeAgy },
    homeDir: home,
    env: { AGY_BIN: fakeAgy },
    timeoutMs: 2000,
    execFileFn: async () => {
      throw new Error("agy cli missing");
    },
  });
  assert.equal(cliFailedFallback.quotaStatus, "ok");
  assert.equal(cliFailedFallback.planType, "Pro");

  // 4. GetCommandModelConfigs fallback when GetUserStatus returns 501
  useFallbackOnly = true;
  const cmdFallback = await collectAntigravityQuota({
    agProbe: { engine: "antigravity", installed: true, available: true, hasAgyCli: false },
    homeDir: home,
    env: {},
    timeoutMs: 2000,
  });
  assert.equal(cmdFallback.quotaStatus, "ok");
  assert.equal(cmdFallback.groups[0].buckets[0].remainingPercent, 75);
});

test("DSH official account/API, cordis.patch.yml, cc-switch.db (dsh/claude/codex), NewAPI, and active third-party surfacing", async (t) => {
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createSessionController } = await import("../src/ui/sessions.js");
  const { classifyProviderProbeKind, collectDshQuota } = await import("../src/ui/engine-quota.js");
  const { getUiCopy } = await import("../src/ui/copy.js");
  const { mapEngineQuotaToRingModel } = await import("../desktop/renderer-src/lib/quota-rings.js");
  const { DatabaseSync } = await import("node:sqlite");

  assert.deepEqual(classifyProviderProbeKind({ providerId: "zai-coding-cn" }), {
    kind: "bigmodel_coding_plan",
    origin: "https://open.bigmodel.cn",
  });
  assert.deepEqual(classifyProviderProbeKind({ providerId: "zai-coding" }), {
    kind: "bigmodel_coding_plan",
    origin: "https://api.z.ai",
  });
  assert.deepEqual(classifyProviderProbeKind({ providerId: "zai-coding", host: "open.bigmodel.cn" }), {
    kind: "bigmodel_coding_plan",
    origin: "https://open.bigmodel.cn",
  });
  assert.deepEqual(classifyProviderProbeKind({ providerId: "deepseek-official" }), {
    kind: "deepseek",
    origin: "https://api.deepseek.com",
  });
  assert.deepEqual(
    classifyProviderProbeKind({ providerId: "universal-1", name: "NewAPI", baseUrl: "https://newapi.example.test/v1", websiteUrl: "https://www.newapi.pro" }),
    { kind: "newapi", origin: "https://newapi.example.test" }
  );

  const home = await realpath(await temporary(t));
  const repo = path.join(home, "repo");
  const dshDir = path.join(home, ".dsh");
  const dshDesktop = path.join(dshDir, "profiles", "desktop");
  const claudeDir = path.join(home, ".claude");
  const ccDir = path.join(home, ".cc-switch");
  await mkdir(repo, { recursive: true });
  await mkdir(dshDesktop, { recursive: true });
  await mkdir(claudeDir, { recursive: true });
  await mkdir(ccDir, { recursive: true });

  const dshAcctToken = "dsh_test_grant_token_fixture";
  const dsApiKey = "sk-test-deepseek-fixture";
  const zaiKey = "sk-test-zai-fixture";
  const claudeBmKey = "sk-test-claude-bm-fixture";
  const newApiKey = "sk-test-newapi-fixture";

  await writeFile(
    path.join(dshDir, ".credentials.yaml"),
    [
      "version: 1",
      "records:",
      "  deepseek-account-platform/default:",
      "    kind: grant",
      "    payload:",
      "      version: 1",
      `      token: ${dshAcctToken}`,
      "      issuer: https://platform.deepseek.com",
      "refs:",
      `  DEEPSEEK_API_KEY: ${dsApiKey}`,
      `  ZAI_CODING_CN_API_KEY: ${zaiKey}`,
    ].join("\n") + "\n",
    "utf8"
  );

  await writeFile(
    path.join(dshDesktop, "cordis.patch.yml"),
    [
      "- id: agent-default-model",
      "  config:",
      "    provider: zai-coding-cn",
      "    model: glm-5.3-flash",
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      zai-coding-cn:",
      "        apiKeyEnv: ZAI_CODING_CN_API_KEY",
      "        models:",
      "          - id: glm-5.3-flash",
      "      custom-relay:",
      "        baseURL: https://relay.example.invalid/v1",
      "        models:",
      "          - id: test-model",
    ].join("\n") + "\n",
    "utf8"
  );

  await writeFile(
    path.join(claudeDir, "settings.json"),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic",
        ANTHROPIC_AUTH_TOKEN: claudeBmKey,
        ANTHROPIC_MODEL: "glm-5.1",
      },
    }),
    "utf8"
  );

  const dbPath = path.join(ccDir, "cc-switch.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        website_url TEXT,
        is_current INTEGER DEFAULT 0,
        meta TEXT,
        sort_index INTEGER DEFAULT 0
      );
    `);
    const ins = db.prepare(
      "INSERT INTO providers (id, app_type, name, settings_config, website_url, is_current, meta, sort_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    );
    ins.run(
      "newapi-codex",
      "codex",
      "NewAPI",
      JSON.stringify({
        auth: { OPENAI_API_KEY: newApiKey },
        config: 'model_provider = "newapi"\nmodel = "gpt-5"\n[model_providers.newapi]\nbase_url = "https://gw.example.test/v1"',
      }),
      "https://www.newapi.pro",
      1,
      "{}",
      0
    );
    ins.run(
      "bm-claude",
      "claude",
      "BigModel Coding",
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic", ANTHROPIC_AUTH_TOKEN: claudeBmKey },
      }),
      "https://open.bigmodel.cn",
      1,
      "{}",
      0
    );
  } finally {
    db.close();
  }

  const mockFetch = async (url, opts) => {
    if (url === "https://platform.deepseek.com/api/v0/users/get_user_summary") {
      assert.equal(opts?.headers?.["x-dsh-auth-token"], dshAcctToken);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              normal_wallets: [{ currency: "CNY", balance: "1.50" }],
              bonus_wallets: [{ currency: "CNY", balance: "1.37" }],
            },
          },
        }),
      };
    }
    if (url === "https://api.deepseek.com/user/balance") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "10.00" }] }),
      };
    }
    if (url === "https://open.bigmodel.cn/api/monitor/usage/quota/limit") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            level: "lite",
            limits: [
              { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 12 },
              { type: "TIME_LIMIT", unit: 5, number: 1, usage: 100, currentValue: 7, remaining: 93, percentage: 7 },
            ],
          },
        }),
      };
    }
    if (url === "https://open.bigmodel.cn/api/biz/subscription/list") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ code: 200, data: [{ productName: "GLM Coding Lite", status: "VALID" }] }),
      };
    }
    if (url === "https://gw.example.test/api/usage/token") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: true,
          data: { object: "token_usage", total_granted: 1_000_000, total_used: 250_000, total_available: 750_000, unlimited_quota: false },
        }),
      };
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const dshDirect = await collectDshQuota({ homeDir: home, env: {}, fetchFn: mockFetch, timeoutMs: 2000 });
  assert.equal(dshDirect.quotaStatus, "ok");
  assert.equal(dshDirect.credits?.balance, "¥2.87");
  assert.equal(dshDirect.activeProvider?.id, "zai-coding-cn");
  assert.equal(dshDirect.activeProvider?.buckets?.[1]?.window, "MCP (93/100)");

  const fakeHub = {
    events: { on() {}, off() {} },
    probeEngines: () => [
      { engine: "dsh", installed: true, available: true },
      { engine: "claude", installed: true, available: true },
      { engine: "codex", installed: true, available: false, issue: "not_logged_in" },
    ],
    providers: new Map(),
    store: { listRegistered: () => [], listTasks: () => [], baseDir: path.join(home, "hub") },
  };
  const cfg = createRuntimeConfig({ cwd: repo, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });
  const ctl = createSessionController({ config: cfg, agentHub: fakeHub, homeDir: home, dbPath: null, env: {}, fetchFn: mockFetch });
  t.after(() => ctl.close());

  const quota = await ctl.getQuotaOverview({ refresh: true });
  const serialized = JSON.stringify(quota);
  for (const s of [dshAcctToken, dsApiKey, zaiKey, claudeBmKey, newApiKey]) {
    assert.equal(serialized.includes(s), false, "Quota overview must never leak credentials");
  }

  const dshItem = quota.engines.find((e) => e.engine === "dsh");
  assert.equal(dshItem?.quotaStatus, "ok");
  assert.equal(dshItem?.credits?.balance, "¥2.87");
  assert.equal(dshItem?.activeProvider?.id, "zai-coding-cn");

  const dshRing = mapEngineQuotaToRingModel(dshItem, {
    sessionCopy: getUiCopy("zh").session,
    libCopy: getUiCopy("zh").desktop.library,
    engineNames: getUiCopy("zh").engines,
    uiLocale: "zh",
  });
  assert.equal(dshRing.mode, "layered");
  assert.equal(dshRing.centerPrimary, "88%");
  assert.equal(dshRing.centerSecondary, "5小时");
  assert.equal(dshRing.planType, "GLM Coding Lite");
  assert.match(dshRing.badgeText, /实时/);
  assert.equal(dshRing.allTiers[1].label, "MCP 剩余 93/100");

  const claudeItem = quota.engines.find((e) => e.engine === "claude");
  assert.equal(claudeItem?.quotaStatus, "third_party_only");
  assert.equal(claudeItem?.activeProvider?.name, "BigModel Coding");
  const claudeRing = mapEngineQuotaToRingModel(claudeItem, {
    sessionCopy: getUiCopy("en").session,
    libCopy: getUiCopy("en").desktop.library,
    engineNames: getUiCopy("en").engines,
    uiLocale: "en",
  });
  assert.equal(claudeRing.mode, "layered");
  assert.equal(claudeRing.badgeText, "BigModel Coding · LIVE");

  const codexItem = quota.engines.find((e) => e.engine === "codex");
  assert.equal(codexItem?.quotaStatus, "third_party_only");
  assert.equal(codexItem?.activeProvider?.quotaText, "$1.50 / $2");
  assert.equal(codexItem?.activeProvider?.buckets?.[0]?.remainingPercent, 75);
});

test("Issue #33: agy quota, model catalog, and background CLI invocations inject silent anti-updater env and windowsHide", async (t) => {
  const { buildSilentCliEnv } = await import("../src/core/config.js");
  const { resolveCliInvocation } = await import("../src/agents/process-utils.js");
  const { collectAntigravityQuota } = await import("../src/ui/engine-quota.js");
  const { getEngineModelCatalog } = await import("../src/agents/model-catalog.js");

  // 1. buildSilentCliEnv injects defaults, preserves explicit user overrides, fills empty strings, and strips secrets
  const defaultEnv = buildSilentCliEnv({
    PATH: "/usr/bin",
    SECRET_KEY: "should-strip",
    AGY_CLI_DISABLE_AUTO_UPDATE: "",
  });
  assert.equal(defaultEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(defaultEnv.NO_UPDATE_NOTIFIER, "1");
  assert.equal("SECRET_KEY" in defaultEnv, false);

  const overrideEnv = buildSilentCliEnv({
    AGY_CLI_DISABLE_AUTO_UPDATE: "false",
    NO_UPDATE_NOTIFIER: "0",
  });
  assert.equal(overrideEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "false");
  assert.equal(overrideEnv.NO_UPDATE_NOTIFIER, "0");

  // 2. resolveCliInvocation propagates silent CLI env defaults for ACP/provider spawns
  const inv = resolveCliInvocation("agy", ["acp"], { CUSTOM_VAR: "1" });
  assert.equal(inv.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(inv.env.NO_UPDATE_NOTIFIER, "1");
  assert.equal(inv.env.FORCE_COLOR, "0");
  assert.equal(inv.env.CUSTOM_VAR, "1");

  const home = await realpath(await temporary(t));
  const fakeAgy = path.join(home, process.platform === "win32" ? "agy.exe" : "agy");
  await writeFile(fakeAgy, "", "utf8");

  // 3. collectAntigravityQuota passes AGY_CLI_DISABLE_AUTO_UPDATE=true, NO_UPDATE_NOTIFIER=1, and windowsHide: true
  const quotaCalls = [];
  const quotaRes = await collectAntigravityQuota({
    agProbe: { engine: "antigravity", installed: true, available: true, hasAgyCli: true, executable: fakeAgy },
    homeDir: home,
    env: { AGY_BIN: fakeAgy, SECRET_KEY: "top-secret" },
    timeoutMs: 2000,
    execFileFn: async (bin, args, opts) => {
      quotaCalls.push({ bin, args, opts });
      return {
        stdout: JSON.stringify({
          command: {
            data: {
              groups: [
                {
                  name: "Gemini",
                  buckets: [{ id: "g5", name: "5h", window: "5h", remaining_fraction: 0.9 }],
                },
              ],
            },
          },
        }),
      };
    },
  });
  assert.equal(quotaRes.quotaStatus, "ok");
  assert.equal(quotaCalls.length, 1);
  assert.deepEqual(quotaCalls[0].args, ["usage", "--json"]);
  assert.equal(quotaCalls[0].opts.windowsHide, true);
  assert.equal(quotaCalls[0].opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(quotaCalls[0].opts.env.NO_UPDATE_NOTIFIER, "1");
  assert.equal("SECRET_KEY" in quotaCalls[0].opts.env, false);

  // 4. getEngineModelCatalog (agy models) passes AGY_CLI_DISABLE_AUTO_UPDATE=true, NO_UPDATE_NOTIFIER=1, and windowsHide: true
  const modelCalls = [];
  await getEngineModelCatalog({
    homeDir: home,
    env: { AGY_BIN: fakeAgy, SECRET_KEY: "top-secret" },
    force: true,
    findAgyBin: () => fakeAgy,
    probes: [{ engine: "antigravity", installed: true, available: true, hasAgyCli: true, executable: fakeAgy }],
    execFileFn: async (bin, args, opts) => {
      modelCalls.push({ bin, args, opts });
      return { stdout: "gemini-2.5-pro\n" };
    },
  });
  assert.equal(modelCalls.length, 1);
  assert.deepEqual(modelCalls[0].args, ["models"]);
  assert.equal(modelCalls[0].opts.windowsHide, true);
  assert.equal(modelCalls[0].opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(modelCalls[0].opts.env.NO_UPDATE_NOTIFIER, "1");
  assert.equal("SECRET_KEY" in modelCalls[0].opts.env, false);
});
