import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import * as sessionsEntry from "../../src/ui/sessions.js";
import {
  ACTIVE_MTIME_WINDOW_MS,
  clearSummaryCache,
  cleanToolOutput,
  extractContentText,
  foldTimelineItems,
  normalizeToolStep,
  readByteSlice,
  readJsonLinesWindow,
  sliceTurnsPageInMemory,
  streamBufferLines,
  streamJsonLines,
  stripInjectedXml,
  summarizeTitle,
  withSummaryCache,
} from "../../src/ui/sessions/io-cache.js";
import { loadAntigravitySessionDetail, scanAntigravitySessions } from "../../src/ui/sessions/antigravity.js";
import { loadCodexSessionDetail, scanCodexSessions } from "../../src/ui/sessions/codex.js";
import { loadClaudeSessionDetail, scanClaudeSessions } from "../../src/ui/sessions/claude.js";
import { loadOpenCodeSessionDetail, scanOpenCodeSessions } from "../../src/ui/sessions/opencode.js";
import { loadGeminiSessionDetail, scanGeminiSessions } from "../../src/ui/sessions/gemini.js";
import { scanWorkBuddySessions } from "../../src/ui/sessions/workbuddy.js";
import { loadZCodeSessionDetail, scanZCodeSessions } from "../../src/ui/sessions/zcode.js";
import { loadDshSessionDetail, scanDshSessions } from "../../src/ui/sessions/dsh.js";
import {
  buildCursorDeepLink,
  isCursorCloudAgentId,
  loadCursorSessionDetail,
  parseConversationSearchBody,
  parseCursorDeepLink,
  scanCursorSessionIds,
  scanCursorSessions,
} from "../../src/ui/sessions/cursor.js";
import { parseAntigravityEntries } from "../../src/ui/sessions/antigravity.js";
import { resolveSessionTaskCalibration } from "../../src/ui/sessions/controller-helpers.js";
import { createAgentHub, normalizeEngineName, parseEngineSessionTarget } from "../../src/agents/hub.js";
import { matchDesktopWindow } from "../../src/agents/cua-push.js";
import { createDesktopIdeAdapter } from "../../src/agents/providers.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { getSqliteSync } from "../../src/ui/sessions/io-cache.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-sess-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

test("sessions.js export completeness contract", () => {
  const expectedExports = [
    "foldTimelineItems",
    "scanAntigravitySessions",
    "scanCodexSessions",
    "scanClaudeSessions",
    "scanCursorSessions",
    "loadCursorSessionDetail",
    "parseCursorDeepLink",
    "buildCursorDeepLink",
    "scanDshSessions",
    "scanOpenCodeSessions",
    "scanWorkBuddySessions",
    "scanGeminiSessions",
    "scanZCodeSessions",
    "scanSessionIdsByEngine",
    "createSessionController",
  ];
  for (const name of expectedExports) {
    assert.equal(typeof sessionsEntry[name], "function", `sessions.js must export function ${name}`);
  }
});

test("io-cache handles byte slicing, line streaming, windowed JSONL, XML stripping, title summarizing, and cache lifecycle", async (t) => {
  const dir = await makeTempDir(t);
  clearSummaryCache();

  // 1. readByteSlice + streamJsonLines + readJsonLinesWindow
  const jsonlPath = path.join(dir, "sample.jsonl");
  const lines = [];
  for (let i = 0; i < 40; i += 1) {
    lines.push(JSON.stringify({ idx: i, text: `line-${String(i).padStart(2, "0")}-${"x".repeat(40)}` }));
  }
  await writeFile(jsonlPath, lines.join("\r\n") + "\r\n", "utf8");

  const headSlice = readByteSlice(jsonlPath, 0, 32);
  assert.equal(headSlice.truncatedHead, false);
  assert.ok(headSlice.text.length === 32);
  const tailSlice = readByteSlice(jsonlPath, -48, 48);
  assert.equal(tailSlice.truncatedHead, true);
  assert.equal(readByteSlice(path.join(dir, "missing.jsonl"), 0, 10).size, 0);

  const streamed = [];
  streamJsonLines(jsonlPath, (l) => streamed.push(JSON.parse(l).idx), { chunkSize: 37, maxLineBytes: 512 });
  assert.equal(streamed.length, 40);
  assert.equal(streamed[0], 0);
  assert.equal(streamed[39], 39);

  // Oversized line is skipped cleanly
  const bigPath = path.join(dir, "big.jsonl");
  await writeFile(bigPath, `${JSON.stringify({ ok: 1 })}\n${"a".repeat(300)}\n${JSON.stringify({ ok: 2 })}\n`, "utf8");
  const filtered = [];
  streamJsonLines(bigPath, (l) => filtered.push(l), { chunkSize: 32, maxLineBytes: 100 });
  assert.equal(filtered.length, 2);

  const bufLines = [];
  streamBufferLines(Buffer.from("one\r\ntwo\n" + "z".repeat(200) + "\nthree", "utf8"), (l) => bufLines.push(l), { maxLineBytes: 50 });
  assert.deepEqual(bufLines, ["one", "two", "three"]);

  const smallWin = readJsonLinesWindow(jsonlPath, { headBytes: 10000, tailBytes: 10000 });
  assert.equal(smallWin.headLines.length, 40);
  assert.equal(smallWin.tailLines.length, 40);

  const splitWin = readJsonLinesWindow(jsonlPath, { headBytes: 150, tailBytes: 150 });
  assert.ok(splitWin.headLines.length >= 1 && splitWin.headLines.length < 40);
  assert.ok(splitWin.tailLines.length >= 1 && splitWin.tailLines.length < 40);

  // 2. stripInjectedXml, summarizeTitle, extractContentText, foldTimelineItems, normalizeToolStep, cleanToolOutput
  const rawXml = `<system-reminder>hidden</system-reminder><USER_REQUEST>## Fix   auth\nbug</USER_REQUEST>`;
  assert.equal(stripInjectedXml(rawXml), "## Fix   auth\nbug");
  assert.equal(summarizeTitle("[Task 123] ## Build   long " + "x".repeat(80)), "Build long " + "x".repeat(43) + "...");
  assert.equal(summarizeTitle("<system-reminder>only</system-reminder>", "Fallback"), "Fallback");

  assert.equal(extractContentText("plain"), "plain");
  assert.equal(
    extractContentText(["a", { type: "input_text", text: "b" }, { type: "output_text", text: "c" }, { type: "image" }]),
    "a\nb\nc"
  );
  assert.equal(extractContentText(null), "");

  assert.equal(typeof cleanToolOutput("hello"), "string");
  const step = normalizeToolStep({ id: "s1", name: "read_file", arguments: { Path: "/tmp/a.js" } }, "/tmp");
  assert.equal(step.id, "s1");

  const folded = foldTimelineItems([
    { kind: "user", text: "Hi" },
    { kind: "thinking", text: "hmm" },
    { kind: "assistant", text: "Answer" },
  ]);
  assert.ok(Array.isArray(folded) && folded.length >= 2);

  // 3. withSummaryCache hit / mtime invalidation / needFull bypass / running->ready aging
  let computeCount = 0;
  const oldMtime = Date.now() - ACTIVE_MTIME_WINDOW_MS - 5000;
  const first = withSummaryCache("k1", oldMtime, false, () => {
    computeCount += 1;
    return { id: "s1", status: "running" };
  });
  assert.equal(first.status, "running");
  const second = withSummaryCache("k1", oldMtime, false, () => {
    computeCount += 1;
    return { id: "s1", status: "running" };
  });
  assert.equal(computeCount, 1);
  assert.equal(second.status, "ready");

  const third = withSummaryCache("k1", oldMtime + 10, false, () => {
    computeCount += 1;
    return { id: "s1", status: "ready" };
  });
  assert.equal(computeCount, 2);
  assert.equal(third.status, "ready");

  const fullRes = withSummaryCache("k1", oldMtime + 10, true, () => {
    computeCount += 1;
    return { id: "s1", status: "ready", timeline: [1] };
  });
  assert.equal(computeCount, 3);
  assert.deepEqual(fullRes.timeline, [1]);

  // 4. sliceTurnsPageInMemory
  const turns = Array.from({ length: 10 }, (_, idx) => ({ id: `t-${idx + 1}`, seq: idx + 1 }));
  const page1 = sliceTurnsPageInMemory(turns, { limit: 4 });
  assert.equal(page1.timeline.length, 4);
  assert.equal(page1.oldestSeq, 7);
  assert.equal(page1.newestSeq, 10);
  assert.equal(page1.hasOlder, true);
  assert.equal(page1.olderCount, 6);

  const page2 = sliceTurnsPageInMemory(turns, { before: 7, limit: 4 });
  assert.equal(page2.oldestSeq, 3);
  assert.equal(page2.newestSeq, 6);
  assert.equal(page2.olderCount, 2);
});

test("engine session scanners and detail loaders parse synthetic fixtures end-to-end", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

  // 1. Antigravity
  const agId = "9dc3b77d-89c9-432b-8cf0-14ae58a7c1bb";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agId, ".system_generated", "logs");
  await mkdir(agLogs, { recursive: true });
  await writeFile(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ source: "USER", content: "Fix login", created_at: "2026-12-11T01:00:00Z" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        thought: "Checking files",
        content: "Reading auth",
        tool_calls: [{ id: "tc1", name: "read_file", args: { Path: "auth.js" } }],
        created_at: "2026-12-11T01:00:01Z",
      }),
      JSON.stringify({ type: "TOOL_RESPONSE", tool_call_id: "tc1", content: "ok" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Fixed!", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );
  const agList = scanAntigravitySessions(home);
  assert.equal(agList.length, 1);
  assert.equal(agList[0].title, "Fix login");
  const agDetail = loadAntigravitySessionDetail(home, agId);
  assert.ok(Array.isArray(agDetail.timeline) && agDetail.timeline.length >= 2);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("antigravity", home).length, 1);

  // 2. Codex
  const codexSid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "11");
  await mkdir(codexDir, { recursive: true });
  await writeFile(
    path.join(codexDir, `rollout-2026-12-11-${codexSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexSid, cwd: path.join(home, "repoA") } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5-codex" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Optimize query" } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "read_file", arguments: '{"path":"db.js"}' } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "contents" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "Done optimizing" } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const codexList = scanCodexSessions(home);
  assert.equal(codexList.length, 1);
  assert.equal(codexList[0].title, "Optimize query");
  const codexDetail = loadCodexSessionDetail(home, codexSid, codexList[0]);
  assert.ok(Array.isArray(codexDetail.timeline) && codexDetail.timeline.length >= 1);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("codex", home).length, 1);

  // 3. Claude
  const claudeDir = path.join(home, ".claude", "projects", "projA");
  await mkdir(claudeDir, { recursive: true });
  await writeFile(
    path.join(claudeDir, "cl-sess-1.jsonl"),
    [
      JSON.stringify({ type: "custom-title", customTitle: "Claude Refactor", cwd: path.join(home, "repoA") }),
      JSON.stringify({ type: "user", message: { content: "Start" } }),
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-sonnet",
          usage: { input_tokens: 100, output_tokens: 20 },
          content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }, { type: "text", text: "All good" }],
        },
      }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "file.js" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const claudeList = scanClaudeSessions(home);
  assert.equal(claudeList.length, 1);
  assert.equal(claudeList[0].title, "Claude Refactor");
  const claudeDetail = loadClaudeSessionDetail(home, "cl-sess-1", claudeList[0]);
  assert.ok(claudeDetail.timeline.length >= 2);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("claude", home).length, 1);

  // 4. OpenCode
  const ocRoot = path.join(home, ".local", "share", "opencode", "storage");
  await mkdir(path.join(ocRoot, "session", "proj1"), { recursive: true });
  await mkdir(path.join(ocRoot, "message", "oc-1"), { recursive: true });
  await mkdir(path.join(ocRoot, "part", "msg-1"), { recursive: true });
  await writeFile(
    path.join(ocRoot, "session", "proj1", "oc-1.json"),
    JSON.stringify({ id: "oc-1", title: "OpenCode Task", directory: path.join(home, "repoA"), time: { updated: Date.now() } }),
    "utf8"
  );
  await writeFile(path.join(ocRoot, "message", "oc-1", "msg-1.json"), JSON.stringify({ id: "msg-1", role: "user", time: { created: Date.now() } }), "utf8");
  await writeFile(path.join(ocRoot, "part", "msg-1", "p1.json"), JSON.stringify({ id: "p1", type: "text", text: "Hello OpenCode" }), "utf8");
  const ocList = scanOpenCodeSessions(home);
  assert.equal(ocList.length, 1);
  const ocDetail = loadOpenCodeSessionDetail(home, "oc-1", ocList[0]);
  assert.equal(ocDetail.timeline.length, 1);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("opencode", home).length, 1);

  // 5. Gemini
  const gemChats = path.join(home, ".gemini", "tmp", "hash1", "chats");
  await mkdir(gemChats, { recursive: true });
  await writeFile(path.join(home, ".gemini", "tmp", "hash1", ".project_root"), path.join(home, "repoA"), "utf8");
  await writeFile(
    path.join(gemChats, "gem-1.json"),
    JSON.stringify({ sessionId: "gem-1", messages: [{ role: "user", content: "Explain bug" }, { role: "model", content: "Fixed" }] }),
    "utf8"
  );
  const gemList = scanGeminiSessions(home);
  assert.equal(gemList.length, 1);
  const gemDetail = loadGeminiSessionDetail(home, "gem-1", gemList[0]);
  assert.equal(gemDetail.timeline.length, 2);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("gemini", home).length, 1);

  // 6. WorkBuddy
  await mkdir(path.join(home, ".workbuddy"), { recursive: true });
  const wbDb = new DatabaseSync(path.join(home, ".workbuddy", "workbuddy.db"));
  wbDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, updated_at INTEGER, created_at INTEGER, deleted_at INTEGER)");
  wbDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)").run("wb-1", path.join(home, "repoA"), "WB Task", "completed", Date.now(), Date.now());
  wbDb.close();
  assert.equal(scanWorkBuddySessions(home).length, 1);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("workbuddy", home).length, 1);

  // 7. ZCode
  await mkdir(path.join(home, ".zcode", "cli", "db"), { recursive: true });
  const zcDb = new DatabaseSync(path.join(home, ".zcode", "cli", "db", "db.sqlite"));
  zcDb.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_deleted INTEGER, time_archived INTEGER, last_outcome TEXT)");
  zcDb.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT)");
  zcDb.exec("CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, sequence INTEGER, data TEXT)");
  zcDb.prepare("INSERT INTO session VALUES ('zc-1', NULL, ?, 'ZCode Title', ?, ?, NULL, NULL, 'done')").run(path.join(home, "repoA"), Date.now(), Date.now());
  zcDb.prepare("INSERT INTO message VALUES ('m1', 'zc-1', 1, ?)").run(JSON.stringify({ role: "user", time: { created: Date.now() } }));
  zcDb.prepare("INSERT INTO part VALUES ('p1', 'zc-1', 'm1', 1, ?)").run(JSON.stringify({ type: "text", text: "ZCode question" }));
  zcDb.close();
  assert.equal(scanZCodeSessions(home, "", { inboxRoot: "" }).length, 1);
  const zcDetail = loadZCodeSessionDetail(home, "zc-1", null, { inboxRoot: "" });
  assert.equal(zcDetail.timeline.length, 1);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("zcode", home).length, 1);

  // 8. DSH (when zstd compression is supported by Node 24)
  if (typeof zlib.zstdCompressSync === "function") {
    const dshDir = path.join(home, ".dsh", "sessions", "ws1", "session-dsh1");
    await mkdir(dshDir, { recursive: true });
    const zstdPayload = [
      JSON.stringify({ type: "session", cwd: path.join(home, "repoA"), time: Date.now() }),
      JSON.stringify({ type: "user/message", data: { content: "Check DSH" }, time: Date.now() }),
      JSON.stringify({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "DSH answer" }] } }, time: Date.now() }),
    ].join("\n") + "\n";
    await writeFile(path.join(dshDir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(zstdPayload, "utf8")));
    const dshList = scanDshSessions(home);
    assert.equal(dshList.length, 1);
    const dshDetail = loadDshSessionDetail(home, "session-dsh1", dshList[0]);
    assert.equal(dshDetail.timeline.length, 2);
    assert.equal(sessionsEntry.scanSessionIdsByEngine("dsh", home).length, 1);
  }
});

test("createSessionController lists sessions, loads details with version caching, queues follow-ups, and cleans up", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const repoDir = path.join(home, "workspace", "demo");
  await mkdir(repoDir, { recursive: true });

  const gemChats = path.join(home, ".gemini", "tmp", "h1", "chats");
  await mkdir(gemChats, { recursive: true });
  await writeFile(path.join(home, ".gemini", "tmp", "h1", ".project_root"), repoDir, "utf8");
  await writeFile(
    path.join(gemChats, "g1.json"),
    JSON.stringify({ sessionId: "g1", messages: [{ role: "user", content: "Hello" }, { role: "model", content: "World" }] }),
    "utf8"
  );

  const taskMap = new Map();
  const agentHub = {
    events: new EventEmitter(),
    providers: new Map([
      [
        "gemini",
        {
          probe: () => ({ engine: "gemini", available: true, supportsPush: true, foregroundPush: false, queueSupported: false }),
          pushMessage: async () => ({ delivered: true, transport: "gemini_cli" }),
        },
      ],
    ]),
    probeEngines: () => [{ engine: "gemini", installed: true, available: true, supportsPush: true, foregroundPush: false, queueSupported: false }],
    store: {
      baseDir: path.join(home, ".local-mcp"),
      listTasks: () => Array.from(taskMap.values()),
      listRegistered: () => [],
      getTask: (id) => taskMap.get(id) || null,
      createTask: (tInit) => {
        const task = { taskId: "task-1", status: "working", ...tInit };
        taskMap.set(task.taskId, task);
        return task;
      },
      updateTask: (id, patch) => {
        const cur = taskMap.get(id) || { taskId: id };
        taskMap.set(id, { ...cur, ...patch });
      },
      readTaskOutput: () => ({ text: "" }),
    },
  };
  const config = {
    state: { allowAgents: true, allowedRoots: [repoDir], cwd: repoDir, disabledSessionEngines: [] },
    resolveAllowedPath: async (p) => p,
  };

  const controller = sessionsEntry.createSessionController({
    config,
    agentHub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => controller.close());

  const listed = controller.listSessions({ force: true });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].id, "gemini:g1");

  const detail1 = controller.getSessionDetail("gemini:g1");
  assert.equal(detail1.unchanged, false);
  assert.equal(detail1.session.timeline.length, 2);
  const detail2 = controller.getSessionDetail("gemini:g1", { version: detail1.session.version });
  assert.equal(detail2.unchanged, true);

  const queued = await controller.sendToSession({ id: "gemini:g1", prompt: "Follow up", forceQueue: true });
  assert.equal(queued.queued, true);
  assert.equal(queued.queuedCount, 1);
  assert.deepEqual(controller.clearQueue("gemini:g1"), { ok: true });
});

test("controller.stopSession falls back to session-level provider.cancel without activeTaskId and enables canStop for running Antigravity/DSH sessions", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const repoDir = path.join(home, "workspace", "demo");
  await mkdir(repoDir, { recursive: true });

  // Running Antigravity desktop session with no activeTaskId or pid
  const agSid = "22222222-3333-4444-8555-666666666666";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  await mkdir(agLogs, { recursive: true });
  await writeFile(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Run live task" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        content: "Working...",
        tool_calls: [{ id: "t1", name: "run_command", args: { CommandLine: "npm test" } }],
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Running DSH desktop session with no activeTaskId or pid (if zstd supported)
  const hasZstd = typeof zlib.zstdCompressSync === "function";
  const dshSid = "session-dsh-live-1";
  if (hasZstd) {
    const dshDir = path.join(home, ".dsh", "sessions", "ws1", dshSid);
    await mkdir(dshDir, { recursive: true });
    const zstdPayload = [
      JSON.stringify({ type: "session", cwd: repoDir, time: Date.now() }),
      JSON.stringify({ type: "turn/start", time: Date.now() }),
      JSON.stringify({ type: "user/message", data: { content: "Live DSH" }, time: Date.now() }),
    ].join("\n") + "\n";
    await writeFile(path.join(dshDir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(zstdPayload, "utf8")));
  }

  const cancelCalls = [];
  const agentHub = {
    events: new EventEmitter(),
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", available: true, running: true, supportsPush: true, foregroundPush: true }),
          cancel: async (task, reason) => {
            cancelCalls.push({ engine: "antigravity", task, reason });
            return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
          },
        },
      ],
      [
        "dsh",
        {
          probe: () => ({ engine: "dsh", available: true, running: true, supportsPush: true, foregroundPush: true, transport: "dsh_http" }),
          cancel: async (task, reason) => {
            cancelCalls.push({ engine: "dsh", task, reason });
            return { processKilled: false, remoteStopSupported: true, cancelled: true };
          },
        },
      ],
    ]),
    probeEngines: () => [
      { engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true },
      { engine: "dsh", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true, transport: "dsh_http" },
    ],
    store: {
      baseDir: path.join(home, ".local-mcp"),
      listTasks: () => [],
      listRegistered: () => [],
      getTask: () => null,
      readTaskOutput: () => ({ text: "" }),
    },
  };
  const config = {
    state: { allowAgents: true, allowedRoots: [repoDir], cwd: repoDir, disabledSessionEngines: [] },
    resolveAllowedPath: async (p) => p,
  };

  const controller = sessionsEntry.createSessionController({
    config,
    agentHub,
    homeDir: home,
    dbPath: "",
  });
  t.after(() => controller.close());

  const listed = controller.listSessions({ force: true });
  const agItem = listed.sessions.find((s) => s.id === `antigravity:${agSid}`);
  assert.ok(agItem, "Running Antigravity session should be listed");
  assert.equal(agItem.status, "running");
  assert.equal(agItem.canStop, true, "Running Antigravity session without activeTaskId must allow canStop");

  const agStopRes = await controller.stopSession({ id: `antigravity:${agSid}` });
  assert.equal(agStopRes.ok, true);
  assert.equal(agStopRes.stopped, true);
  assert.equal(agStopRes.transport, "connect_rpc");
  assert.equal(cancelCalls.length, 1);
  assert.equal(cancelCalls[0].task.sessionId, agSid);
  assert.equal(cancelCalls[0].task.engine, "antigravity");
  assert.equal(cancelCalls[0].reason, "Stopped from Web UI");

  if (hasZstd) {
    const dshItem = listed.sessions.find((s) => s.id === `dsh:${dshSid}`);
    assert.ok(dshItem, "Running DSH session should be listed");
    assert.equal(dshItem.status, "running");
    assert.equal(dshItem.canStop, true, "Running DSH session without activeTaskId must allow canStop");

    const dshStopRes = await controller.stopSession({ id: `dsh:${dshSid}` });
    assert.equal(dshStopRes.ok, true);
    assert.equal(dshStopRes.stopped, true);
    const dshCancel = cancelCalls.find((c) => c.engine === "dsh");
    assert.ok(dshCancel);
    assert.equal(dshCancel.task.sessionId, dshSid);
    assert.equal(dshCancel.task.transport, "dsh_http");
  }
});

test("parseAntigravityEntries distinguishes running USER_INPUT/tool_calls from terminal DONE", () => {
  const now = Date.now();
  const baseOpts = {
    id: "ag-test-1",
    logFile: "/tmp/transcript.jsonl",
    mtimeMs: now - 1000,
    size: 256,
    needFull: false,
  };

  // 1. Fresh USER_INPUT with status DONE must be running + canStop=true
  const userInputSummary = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Run check" })],
      tailLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Run check" })],
    },
    baseOpts
  );
  assert.equal(userInputSummary.status, "running");
  assert.equal(userInputSummary.canStop, true);
  assert.equal(userInputSummary._logTerminalDone, undefined);

  // 2. PLANNER_RESPONSE with tool_calls and status DONE must still be running + canStop=true
  const plannerWithTools = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Inspect" })],
      tailLines: [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Running tool",
          tool_calls: [{ id: "tc-1", name: "run_command", args: { CommandLine: "npm test" } }],
        }),
      ],
    },
    baseOpts
  );
  assert.equal(plannerWithTools.status, "running");
  assert.equal(plannerWithTools.canStop, true);
  assert.equal(plannerWithTools._logTerminalDone, undefined);

  // 3. Tool step in RUNNING/PENDING keeps status running + canStop=true even on PLANNER_RESPONSE DONE
  const runningToolStep = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Wait" })],
      tailLines: [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Running",
          tool_calls: [{ id: "tc-pending", name: "read_file", status: "RUNNING" }],
        }),
      ],
    },
    baseOpts
  );
  assert.equal(runningToolStep.status, "running");
  assert.equal(runningToolStep.canStop, true);

  // 4. Terminal PLANNER_RESPONSE without tool_calls and status DONE -> ready + canStop=false
  const terminalPlanner = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Done?" })],
      tailLines: [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "All finished.",
          tool_calls: [],
        }),
      ],
    },
    baseOpts
  );
  assert.equal(terminalPlanner.status, "ready");
  assert.equal(terminalPlanner.canStop, false);
  assert.equal(terminalPlanner._logTerminalDone, true);

  // 5. TASK_COMPLETE -> ready + canStop=false
  const taskComplete = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Complete?" })],
      tailLines: [JSON.stringify({ type: "TASK_COMPLETE", status: "DONE", content: "Finished" })],
    },
    baseOpts
  );
  assert.equal(taskComplete.status, "ready");
  assert.equal(taskComplete.canStop, false);
  assert.equal(taskComplete._logTerminalDone, true);
});

test("resolveSessionTaskCalibration ignores stale _logTerminalDone until disk mtime advances past baselineMtimeMs", () => {
  const nowMs = Date.now();
  const reconcileCalls = [];
  const scheduleReconcile = (task, opts) => reconcileCalls.push({ taskId: task.taskId, opts });
  const mockHub = { acpManager: null };
  const probe = { engine: "antigravity", available: true, desktopRunning: true };

  // Newly dispatched task at baselineMtimeMs=10_000 while existing still has previous turn _logTerminalDone=true
  const authTask = {
    taskId: "t-follow-1",
    engine: "antigravity",
    sessionId: "ag-1",
    status: "working",
    createdAt: new Date(nowMs - 500).toISOString(),
    lastUpdatedAt: new Date(nowMs - 500).toISOString(),
    dispatchedAtMs: nowMs - 500,
    baselineMtimeMs: 10_000,
    remoteStopSupported: true,
  };

  const staleCalibration = resolveSessionTaskCalibration(
    mockHub,
    scheduleReconcile,
    [authTask],
    probe,
    { status: "ready", _logTerminalDone: true, sourceMtimeMs: 10_000, canStop: false },
    nowMs
  );
  assert.equal(staleCalibration.effStatus, "running");
  assert.equal(staleCalibration.canStop, true);
  assert.equal(reconcileCalls.some((c) => c.opts?.markDone), false);

  // Once disk log advances strictly past baselineMtimeMs with _logTerminalDone and ready -> completedOnDisk
  const doneCalibration = resolveSessionTaskCalibration(
    mockHub,
    scheduleReconcile,
    [authTask],
    probe,
    { status: "ready", _logTerminalDone: true, sourceMtimeMs: 11_500, canStop: false, preview: "Done!" },
    nowMs
  );
  assert.equal(doneCalibration.effStatus, "ready");
  assert.equal(doneCalibration.canStop, false);
  assert.equal(reconcileCalls.some((c) => c.opts?.markDone === true), true);
});

test("Antigravity waiting ask_question parses stringified questions JSON, sets canStop=true, and preserves state through SQLite controller", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const agId = "bbbbbbbb-1111-4222-8333-cccccccccccc";
  const repoDir = path.join(home, "workspace", "demo");
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agId, ".system_generated", "logs");
  await mkdir(repoDir, { recursive: true });
  await mkdir(agLogs, { recursive: true });

  const questionsPayload = [
    {
      header: "架构选型",
      is_multi_select: false,
      question: "桌面端 UI 与执行引擎采用哪种方案？",
      options: [
        "(Recommended) 自绘同构 React UI + 轻量 Host",
        { label: "复用官方界面", description: "受限于原生 DOM 结构" },
      ],
    },
  ];

  const transcriptPath = path.join(agLogs, "transcript.jsonl");
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", content: "对齐技术方案", created_at: "2026-12-11T12:00:00Z" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
        tool_calls: [
          {
            id: "tc_ask_1",
            name: "ask_question",
            args: { questions: JSON.stringify(questionsPayload) },
          },
        ],
        created_at: "2026-12-11T12:00:02Z",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // 1. Direct parser verification (both tail summary and full detail)
  const scanned = scanAntigravitySessions(home);
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0].status, "waiting");
  assert.equal(scanned[0].canStop, true);
  assert.equal(scanned[0].canReply, true);
  assert.equal(scanned[0].pendingQuestion?.questions?.length, 1);
  assert.equal(scanned[0].pendingQuestion.questions[0].question, "桌面端 UI 与执行引擎采用哪种方案？");
  assert.equal(scanned[0].pendingQuestion.questions[0].options.length, 2);

  const detail = loadAntigravitySessionDetail(home, agId);
  assert.equal(detail.status, "waiting");
  assert.equal(detail.canStop, true);
  assert.equal(detail.pendingQuestion?.questions?.[0]?.header, "架构选型");
  const pg = detail.timeline.find((it) => it.kind === "process_group");
  assert.ok(pg);
  const askStep = pg.steps.find((s) => s.variant === "ask");
  assert.ok(askStep);
  assert.equal(askStep.summary.includes("[架构选型] 桌面端 UI 与执行引擎采用哪种方案？"), true);
  assert.equal(askStep.summary.includes('\\"question\\"'), false, "process_group ask summary must not show raw escaped JSON");

  // 2. CORTEX_STEP_TYPE_ASK_QUESTION entry format also parses cleanly
  const directStepParsed = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", content: "Confirm" })],
      tailLines: [
        JSON.stringify({
          type: "CORTEX_STEP_TYPE_ASK_QUESTION",
          id: "step_ask_9",
          args: { questions: JSON.stringify([{ question: "继续部署吗？", is_multi_select: true, options: ["A", "B"] }]) },
        }),
      ],
    },
    { id: agId, logFile: transcriptPath, mtimeMs: Date.now(), needFull: true }
  );
  assert.equal(directStepParsed.status, "waiting");
  assert.equal(directStepParsed.canStop, true);
  assert.equal(directStepParsed.pendingQuestion?.questions?.[0]?.multiSelect, true);
  assert.deepEqual(
    directStepParsed.pendingQuestion?.questions?.[0]?.options.map((o) => o.label),
    ["A", "B"]
  );

  // 3. resolveSessionTaskCalibration keeps canStop=true for waiting Antigravity task
  const cal = resolveSessionTaskCalibration(
    { acpManager: null },
    () => {},
    [
      {
        taskId: "t-wait-1",
        engine: "antigravity",
        sessionId: agId,
        status: "input_required",
        createdAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        remoteStopSupported: true,
      },
    ],
    { engine: "antigravity", available: true, desktopRunning: true },
    { status: "waiting", canStop: true },
    Date.now()
  );
  assert.equal(cal.effStatus, "waiting");
  assert.equal(cal.canStop, true);

  // 4. Full sessionController + SQLite ui-cache preserves pendingQuestion & canStop=true across cold and cached reads, and clears after reply
  const cancelCalls = [];
  const agentHub = {
    events: new EventEmitter(),
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
          cancel: async (task, reason) => {
            cancelCalls.push({ task, reason });
            return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
          },
        },
      ],
    ]),
    probeEngines: () => [{ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }],
    store: {
      baseDir: path.join(home, ".local-mcp"),
      listTasks: () => [],
      listRegistered: () => [],
      getTask: () => null,
      readTaskOutput: () => ({ text: "" }),
    },
  };
  const config = {
    state: { allowAgents: true, allowedRoots: [repoDir], cwd: repoDir, disabledSessionEngines: [] },
    resolveAllowedPath: async (p) => p,
  };
  const controller = sessionsEntry.createSessionController({
    config,
    agentHub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => controller.close());

  const listed = controller.listSessions({ force: true });
  assert.equal(listed.sessions[0].status, "waiting");
  assert.equal(listed.sessions[0].canStop, true);
  assert.equal(listed.sessions[0].pendingQuestion?.questions?.length, 1);

  const firstDetail = controller.getSessionDetail(`antigravity:${agId}`);
  assert.equal(firstDetail.session.status, "waiting");
  assert.equal(firstDetail.session.canStop, true);
  assert.equal(firstDetail.session.pendingQuestion?.questions?.[0]?.question, "桌面端 UI 与执行引擎采用哪种方案？");

  // Second read hits SQLite turn cache -> must keep canStop=true and pendingQuestion
  const cachedDetail = controller.getSessionDetail(`antigravity:${agId}`);
  assert.equal(cachedDetail.session.status, "waiting");
  assert.equal(cachedDetail.session.canStop, true);
  assert.equal(cachedDetail.session.pendingQuestion?.questions?.[0]?.question, "桌面端 UI 与执行引擎采用哪种方案？");

  // Stop while waiting calls provider.cancel cleanly
  const stopRes = await controller.stopSession({ id: `antigravity:${agId}` });
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.stopped, true);
  assert.equal(cancelCalls.length, 1);

  // Answered transcript clears pendingQuestion and sets canStop=false
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", content: "对齐技术方案" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
        tool_calls: [{ id: "tc_ask_1", name: "ask_question", args: { questions: JSON.stringify(questionsPayload) } }],
      }),
      JSON.stringify({ source: "USER", type: "USER_INPUT", content: "选第一个方案" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "好的，已确认方案。", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );
  clearSummaryCache();
  const answeredList = controller.listSessions({ force: true });
  assert.equal(answeredList.sessions[0].status, "ready");
  assert.equal(answeredList.sessions[0].canStop, false);
  assert.equal(answeredList.sessions[0].pendingQuestion, null);
});

test("large JSONL (>2MB) tail fast-path, byte-offset incremental append, and before>0 full-history pagination", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { clearTailHotCache, TAIL_SEQ_BASE } = await import("../../src/ui/sessions/io-cache.js");
  clearSummaryCache();
  clearTailHotCache();

  const home = await realpath(await makeTempDir(t));
  const repoA = path.join(home, "workspace", "tail-repo");
  await mkdir(repoA, { recursive: true });

  // 1. > 2.2 MB Antigravity transcript + conversation_summaries.db workspace binding
  const agSid = "44445555-6666-4777-8888-999900001111";
  const agLog = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agLog), { recursive: true });
  const sumDb = new DatabaseSync(path.join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, last_modified_time TEXT);");
  sumDb
    .prepare("INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, last_modified_time) VALUES (?, ?, ?)")
    .run(agSid, JSON.stringify([`file:///${repoA.replaceAll("\\", "/").replace(/^\/+/, "")}`]), new Date().toISOString());
  sumDb.close();

  const bigPad = "X".repeat(3200);
  const agLines = [];
  const totalAgPairs = 340;
  for (let i = 1; i <= totalAgPairs; i += 1) {
    const tUser = new Date(Date.now() - (totalAgPairs * 2 - i * 2 + 20) * 1000).toISOString();
    const tDone = new Date(Date.now() - (totalAgPairs * 2 - i * 2 + 19) * 1000).toISOString();
    agLines.push(
      JSON.stringify({
        source: "USER",
        type: "USER_INPUT",
        content: i === 1 ? "Head title preserved on tail read" : `Turn ${i} user prompt`,
        created_at: tUser,
      })
    );
    agLines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-3.5-pro",
        content: `Checking ${i}`,
        tool_calls: [{ id: `ag_tc_${i}`, name: "read_file", args: { Path: path.join(repoA, "app.js") }, status: "DONE" }],
        created_at: tDone,
      })
    );
    agLines.push(JSON.stringify({ type: "TOOL_RESPONSE", tool_call_id: `ag_tc_${i}`, content: `file body ${i} ${bigPad}` }));
    agLines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-3.5-pro",
        input_tokens: 12000 + i,
        output_tokens: 300,
        content: `Turn ${i} answer\n${bigPad}`,
        tool_calls: [],
        created_at: tDone,
      })
    );
  }
  await writeFile(agLog, agLines.join("\n") + "\n", "utf8");

  // 2. > 2.2 MB Codex rollout
  const cxSid = "55556666-7777-4888-9999-000011112222";
  const cxFile = path.join(home, ".codex", "sessions", "2026", "12", "11", `rollout-2026-12-11-${cxSid}.jsonl`);
  await mkdir(path.dirname(cxFile), { recursive: true });
  const cxLines = [
    JSON.stringify({ type: "session_meta", payload: { id: cxSid, cwd: repoA } }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
  ];
  const totalCxPairs = 340;
  for (let i = 1; i <= totalCxPairs; i += 1) {
    cxLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: i === 1 ? "Codex head title preserved" : `Codex turn ${i}` }] },
      })
    );
    cxLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call", call_id: `cx_c_${i}`, name: "run_shell", arguments: '{"command":"echo ok"}' },
      })
    );
    cxLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: `cx_c_${i}`, output: `out-${i}-${bigPad}` },
      })
    );
    cxLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Codex answer ${i}\n${bigPad}` }] },
      })
    );
  }
  await writeFile(cxFile, cxLines.join("\n") + "\n", "utf8");

  const config = createRuntimeConfig({ cwd: repoA, env: { ALLOW_AGENTS: "1", LOCAL_CONTROL_ROOTS: home } });
  const agentHub = {
    events: new EventEmitter(),
    providers: new Map(),
    probeEngines: () => [
      { engine: "antigravity", installed: true, available: true, supportsPush: true },
      { engine: "codex", installed: true, available: true, cliInstalled: true, supportsPush: true },
    ],
    store: { baseDir: path.join(home, "hub"), listTasks: () => [], listRegistered: () => [], getTask: () => null },
  };
  const ctl = sessionsEntry.createSessionController({
    config,
    agentHub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => ctl.close());

  ctl.listSessions({ force: true });
  clearTailHotCache();

  // Tail fast-path on AG > 2MB
  const agPage1 = ctl.getSessionDetail(`antigravity:${agSid}`);
  assert.equal(agPage1.unchanged, false);
  assert.equal(agPage1.session.timeline.length, 15, "Default detail page limit should be 15");
  assert.equal(agPage1.session.hasMore, true);
  assert.equal(agPage1.session.hasOlder, true);
  assert.equal(agPage1.session.partialTail, true);
  assert.equal(agPage1.session.title, "Head title preserved on tail read");
  assert.equal(agPage1.session.cwd, repoA);
  assert.ok(agPage1.session.oldestSeq >= TAIL_SEQ_BASE);
  assert.match(agPage1.session.timeline[agPage1.session.timeline.length - 1].text, new RegExp(`Turn ${totalAgPairs} answer`));

  // Byte-offset incremental append (< 1ms path): append 1 new turn and verify seq stability + instant arrival
  const prevNewestSeq = agPage1.session.newestSeq;
  await appendFile(
    agLog,
    [
      JSON.stringify({ source: "USER", type: "USER_INPUT", content: "Incremental follow-up question", created_at: new Date().toISOString() }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Incremental follow-up answer", tool_calls: [], created_at: new Date().toISOString() }),
    ].join("\n") + "\n",
    "utf8"
  );
  const agInc = ctl.getSessionDetail(`antigravity:${agSid}`, { bypassTurnCache: true });
  assert.equal(agInc.session.timeline.length, 15);
  assert.equal(agInc.session.timeline[agInc.session.timeline.length - 2].text, "Incremental follow-up question");
  assert.equal(agInc.session.timeline[agInc.session.timeline.length - 1].text, "Incremental follow-up answer");
  assert.ok(agInc.session.newestSeq > prevNewestSeq, "Appended items must advance newestSeq monotonically");

  // Explicit upward pagination (before > 0) triggers full parse & joins seamlessly with tail page
  const agPage2 = ctl.getSessionDetail(`antigravity:${agSid}`, { before: agInc.session.oldestSeq, limit: 15 });
  assert.equal(agPage2.session.partialTail, undefined);
  assert.equal(agPage2.session.timeline.length, 15);
  assert.equal(agPage2.session.hasMore, true);
  assert.ok(agPage2.session.newestSeq < agPage2.session.totalTurns);
  const page2LastText = agPage2.session.timeline[agPage2.session.timeline.length - 1].text || "";
  const incFirstText = agInc.session.timeline[0].text || "";
  assert.notEqual(page2LastText, incFirstText, "before > 0 page must precede tail page without duplicate");

  // Tail fast-path on Codex > 2MB
  const cxPage1 = ctl.getSessionDetail(`codex:${cxSid}`);
  assert.equal(cxPage1.session.timeline.length, 15);
  assert.equal(cxPage1.session.hasMore, true);
  assert.equal(cxPage1.session.partialTail, true);
  assert.equal(cxPage1.session.title, "Codex head title preserved");
  assert.equal(cxPage1.session.cwd, repoA);
  assert.match(cxPage1.session.timeline[cxPage1.session.timeline.length - 1].text, new RegExp(`Codex answer ${totalCxPairs}`));

  const cxPage2 = ctl.getSessionDetail(`codex:${cxSid}`, { before: cxPage1.session.oldestSeq, limit: 15 });
  assert.equal(cxPage2.session.timeline.length, 15);
  assert.equal(cxPage2.session.totalTurns, totalCxPairs * 3);
  assert.equal(cxPage2.session.newestSeq, totalCxPairs * 3 - 15);
});

test("HTTP /api/ui/sessions and ?detail=... compress payloads > 2048 bytes with gzip and Vary: Accept-Encoding", async (t) => {
  const { createAgentHub } = await import("../../src/agents/hub.js");
  const { createAuditLogger } = await import("../../src/core/audit.js");
  const { createAuthService } = await import("../../src/core/auth.js");
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { createUiRouter } = await import("../../src/ui/api.js");
  const { clearTailHotCache } = await import("../../src/ui/sessions/io-cache.js");
  clearSummaryCache();
  clearTailHotCache();

  const home = await makeTempDir(t);
  const repo = path.join(home, "repo");
  await mkdir(repo, { recursive: true });
  const codexSid = "66667777-8888-4999-8000-111122223333";
  const codexFile = path.join(home, ".codex", "sessions", "2026", "12", "11", `rollout-2026-12-11-${codexSid}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  const lines = [JSON.stringify({ type: "session_meta", payload: { id: codexSid, cwd: repo } })];
  for (let i = 1; i <= 20; i += 1) {
    lines.push(JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `Prompt ${i}` }] } }));
    lines.push(JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Reply ${i}: ${"gzip-payload-".repeat(40)}` }] } }));
  }
  await writeFile(codexFile, lines.join("\n") + "\n", "utf8");
  const extraSessions = Array.from({ length: 24 }, (_, idx) => {
    const sid = `77778888-0000-4000-8000-${String(idx).padStart(12, "0")}`;
    return writeFile(
      path.join(home, ".codex", "sessions", "2026", "12", "11", `rollout-2026-12-11-${sid}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: repo } }) +
        "\n" +
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `Session list item ${idx} ${"details-".repeat(12)}` } }) +
        "\n",
      "utf8"
    );
  });
  await Promise.all(extraSessions);

  const config = createRuntimeConfig({
    cwd: repo,
    env: { SECRET_KEY: "gzip-test-secret", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: home, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => c || repo,
    audit: async () => {},
    providers: new Map(),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url || "/", "http://127.0.0.1"));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
  });

  const port = srv.address().port;
  const rawGet = (reqPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET", headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });

  // 1. Detail > 2048 bytes with Accept-Encoding: gzip -> compressed
  const gzDetail = await rawGet(`/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}`, {
    "Accept-Encoding": "gzip, deflate",
  });
  assert.equal(gzDetail.status, 200);
  assert.equal(gzDetail.headers["content-encoding"], "gzip");
  assert.match(String(gzDetail.headers["vary"] || ""), /Accept-Encoding/i);
  const parsedDetail = JSON.parse(zlib.gunzipSync(gzDetail.body).toString("utf8"));
  assert.equal(parsedDetail.ok, true);
  assert.equal(parsedDetail.session.timeline.length, 15);
  assert.ok(gzDetail.body.length < 2500, `Expected high gzip compression ratio, got ${gzDetail.body.length} bytes`);

  // 2. Detail without Accept-Encoding -> uncompressed JSON
  const plainDetail = await rawGet(`/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}`, {
    "Accept-Encoding": "identity",
  });
  assert.equal(plainDetail.status, 200);
  assert.equal(plainDetail.headers["content-encoding"], undefined);
  assert.ok(plainDetail.body.length > gzDetail.body.length * 3);

  // 3. List endpoint (> 2048 bytes when populated) with gzip
  const gzList = await rawGet("/api/ui/sessions?view=recent&limit=30", { "Accept-Encoding": "gzip" });
  assert.equal(gzList.status, 200);
  assert.equal(gzList.headers["content-encoding"], "gzip");
  assert.match(String(gzList.headers["vary"] || ""), /Accept-Encoding/i);
  const parsedList = JSON.parse(zlib.gunzipSync(gzList.body).toString("utf8"));
  assert.equal(parsedList.ok, true);
  assert.ok(parsedList.sessions.length >= 20);

  // 4. Small payload <= 2048 bytes (/api/ui/session-check) is NOT gzipped
  const smallRes = await rawGet("/api/ui/session-check", { "Accept-Encoding": "gzip" });
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers["content-encoding"], undefined);

  // 5. ETag / If-None-Match 304 Not Modified & sinceFingerprint fast-path on detail and list endpoints
  const detailEtag = String(gzDetail.headers["etag"] || "");
  assert.ok(detailEtag.startsWith('"') && detailEtag.endsWith('"'), `Expected ETag on detail response, got ${detailEtag}`);
  const detail304 = await rawGet(`/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}`, {
    "If-None-Match": detailEtag,
  });
  assert.equal(detail304.status, 304);
  assert.equal(detail304.body.length, 0);
  assert.equal(detail304.headers["etag"], detailEtag);

  const detailSinceRes = await rawGet(
    `/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}&sinceFingerprint=${encodeURIComponent(
      parsedDetail.session.version
    )}`,
    { "Accept-Encoding": "identity" }
  );
  assert.equal(detailSinceRes.status, 200);
  const detailSinceJson = JSON.parse(detailSinceRes.body.toString("utf8"));
  assert.equal(detailSinceJson.ok, true);
  assert.equal(detailSinceJson.unchanged, true);

  const listEtag = String(gzList.headers["etag"] || "");
  assert.ok(listEtag.startsWith('"list-'), `Expected ETag on list response, got ${listEtag}`);
  const list304 = await rawGet("/api/ui/sessions?view=recent&limit=30", {
    "If-None-Match": listEtag,
  });
  assert.equal(list304.status, 304);
  assert.equal(list304.body.length, 0);
  assert.equal(list304.headers["etag"], listEtag);
});

test("scanAntigravitySessions caches dir log paths across warm scans and skips blocking live RPC on prefetch/inactive sessions", async (t) => {
  const { utimes } = await import("node:fs/promises");
  const { createAgentHub } = await import("../../src/agents/hub.js");
  const { createAuditLogger } = await import("../../src/core/audit.js");
  const { createAuthService } = await import("../../src/core/auth.js");
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { createUiRouter } = await import("../../src/ui/api.js");
  const { scanAntigravitySessions } = await import("../../src/ui/sessions/antigravity.js");

  const home = await makeTempDir(t);
  const agSid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const logFile = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(logFile), { recursive: true });
  await writeFile(
    logFile,
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", content: "Old completed session" }),
      JSON.stringify({ type: "ASSISTANT_RESPONSE", content: "Done." }),
    ].join("\n") + "\n",
    "utf8"
  );
  const oldDate = new Date(Date.now() - 10 * 60 * 1000);
  await utimes(logFile, oldDate, oldDate);

  const first = scanAntigravitySessions(home, "");
  assert.equal(first.length, 1);
  assert.equal(first[0].id, `antigravity:${agSid}`);
  const second = scanAntigravitySessions(home, "");
  assert.equal(second.length, 1);
  assert.equal(second[0].sourceMtimeMs, first[0].sourceMtimeMs);

  let liveCalls = 0;
  const slowProvider = {
    engine: "antigravity",
    probe: () => ({ engine: "antigravity", available: true, binary: "antigravity", transport: "native" }),
    getLiveInteraction: () =>
      new Promise((resolve) => {
        liveCalls += 1;
        setTimeout(() => resolve({ waiting: false, running: false }), 400);
      }),
  };
  const config = createRuntimeConfig({
    cwd: home,
    env: { SECRET_KEY: "ag-fast-secret", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: home, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: home,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => c || home,
    audit: async () => {},
    providers: new Map([["antigravity", slowProvider]]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url || "/", "http://127.0.0.1"));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
  });

  const port = srv.address().port;
  const getJson = (reqPath) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      req.on("error", reject);
      req.end();
    });

  // Prime snapshot so controller knows session is old & completed
  await getJson("/api/ui/sessions?view=recent&limit=10");

  // Inactive old Antigravity session detail should NOT block on slow 400ms getLiveInteraction
  const t0 = Date.now();
  const res = await getJson(`/api/ui/sessions?detail=${encodeURIComponent(`antigravity:${agSid}`)}`);
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok(elapsed < 200, `Expected inactive antigravity detail < 200ms without RPC block, got ${elapsed}ms`);

  // Prefetch request must also return immediately without blocking on RPC
  const t1 = Date.now();
  const preRes = await getJson(`/api/ui/sessions?detail=${encodeURIComponent(`antigravity:${agSid}`)}&prefetch=1`);
  const preElapsed = Date.now() - t1;
  assert.equal(preRes.status, 200);
  assert.ok(preElapsed < 200, `Expected prefetch antigravity detail < 200ms, got ${preElapsed}ms`);
  assert.ok(liveCalls >= 1, "Background live interaction refresh should still be triggered asynchronously");
});

test("session-context-helpers persists reading anchors (LRU 30), restores viewport anchor without jumping, and isolates per-project workspace context", async () => {
  const {
    MAX_READING_ANCHORS,
    captureTimelineReadingAnchor,
    getReadingAnchor,
    getWorkspaceProjectContext,
    loadReadingAnchorsMap,
    resolveWorkspaceContextKey,
    restoreTimelineReadingPosition,
    setReadingAnchor,
    updateWorkspaceProjectContext,
  } = await import("../../src/ui/public/session-context-helpers.js");

  const makeMockStorage = () => {
    const store = new Map();
    return {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    };
  };

  // 1. Reading anchor persistence & 30-session LRU cap
  const sessStorage = makeMockStorage();
  const anchorMem = new Map();
  for (let i = 1; i <= 35; i += 1) {
    setReadingAnchor(sessStorage, anchorMem, `codex:s${i}`, {
      scrollTop: i * 100,
      stickyBottom: i % 2 === 0,
      anchorKey: `seq:${i}`,
      anchorOffset: -14,
    });
  }
  const reloadedMap = loadReadingAnchorsMap(sessStorage);
  assert.equal(reloadedMap.size, MAX_READING_ANCHORS);
  assert.equal(getReadingAnchor(sessStorage, new Map(), "codex:s1"), null, "Oldest sessions beyond 30 must be evicted");
  const s35 = getReadingAnchor(sessStorage, new Map(), "codex:s35");
  assert.equal(s35.stickyBottom, false);
  assert.equal(s35.anchorKey, "seq:35");
  assert.equal(s35.scrollTop, 3500);

  // 2. Capture & restore visible turn anchor across DOM height shifts when stickyBottom=false
  let topShift = 0;
  const makeChild = (seq, baseTop, height) => ({
    dataset: { turnSeq: String(seq) },
    getBoundingClientRect: () => ({ top: baseTop + topShift - tl.scrollTop, bottom: baseTop + height + topShift - tl.scrollTop }),
  });
  const children = [makeChild(10, 0, 200), makeChild(11, 200, 300), makeChild(12, 500, 300)];
  const tl = {
    scrollTop: 220,
    scrollHeight: 1000,
    clientHeight: 400,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: () => ({ children }),
  };
  const captured = captureTimelineReadingAnchor(tl, { stickyBottom: false });
  assert.equal(captured.stickyBottom, false);
  assert.equal(captured.anchorKey, "seq:11");
  assert.equal(captured.anchorOffset, -20);

  // Simulate earlier turn #10 growing by +120px while user is reading turn #11
  topShift = 120;
  tl.scrollHeight = 1120;
  restoreTimelineReadingPosition(tl, captured);
  assert.equal(tl.scrollTop, 340, "Viewport scrollTop must adjust by +120px so turn #11 stays pinned at -20px");

  // 3. Per-project workspace context isolation & preservation
  const localStore = makeMockStorage();
  const wsMem = new Map();
  const kA1 = resolveWorkspaceContextKey({ cwd: "C:\\Repo\\Alpha\\", projectKey: "C:/Repo/Alpha", projectName: "Alpha" });
  const kA2 = resolveWorkspaceContextKey({ cwd: "c:/repo/alpha", projectKey: "C:/Repo/Alpha", projectName: "Alpha" });
  const kB = resolveWorkspaceContextKey({ cwd: "C:\\Repo\\Beta", projectKey: "C:/Repo/Beta", projectName: "Beta" });
  assert.equal(kA1, kA2, "Same project with different casing/slashes must resolve to identical context key");
  assert.notEqual(kA1, kB);

  updateWorkspaceProjectContext(localStore, wsMem, kA1, {
    cwd: "C:\\Repo\\Alpha",
    filesSub: "src/ui",
    openFilePath: "C:\\Repo\\Alpha\\src\\ui\\api.js",
    openFileRelPath: "src/ui/api.js",
    fileViewMode: "source",
    previewScrollTop: 480,
  });
  updateWorkspaceProjectContext(localStore, wsMem, kB, {
    cwd: "C:\\Repo\\Beta",
    filesSub: "docs",
    openFilePath: "",
    previewScrollTop: 90,
  });

  const restoredA = getWorkspaceProjectContext(localStore, new Map(), kA2);
  const restoredB = getWorkspaceProjectContext(localStore, new Map(), kB);
  assert.equal(restoredA.openFileRelPath, "src/ui/api.js");
  assert.equal(restoredA.previewScrollTop, 480);
  assert.equal(restoredB.filesSub, "docs");
  assert.equal(restoredB.openFilePath, "");

  // 4. Verify app.js integration invariants
  const appSrc = await readFile(new URL("../../src/ui/public/app.js", import.meta.url), "utf8");
  assert.match(appSrc, /const DEFAULT_DETAIL_LIMIT = 15;/);
  assert.match(appSrc, /const MAX_DETAIL_CACHE = 120;/);
  assert.match(appSrc, /const shouldFollow = Boolean\(state\.stickyBottom\);/);
  assert.doesNotMatch(appSrc, /state\.stickyBottom \|\| distBefore <= 100/);
  assert.match(appSrc, /const shouldShow = !state\.stickyBottom && dist > STICKY_BOTTOM_LEAVE_THRESHOLD;/);
  assert.match(appSrc, /pill\.hidden = !shouldShow;/);
});

test("turn-folding, opencode, and zcode preserve truncation metadata and partial recovery", async t => {
  // 1. foldTimelineItems flags >48 steps and >8000-char messages and retains >6000 thinking text
  const manySteps = Array.from({ length: 55 }, (_, i) => ({
    kind: "tool",
    id: `tool-${i}`,
    name: "read_file",
    arguments: { path: `f-${i}.txt` },
    output: "ok",
    time: `2026-12-12T00:00:${String(i % 60).padStart(2, "0")}Z`,
  }));
  const longThink = "T".repeat(9000);
  const longReply = "R".repeat(8500);
  const folded = foldTimelineItems([
    { kind: "user", text: "U".repeat(8200), time: "2026-12-12T00:00:00Z" },
    ...manySteps,
    { kind: "thinking", text: longThink, time: "2026-12-12T00:00:59Z" },
    { kind: "assistant", text: longReply, isStageReply: false, time: "2026-12-12T00:01:00Z" },
  ]);
  const userItem = folded.find((x) => x.kind === "user");
  const groupItem = folded.find((x) => x.kind === "process_group");
  const assistantItem = folded.find((x) => x.kind === "assistant");
  assert.equal(userItem.truncated, true);
  assert.equal(userItem.originalChars, 8200);
  assert.equal(groupItem.stepsTruncated, true);
  assert.equal(groupItem.omittedStepsCount, 8);
  const thinkStep = groupItem.steps.find((s) => s.stepKind === "thinking");
  assert.ok(thinkStep);
  assert.equal(thinkStep.text.length, 9000);
  assert.equal(assistantItem.truncated, true);
  assert.equal(assistantItem.originalChars, 8500);

  // 2. loadOpenCodeSessionDetail survives a corrupt message JSON file and reports parseWarnings
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "local-mcp-oc-")));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  const sid = "oc-sess-1";
  const storageRoot = path.join(home, ".local", "share", "opencode", "storage");
  const msgDir = path.join(storageRoot, "message", sid);
  const partDir = path.join(storageRoot, "part", "msg-ok");
  await mkdir(msgDir, { recursive: true });
  await mkdir(partDir, { recursive: true });
  await writeFile(path.join(msgDir, "01-bad.json"), "{broken-json", "utf8");
  await writeFile(
    path.join(msgDir, "02-ok.json"),
    JSON.stringify({ id: "msg-ok", role: "user", time: { created: Date.now() } }),
    "utf8"
  );
  await writeFile(path.join(partDir, "p1.json"), JSON.stringify({ type: "text", text: "hello opencode" }), "utf8");
  const ocDetail = loadOpenCodeSessionDetail(home, sid, { cwd: home });
  assert.equal(ocDetail.parseWarnings, 1);
  assert.ok(ocDetail.timeline.some((item) => item.kind === "user" && item.text === "hello opencode"));
});

test("Grok Build / Cursor scanner, detail loader, deeplink routing, and Glass Agents CUA integration", async (t) => {
  const dir = await makeTempDir(t);
  const bcId = "bc-14d86809-8b99-4fed-bf91-6f5c4b6b42b1";
  const deeplink = `cursor://anysphere.cursor-deeplink/background-agent?bcId=${bcId}`;

  // 1. Deeplink & alias parsing
  const parsed = parseCursorDeepLink(deeplink);
  assert.deepEqual(parsed, {
    engine: "cursor",
    sessionId: bcId,
    kind: "background-agent",
    deeplink,
  });
  const parsedBareUuid = parseCursorDeepLink(
    "grok-build://anysphere.cursor-deeplink/background-agent?bcId=14d86809-8b99-4fed-bf91-6f5c4b6b42b1"
  );
  assert.equal(parsedBareUuid?.sessionId, bcId);
  assert.equal(parsedBareUuid?.deeplink, deeplink);
  assert.equal(buildCursorDeepLink(bcId), deeplink);
  assert.equal(isCursorCloudAgentId(bcId), true);
  assert.equal(normalizeEngineName("grokbuild"), "cursor");
  assert.equal(normalizeEngineName("grok-build"), "cursor");
  assert.equal(normalizeEngineName("Grok Build"), "cursor");
  assert.equal(parseEngineSessionTarget(deeplink)?.engine, "cursor");
  assert.equal(parseEngineSessionTarget(deeplink)?.sessionId, bcId);
  assert.deepEqual(parseEngineSessionTarget(`grokbuild:${bcId}`), { engine: "cursor", sessionId: bcId });

  // 2. Self-calibrating conversation-search body parser
  const reversedTurns = parseConversationSearchBody("assistant:\nHi - what would you like to build?\n\nuser:\nhi", {
    source: "cloud-cache",
  });
  assert.equal(reversedTurns.length, 2);
  assert.equal(reversedTurns[0].kind, "user");
  assert.equal(reversedTurns[0].text, "hi");
  assert.equal(reversedTurns[1].kind, "assistant");
  assert.match(reversedTurns[1].text, /what would you like to build/);

  const chronoTurns = parseConversationSearchBody("user:\nfirst question\n\nassistant:\nfirst answer", {
    source: "local",
  });
  assert.equal(chronoTurns[0].kind, "user");
  assert.equal(chronoTurns[1].kind, "assistant");

  // 3. Build realistic Cursor / Grok Build SQLite fixture (state.vscdb + conversation-search.db + workspaceStorage)
  const sqlite = getSqliteSync();
  assert.ok(sqlite?.DatabaseSync, "node:sqlite must be available");
  const fakeHome = path.join(dir, "home");
  const fakeAppData = path.join(dir, "appdata");
  const fakeProj = path.join(dir, "my-local-repo");
  await mkdir(fakeProj, { recursive: true });
  const userBase =
    process.platform === "win32"
      ? path.join(fakeAppData, "Cursor")
      : process.platform === "darwin"
      ? path.join(fakeHome, "Library", "Application Support", "Cursor")
      : path.join(fakeHome, ".config", "Cursor");
  const gsDir = path.join(userBase, "User", "globalStorage");
  const wsDir = path.join(userBase, "User", "workspaceStorage", "ws-local-1");
  await mkdir(gsDir, { recursive: true });
  await mkdir(wsDir, { recursive: true });
  const projUri =
    process.platform === "win32"
      ? `file:///${fakeProj.replace(/\\/g, "/")}`
      : `file://${fakeProj}`;
  await writeFile(path.join(wsDir, "workspace.json"), JSON.stringify({ folder: projUri }), "utf8");

  const now = Date.now();
  const localCompId = "aaaaaaaa-1111-4222-8333-444444444444";
  const stateDbPath = path.join(gsDir, "state.vscdb");
  const stateDb = new sqlite.DatabaseSync(stateDbPath);
  stateDb.exec(`
    CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY,
      workspaceId TEXT,
      createdAt INTEGER,
      lastUpdatedAt INTEGER,
      isArchived INTEGER,
      isSubagent INTEGER,
      recency INTEGER,
      checkpointAt INTEGER,
      subagentTypeName TEXT,
      value TEXT
    );
  `);
  stateDb
    .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
    .run(
      "cloudAgentRepository.agents.grok%7Cuser_demo",
      JSON.stringify([
        {
          bcId,
          createdAt: now - 12000,
          updatedAt: now - 2000,
          lastMessageActivityAtMs: now - 2000,
          workspaceRootPath: "/agent",
          name: "General greeting",
          branchName: "main",
          repoUrl: "origin.cursor.com/git/quiet-phoenix/tmp-demo",
          status: 2,
          workflowStatus: 2,
          hasPendingInteraction: false,
          isArchived: false,
          modelDetails: { modelName: "grok-code-fast", maxMode: false },
        },
      ])
    );
  stateDb
    .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
    .run(
      "glass.cloudAgentProjects.v1",
      JSON.stringify([{ id: "proj-1", name: "quiet-phoenix/tmp-demo" }])
    );
  stateDb
    .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
    .run("glass.cloudAgentProjectMembership.v1", JSON.stringify({ [bcId]: "proj-1" }));

  // Draft + empty ephemeral composer should be skipped; real local composer should be kept
  stateDb
    .prepare(
      "INSERT INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, value) VALUES (?, ?, ?, ?, 0, 0, ?, ?)"
    )
    .run(
      "empty-state-draft",
      "empty-window",
      now - 5000,
      now - 5000,
      now - 5000,
      JSON.stringify({ composerId: "empty-state-draft", isDraft: true })
    );
  stateDb
    .prepare(
      "INSERT INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, value) VALUES (?, ?, ?, ?, 0, 0, ?, ?)"
    )
    .run(
      localCompId,
      "ws-local-1",
      now - 9000,
      now - 5000,
      now - 5000,
      JSON.stringify({ composerId: localCompId, name: "Fix build script", isDraft: false })
    );
  stateDb
    .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
    .run(
      `composerData:${localCompId}`,
      JSON.stringify({
        composerId: localCompId,
        name: "Fix build script",
        createdAt: now - 9000,
        lastUpdatedAt: now - 5000,
        fullConversationHeadersOnly: [
          { bubbleId: "b1", type: 1 },
          { bubbleId: "b2", type: 2 },
        ],
      })
    );
  stateDb
    .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
    .run(`bubbleId:${localCompId}:b1`, JSON.stringify({ bubbleId: "b1", type: 1, text: "Check package.json", createdAt: now - 8000 }));
  stateDb
    .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
    .run(
      `bubbleId:${localCompId}:b2`,
      JSON.stringify({
        bubbleId: "b2",
        type: 2,
        text: "All scripts look healthy.",
        thinking: { text: "Inspecting package scripts." },
        toolFormerData: {
          toolCallId: "tc-1",
          name: "read_file",
          rawArgs: JSON.stringify({ path: "package.json" }),
          result: "{\"name\":\"demo\"}",
          status: "completed",
        },
        createdAt: now - 5000,
      })
    );
  stateDb.close();

  const searchDbPath = path.join(gsDir, "conversation-search.db");
  const searchDb = new sqlite.DatabaseSync(searchDbPath);
  searchDb.exec(`
    CREATE TABLE conversations (
      fts_rowid INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      scope TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      branches TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      is_archived INTEGER NOT NULL
    );
    CREATE TABLE conversation_fts_content (id INTEGER PRIMARY KEY, c0 TEXT, c1 TEXT, c2 TEXT);
  `);
  searchDb
    .prepare("INSERT INTO conversations VALUES (1, 'cloud-cache', 'scope-1', ?, 'General greeting', 'main', ?, 0)")
    .run(bcId, now - 2000);
  searchDb
    .prepare("INSERT INTO conversation_fts_content VALUES (1, 'General greeting', ?, 'main')")
    .run("assistant:\nHi - what would you like to build?\n\nuser:\nhi");
  searchDb.close();

  const testEnv = { ...process.env, APPDATA: fakeAppData, XDG_CONFIG_HOME: path.join(fakeHome, ".config") };
  const scanned = scanCursorSessions(fakeHome, "", { env: testEnv });
  assert.equal(scanned.length, 2, "must scan cloud agent + local composer and skip drafts");
  const cloudSum = scanned.find((s) => s.sessionId === bcId);
  const localSum = scanned.find((s) => s.sessionId === localCompId);
  assert.ok(cloudSum);
  assert.equal(cloudSum.title, "General greeting");
  assert.equal(cloudSum.projectName, "quiet-phoenix/tmp-demo");
  assert.equal(cloudSum.cwd, "", "remote /agent path must not pollute local cwd");
  assert.equal(cloudSum.deeplink, deeplink);
  assert.equal(cloudSum.branch, "main");
  assert.equal(cloudSum.usage?.model, "grok-code-fast");
  assert.ok(localSum);
  assert.equal(localSum.cwd, fakeProj);

  const ids = scanCursorSessionIds(fakeHome, 20, { env: testEnv });
  assert.ok(ids.some((x) => x.sessionId === bcId));

  // Detail loading via full deeplink & local composer with toolFormerData
  const cloudDetail = loadCursorSessionDetail(fakeHome, deeplink, cloudSum, { env: testEnv });
  assert.equal(cloudDetail.sessionId, bcId);
  assert.equal(cloudDetail.timeline.length, 2);
  assert.equal(cloudDetail.timeline[0].kind, "user");
  assert.equal(cloudDetail.timeline[0].text, "hi");
  assert.equal(cloudDetail.timeline[1].kind, "assistant");

  const localDetail = loadCursorSessionDetail(fakeHome, localCompId, localSum, { env: testEnv });
  assert.ok(localDetail.timeline.some((x) => x.kind === "user" && x.text === "Check package.json"));
  assert.ok(localDetail.timeline.some((x) => x.kind === "process_group"));
  assert.ok(localDetail.timeline.some((x) => x.kind === "assistant" && x.text === "All scripts look healthy."));

  // 4. Unified Grok Build Agents window matching + classic project isolation
  const glassWins = [
    { window_id: 201, pid: 5001, app_name: "Cursor", title: "Grok Build Agents", is_on_screen: true, bounds: { width: 1200, height: 800 } },
  ];
  assert.equal(matchDesktopWindow("cursor", glassWins, { cwd: fakeProj })?.window_id, 201);
  const macGrokWins = [
    { window_id: 202, pid: 5002, app_name: "Grok Build", title: "Grok Build Agents", is_on_screen: true, bounds: { width: 1200, height: 800 } },
  ];
  assert.equal(matchDesktopWindow("cursor", macGrokWins, { cwd: fakeProj })?.window_id, 202);
  const otherProjWins = [
    { window_id: 203, pid: 5003, app_name: "Cursor", title: "other-project - Cursor", is_on_screen: true, bounds: { width: 1200, height: 800 } },
  ];
  assert.equal(matchDesktopWindow("cursor", otherProjWins, { cwd: fakeProj }), null);

  // 5. Desktop IDE adapter focuses bcId via cursor:// deeplink before CUA push, and hub routes deeplink target
  const openedLinks = [];
  const cuaLog = [];
  const mockCua = {
    async callTool(name, args) {
      cuaLog.push({ name, args });
      if (name === "list_windows") return { structuredContent: { windows: glassWins } };
      if (name === "inspect_window") {
        return {
          structuredContent: {
            ui_tree_revision: 1,
            elements: [{ element_token: "inp-1", role: "textarea", name: "Ask Grok Build", frame: { x: 100, y: 600, width: 600, height: 80 } }],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const cursorAdapter = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(fakeHome, ".cursor"),
    cliNames: [],
    findBundled: () => path.join(dir, "Cursor.exe"),
    openDeepLink: ({ deeplink: link }) => {
      openedLinks.push(link);
      return true;
    },
    deepLinkWaitMs: 0,
    cuaClient: mockCua,
    homeDir: fakeHome,
    env: testEnv,
  });
  await cursorAdapter.refreshProbe();
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: fakeProj,
    homeDir: fakeHome,
    env: testEnv,
    providers: new Map([["cursor", cursorAdapter]]),
  });
  const listed = await hub.listAgents({ include_sessions: true, engine: "grokbuild" });
  assert.ok(listed.discoveredSessions.some((s) => s.sessionId === bcId));

  const notifyRes = await hub.notifyOrInbox({
    to_agent: deeplink,
    message: "follow up on cloud agent",
  });
  assert.equal(notifyRes.delivery, "push");
  assert.equal(notifyRes.transport, "cua_ui");
  assert.deepEqual(openedLinks, [deeplink]);
  assert.ok(cuaLog.some((c) => c.name === "type_text" && c.args.text === "follow up on cloud agent"));

  // 6. SessionController resolves detail by full cursor:// deeplink
  const cfg = createRuntimeConfig({ cwd: fakeProj, env: { ...testEnv, SECRET_KEY: "test-secret" } });
  const ctl = sessionsEntry.createSessionController({
    config: cfg,
    agentHub: hub,
    homeDir: fakeHome,
    dbPath: path.join(dir, "ui-cache.sqlite"),
    env: testEnv,
    enableTurnIndexer: false,
  });
  t.after(() => ctl.close());
  const ctlDetail = ctl.getSessionDetail(deeplink);
  assert.equal(ctlDetail.session?.id, `cursor:${bcId}`);
  assert.equal(ctlDetail.session?.timeline?.length, 2);
});

test("running non-ACP Codex session prefers structured disk rollout timeline over concatenated raw task stdout", async (t) => {
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { createAgentHub } = await import("../../src/agents/hub.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "localmcp-codex-live-"));

  const fakeHome = path.join(dir, "home");
  const fakeProj = path.join(dir, "proj");
  const sid = "01a27d13-56e5-78b1-87a3-7757b9e4b50f";
  const rolloutDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "16");
  await mkdir(rolloutDir, { recursive: true });
  await mkdir(fakeProj, { recursive: true });
  const rolloutPath = path.join(rolloutDir, `rollout-2026-12-16T12-19-14-${sid}.jsonl`);
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: fakeProj, timestamp: "2026-12-16T04:19:14.000Z" } }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:15.000Z",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "请优化桌面端 Shader 并构建验图" }] },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:18.000Z",
      payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "我会先对照官网 Shader 和当前源码。" }] },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:19.000Z",
      payload: { type: "custom_tool_call", call_id: "call_1", name: "exec", input: "{\"cmd\":\"npm run desktop:ui\"}" },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:21.000Z",
      payload: { type: "custom_tool_call_output", call_id: "call_1", output: "built in 500ms" },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:22.000Z",
      payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "构建已通过，准备验图。" }] },
    }),
  ];
  await writeFile(rolloutPath, `${lines.join("\n")}\n`, "utf8");

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: fakeProj,
    homeDir: fakeHome,
    providers: new Map(),
  });
  const liveTask = hub.store.createTask({
    engine: "codex",
    mode: "continue",
    cwd: fakeProj,
    prompt: "",
    sessionId: sid,
    status: "running",
    pid: process.pid,
  });
  hub.store.appendTaskOutput(liveTask.taskId, "我会先对照官网 Shader 和当前源码。构建已通过，准备验图。");

  const cfg = createRuntimeConfig({ cwd: fakeProj, env: { SECRET_KEY: "test-secret" } });
  const ctl = sessionsEntry.createSessionController({
    config: cfg,
    agentHub: hub,
    homeDir: fakeHome,
    dbPath: path.join(dir, "ui-cache.sqlite"),
    enableTurnIndexer: false,
  });
  t.after(async () => {
    ctl.close();
    await rm(dir, { recursive: true, force: true });
  });

  await ctl.listSessions({ force: true });
  const detailRes = ctl.getSessionDetail(`codex:${sid}`);
  const sess = detailRes.session;
  assert.ok(sess, "session detail should load");
  assert.equal(sess.status, "running");
  assert.equal(sess.activeTaskId, liveTask.taskId);
  assert.ok(Array.isArray(sess.timeline) && sess.timeline.length >= 2, "should return structured rollout timeline, not 1 concatenated stdout blob");
  assert.equal(sess.timeline[0].kind, "user");
  assert.match(sess.timeline[0].text, /优化桌面端 Shader/);
  const pg = sess.timeline.find((it) => it.kind === "process_group");
  assert.ok(pg, "should include structured process_group with tool calls and stage replies");
  assert.ok(pg.steps.some((st) => st.stepKind === "tool"), "process_group should preserve tool call step");
  assert.ok(pg.steps.filter((st) => st.stepKind === "commentary").length === 2, "commentary stages should remain separate, not glued");
});
