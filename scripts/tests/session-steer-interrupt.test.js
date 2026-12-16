import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createAgentHub } from "../../src/agents/hub.js";
import {
  formatSteerFallbackHint,
  normalizeDeliveryMode,
  resolveSessionControlCapabilities,
  waitForSessionSettled,
} from "../../src/agents/session-control.js";
import { createAntigravityAdapter } from "../../src/agents/providers/antigravity.js";
import { createClaudeAdapter } from "../../src/agents/providers/claude.js";
import { createCodexAdapter } from "../../src/agents/providers/codex.js";
import { createDesktopIdeAdapter } from "../../src/agents/providers/desktop-ide.js";
import { createDshAdapter } from "../../src/agents/providers/dsh.js";
import { createOpenCodeAdapter } from "../../src/agents/providers/opencode.js";
import { createPiAdapter } from "../../src/agents/providers/pi.js";
import {
  cancelZCodeAppServerTurn,
  getZCodeTurnStatus,
  runZCodeAppServerTurn,
  steerZCodeAppServerTurn,
} from "../../src/agents/providers/zcode-app-server.js";
import { createAcpProvider } from "../../src/agents/acp-runner.js";
import { deliverEngineInboxMessage } from "../../src/agents/zcode-inbox.js";
import { buildMeshSkillFiles } from "../../src/core/mesh.js";
import { createToolRegistry } from "../../src/tools/registry.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-steer-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("session-control normalizes delivery modes, exposes accurate per-transport capabilities, and keeps tool descriptors within 15800B", async () => {
  assert.equal(normalizeDeliveryMode({}), "auto");
  assert.equal(normalizeDeliveryMode({ interrupt: true }), "interrupt");
  assert.equal(normalizeDeliveryMode({ delivery_mode: "steer" }), "steer");
  assert.equal(normalizeDeliveryMode({ deliveryMode: "queue" }), "queue");
  assert.equal(normalizeDeliveryMode({ action: "steer" }), "steer");
  assert.equal(normalizeDeliveryMode({ action: "interrupt" }), "interrupt");
  assert.equal(normalizeDeliveryMode({ action: "steer", interrupt: true }), "interrupt");

  assert.equal(resolveSessionControlCapabilities({ engine: "codex", transport: "codex_app_server" }).steerStrategy, "turn_steer");
  assert.equal(resolveSessionControlCapabilities({ engine: "pi", transport: "pi_rpc" }).steerStrategy, "pi_steer");
  assert.equal(resolveSessionControlCapabilities({ engine: "claude", transport: "claude_stream_json" }).steerStrategy, "claude_stream_json");
  assert.equal(resolveSessionControlCapabilities({ engine: "opencode", transport: "opencode_http" }).steerStrategy, "opencode_prompt_async");
  assert.equal(resolveSessionControlCapabilities({ engine: "antigravity", transport: "agentapi" }).steerStrategy, "agentapi_inject");
  assert.equal(resolveSessionControlCapabilities({ engine: "dsh", transport: "dsh_http" }).steerStrategy, "dsh_steer");
  assert.equal(resolveSessionControlCapabilities({ engine: "cursor", transport: "cua_ui" }).interruptStrategy, "cua_stop");
  assert.equal(resolveSessionControlCapabilities({ engine: "claude", transport: "claude_cli" }).steerSupported, false);
  assert.equal(resolveSessionControlCapabilities({ engine: "kimi", useAcp: true }).steerSupported, false);
  assert.equal(resolveSessionControlCapabilities({ engine: "kimi", useAcp: true }).interruptStrategy, "acp_cancel");

  const fast = await waitForSessionSettled({ checkBusy: () => false, timeoutMs: 500, pollMs: 20 });
  assert.equal(fast.settled, true);
  assert.equal(fast.attempts, 1);

  let polls = 0;
  const waited = await waitForSessionSettled({
    checkBusy: () => {
      polls += 1;
      return polls < 3;
    },
    timeoutMs: 1000,
    pollMs: 20,
  });
  assert.equal(waited.settled, true);
  assert.equal(waited.attempts, 3);
  assert.match(formatSteerFallbackHint({ engine: "gemini", transport: "gemini_cli" }), /delivery_mode='interrupt'/);

  for (const platform of ["win32", "darwin", "linux"]) {
    const registry = createToolRegistry({
      config: {
        state: {
          platform,
          permissions: {
            ALLOW_READ: true,
            ALLOW_WRITES: true,
            ALLOW_WRITE: true,
            ALLOW_SHELL: true,
            ALLOW_EXEC: true,
            ALLOW_GUI: true,
            ALLOW_SCREEN: true,
            ALLOW_SCREENSHOT: true,
            ALLOW_OPEN: true,
            ALLOW_AGENT: true,
            ALLOW_AGENTS: true,
            ALLOW_APPLESCRIPT: true,
            ALLOW_BRIDGE: true,
          },
          allowedRoots: [],
        },
      },
      agentHub: {},
    });
    const tools = registry.descriptorsFor({ kind: "secret-key" });
    const bytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
    assert.ok(bytes < 15800, `${platform} descriptors bytes ${bytes} must stay < 15800`);
    const dispatchTool = tools.find((x) => x.name === "agent_dispatch");
    const notifyTool = tools.find((x) => x.name === "agent_notify");
    assert.deepEqual(dispatchTool.inputSchema.properties.delivery_mode.enum, ["auto", "steer", "queue", "interrupt"]);
    assert.ok(notifyTool.inputSchema.properties.action.enum.includes("steer"));
    assert.ok(notifyTool.inputSchema.properties.action.enum.includes("interrupt"));
  }
});

test("Claude persistent stream-json supports mid-turn steer, strict queue, and in-process control_request interrupt", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  await mkdir(path.join(homeDir, ".claude"), { recursive: true });
  const traceFile = path.join(dir, "claude-trace.json");
  const mockScript = path.join(dir, "mock-claude-stream.mjs");
  await writeFile(
    mockScript,
    [
      "import { writeFileSync } from 'node:fs';",
      `const traceFile = ${JSON.stringify(traceFile)};`,
      "const trace = { userMessages: [], interrupts: [] };",
      "const save = () => writeFileSync(traceFile, JSON.stringify(trace), 'utf8');",
      "const sid = 'claude_stream_01';",
      "let activeTimer = null;",
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  const lines = buf.split('\\n');",
      "  buf = lines.pop() ?? '';",
      "  for (const line of lines) {",
      "    const raw = line.trim();",
      "    if (!raw) continue;",
      "    const msg = JSON.parse(raw);",
      "    if (msg.type === 'user') {",
      "      const text = String(msg.message?.content || '');",
      "      trace.userMessages.push(text);",
      "      save();",
      "      if (text.includes('HOLD_TURN')) {",
      "        process.stdout.write(JSON.stringify({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'working...' }] } }) + '\\n');",
      "        activeTimer = setTimeout(() => {",
      "          activeTimer = null;",
      "          process.stdout.write(JSON.stringify({ type: 'result', session_id: sid, result: 'turn-1-done', is_error: false }) + '\\n');",
      "        }, 2500);",
      "      } else if (text.includes('STEER_FINISH')) {",
      "        if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }",
      "        process.stdout.write(JSON.stringify({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'steered-ok' }] } }) + '\\n');",
      "        process.stdout.write(JSON.stringify({ type: 'result', session_id: sid, result: 'steered-ok', is_error: false }) + '\\n');",
      "      } else {",
      "        process.stdout.write(JSON.stringify({ type: 'result', session_id: sid, result: 'ack:' + text, is_error: false }) + '\\n');",
      "      }",
      "    } else if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {",
      "      trace.interrupts.push(msg.request_id);",
      "      save();",
      "      if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }",
      "      process.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success' } }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ type: 'result', session_id: sid, subtype: 'interrupted', is_error: true, result: 'interrupted' }) + '\\n');",
      "    }",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const claude = createClaudeAdapter({
    findBin: () => mockScript,
    homeDir,
    env: { ANTHROPIC_API_KEY: "sk-ant-test-fixture" },
    streamRpc: true,
    spawnStreamRpc: ({ cwd, env }) =>
      spawn(process.execPath, [mockScript], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
    authStatusFn: () => ({ loggedIn: true }),
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([["claude", claude]]),
  });
  t.after(() => hub.close());

  // 1. Start long-running turn
  const t1 = await hub.dispatchTask({ engine: "claude", prompt: "HOLD_TURN initial", cwd: dir });
  assert.equal(t1.transport, "claude_stream_json");
  for (let i = 0; i < 30; i += 1) {
    if (hub.store.getTask(t1.task.taskId)?.sessionId === "claude_stream_01") break;
    await delay(25);
  }
  assert.equal(hub.store.getTask(t1.task.taskId)?.sessionId, "claude_stream_01");

  // 2. Queue explicitly while busy -> must NOT steer into active turn yet!
  const q1 = await hub.dispatchTask({
    target: "claude:claude_stream_01",
    prompt: "QUEUED_AFTER_TURN1",
    delivery_mode: "queue",
    cwd: dir,
  });
  assert.equal(q1.delivery, "queue");
  assert.equal(q1.queued, true);
  assert.equal(q1.task.status, "queued");

  // 3. Mid-turn steer via agent_notify(action="steer") -> injects directly over stdin!
  const s1 = await hub.notifyOrInbox({
    action: "steer",
    to_agent: "claude:claude_stream_01",
    message: "STEER_FINISH add validation",
  });
  assert.equal(s1.delivery, "push");
  assert.equal(s1.steered, true);
  assert.equal(s1.steerStrategy, "claude_stream_json");
  assert.equal(s1.transport, "claude_stream_json");

  // Turn 1 completes -> queued task q1 drains and finishes automatically!
  for (let i = 0; i < 40; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: q1.task.taskId });
    if (r.task.status === "completed") break;
    await delay(40);
  }
  assert.equal(hub.store.getTask(t1.task.taskId).status, "completed");
  assert.equal(hub.store.getTask(q1.task.taskId).status, "completed");

  // 4. Start another long turn, then interrupt + redirect via agent_notify(action="interrupt", message=...)
  const t2 = await hub.dispatchTask({ target: "claude:claude_stream_01", prompt: "HOLD_TURN second", cwd: dir });
  assert.equal(t2.task.status, "working");
  await delay(50);

  const intRes = await hub.notifyOrInbox({
    action: "interrupt",
    to_agent: "claude:claude_stream_01",
    message: "REDIRECT_NOW fix auth",
  });
  assert.equal(intRes.interrupted, true);
  assert.equal(intRes.delivery, "push");
  assert.deepEqual(intRes.interruptedTaskIds, [t2.task.taskId]);
  assert.equal(hub.store.getTask(t2.task.taskId).status, "cancelled");

  let trace = null;
  for (let i = 0; i < 40; i += 1) {
    try {
      const parsed = JSON.parse(await readFile(traceFile, "utf8"));
      if (
        Array.isArray(parsed?.interrupts) &&
        parsed.interrupts.length >= 1 &&
        Array.isArray(parsed?.userMessages) &&
        parsed.userMessages.some((m) => m.includes("REDIRECT_NOW fix auth"))
      ) {
        trace = parsed;
        break;
      }
    } catch {}
    await delay(40);
  }
  assert.ok(trace, "traceFile should contain valid JSON after interrupt + redirect");
  assert.equal(trace.interrupts.length, 1);
  assert.ok(trace.userMessages.some((m) => m.includes("STEER_FINISH add validation")));
  assert.ok(trace.userMessages.some((m) => m.includes("REDIRECT_NOW fix auth")));
});

test("Codex app-server and Pi RPC distinguish steer vs strict queue and support sessionId-only interrupt", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  await mkdir(path.join(homeDir, ".codex"), { recursive: true });
  await mkdir(path.join(homeDir, ".pi"), { recursive: true });

  // Mock Codex app-server
  const codexTracePath = path.join(dir, "codex-trace.json");
  const codexMock = path.join(dir, "mock-codex-rpc.mjs");
  await writeFile(
    codexMock,
    [
      "import { writeFileSync } from 'node:fs';",
      `const out = ${JSON.stringify(codexTracePath)};`,
      "const log = { steers: [], interrupts: [], starts: [] };",
      "const save = () => writeFileSync(out, JSON.stringify(log), 'utf8');",
      "let turnCount = 0; let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (c) => {",
      "  buf += c; const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
      "  for (const line of lines) {",
      "    if (!line.trim()) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') { process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n'); }",
      "    else if (msg.method === 'thread/start') { process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_ctrl_01' } } }) + '\\n'); }",
      "    else if (msg.method === 'thread/resume') { process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId } } }) + '\\n'); }",
      "    else if (msg.method === 'turn/start') {",
      "      turnCount += 1; const tid = 'turn_' + turnCount;",
      "      const text = msg.params?.input?.[0]?.text || '';",
      "      log.starts.push(text); save();",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: tid } } }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: tid } } }) + '\\n');",
      "      if (text.includes('FINISH_FAST')) {",
      "        setTimeout(() => process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } }) + '\\n'), 40);",
      "      }",
      "    } else if (msg.method === 'turn/steer') {",
      "      log.steers.push(msg.params); save();",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
      "    } else if (msg.method === 'turn/interrupt') {",
      "      log.interrupts.push(msg.params); save();",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted' } } }) + '\\n');",
      "    }",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  // Mock Pi RPC
  const piTracePath = path.join(dir, "pi-trace.json");
  const piMock = path.join(dir, "mock-pi-rpc.mjs");
  await writeFile(
    piMock,
    [
      "import { writeFileSync } from 'node:fs';",
      `const out = ${JSON.stringify(piTracePath)};`,
      "const log = { steers: [], followUps: [], aborts: 0 };",
      "const save = () => writeFileSync(out, JSON.stringify(log), 'utf8');",
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (c) => {",
      "  buf += c; const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
      "  for (const line of lines) {",
      "    if (!line.trim()) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.type === 'get_state') { process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'get_state', success: true, data: { sessionId: 'pi_ctrl_01' } }) + '\\n'); }",
      "    else if (msg.type === 'prompt') {",
      "      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n');",
      "    } else if (msg.type === 'steer') {",
      "      log.steers.push(msg.message); save();",
      "      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'steer', success: true }) + '\\n');",
      "    } else if (msg.type === 'follow_up') {",
      "      log.followUps.push(msg.message); save();",
      "      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'follow_up', success: true }) + '\\n');",
      "    } else if (msg.type === 'abort') {",
      "      log.aborts += 1; save();",
      "      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'abort', success: true }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');",
      "    }",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const codex = createCodexAdapter({
    findBin: () => codexMock,
    homeDir,
    env: { OPENAI_API_KEY: "sk-test-codex-key" },
    appServer: true,
    spawnAppServer: ({ cwd, env }) =>
      spawn(process.execPath, [codexMock], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  const pi = createPiAdapter({
    findBin: () => piMock,
    homeDir,
    env: { ANTHROPIC_API_KEY: "sk-ant-test-pi" },
    spawnRpc: ({ cwd, env }) =>
      spawn(process.execPath, [piMock], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([
      ["codex", codex],
      ["pi", pi],
    ]),
  });
  t.after(() => hub.close());

  // Codex: start -> explicit queue (does NOT steer) -> explicit steer -> pure sessionId interrupt
  const c1 = await hub.dispatchTask({ engine: "codex", prompt: "long codex work", cwd: dir });
  assert.equal(c1.task.sessionId, "thr_ctrl_01");

  const cQueued = await hub.dispatchTask({
    target: "codex:thr_ctrl_01",
    prompt: "FINISH_FAST queued codex work",
    delivery_mode: "queue",
    cwd: dir,
  });
  assert.equal(cQueued.delivery, "queue");
  assert.equal(cQueued.queued, true);

  const cSteer = await hub.notifyOrInbox({
    action: "steer",
    to_agent: "codex:thr_ctrl_01",
    message: "use strict typescript",
  });
  assert.equal(cSteer.delivery, "push");
  assert.equal(cSteer.steered, true);
  assert.equal(cSteer.steerStrategy, "turn_steer");

  const cStop = await hub.notifyOrInbox({
    action: "interrupt",
    to_agent: "codex:thr_ctrl_01",
  });
  assert.equal(cStop.interrupted, true);
  assert.deepEqual(cStop.interruptedTaskIds, [c1.task.taskId]);
  assert.equal(hub.store.getTask(c1.task.taskId).status, "cancelled");

  const codexTrace = JSON.parse(await readFile(codexTracePath, "utf8"));
  assert.equal(codexTrace.steers.length, 1);
  assert.equal(codexTrace.interrupts.length, 1);

  // Pi: start -> steer -> queue (native follow_up) -> sessionId-only interrupt (no task_id!)
  const p1 = await hub.dispatchTask({ engine: "pi", prompt: "long pi work", cwd: dir });
  assert.equal(p1.task.sessionId, "pi_ctrl_01");
  await delay(40);

  const pSteer = await hub.notifyOrInbox({
    action: "steer",
    to_agent: "pi:pi_ctrl_01",
    message: "focus on error handling",
  });
  assert.equal(pSteer.steered, true);
  assert.equal(pSteer.steerStrategy, "pi_steer");

  const pQueue = await hub.dispatchTask({
    target: "pi:pi_ctrl_01",
    prompt: "after current turn run lint",
    delivery_mode: "queue",
    cwd: dir,
  });
  assert.equal(pQueue.delivery, "push");

  const pStop = await hub.notifyOrInbox({
    action: "interrupt",
    to_agent: "pi:pi_ctrl_01",
  });
  assert.equal(pStop.interrupted, true);
  assert.equal(hub.store.getTask(p1.task.taskId).status, "cancelled");

  const piTrace = JSON.parse(await readFile(piTracePath, "utf8"));
  assert.equal(piTrace.steers.length, 1);
  assert.equal(piTrace.followUps.length, 1);
  assert.equal(piTrace.aborts, 1);
});

test("OpenCode SSE steers mid-turn without orphaning primary run and aborts external sessions by sessionId", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  let sseRes = null;
  const postedPrompts = [];
  const abortCalls = [];
  let externalBusy = false;

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (req.method === "GET" && (urlPath === "/session" || urlPath === "/global/health")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(urlPath === "/session" ? [] : { ok: true }));
      return;
    }
    if (req.method === "GET" && urlPath === "/session/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(externalBusy ? { ses_oc_ext: { type: "busy" } } : {}));
      return;
    }
    if (req.method === "GET" && urlPath === "/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(": ok\n\n");
      sseRes = res;
      return;
    }
    let body = "";
    for await (const ch of req) body += ch;
    if (req.method === "POST" && urlPath === "/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ses_oc_live" }));
      return;
    }
    if (req.method === "POST" && urlPath.endsWith("/prompt_async")) {
      postedPrompts.push({ url: req.url, body: JSON.parse(body || "{}") });
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && urlPath.endsWith("/abort")) {
      abortCalls.push(req.url);
      externalBusy = false;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    try { sseRes?.end(); } catch {}
    return new Promise((r) => server.close(r));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const opencode = createOpenCodeAdapter({
    findBin: () => "",
    homeDir,
    serverUrls: [baseUrl],
    sse: true,
  });
  await opencode.refreshProbe();

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([["opencode", opencode]]),
  });
  t.after(() => hub.close());

  const t1 = await hub.dispatchTask({ engine: "opencode", prompt: "initial oc turn", cwd: dir });
  assert.equal(t1.task.sessionId, "ses_oc_live");
  assert.equal(t1.task.status, "working");

  // Steer while active: must NOT orphan t1!
  const steerRes = await hub.dispatchTask({
    target: "opencode:ses_oc_live",
    prompt: "keep changes minimal",
    delivery_mode: "steer",
    cwd: dir,
  });
  assert.equal(steerRes.steered, true);
  assert.equal(steerRes.steerStrategy, "opencode_prompt_async");
  assert.equal(steerRes.targetTaskId, t1.task.taskId);
  assert.equal(steerRes.task.status, "completed");
  assert.equal(postedPrompts.length, 2);

  // SSE idle still completes t1 (proving t1 was NOT orphaned!)
  sseRes.write(`data: ${JSON.stringify({ type: "message.part.delta", properties: { sessionID: "ses_oc_live", delta: "all done" } })}\n\n`);
  sseRes.write(`data: ${JSON.stringify({ type: "session.idle", properties: { sessionID: "ses_oc_live" } })}\n\n`);
  for (let i = 0; i < 30; i += 1) {
    if (hub.store.getTask(t1.task.taskId)?.status === "completed") break;
    await delay(25);
  }
  assert.equal(hub.store.getTask(t1.task.taskId).status, "completed");

  // External busy OpenCode session (not started by LocalMCP): interrupt by sessionId calls /abort!
  externalBusy = true;
  const extStop = await hub.notifyOrInbox({
    action: "interrupt",
    to_agent: "opencode:ses_oc_ext",
  });
  assert.equal(extStop.interrupted, true);
  assert.equal(extStop.externalInterrupted, true);
  assert.equal(abortCalls.length, 1);
  assert.match(abortCalls[0], /ses_oc_ext\/abort/);
});

test("Antigravity supports live mid-turn steer, interrupt+settle, and Connect-RPC approval reply; DSH falls back cleanly from steer to queue", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const agSid = "aaaaaaaa-1111-4222-8333-444444444444";
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  await mkdir(path.join(brainDir, agSid), { recursive: true });

  let agBusy = false;
  let agWaitingPerm = false;
  const agSent = [];
  const agRpcCalls = [];

  const agHub = { httpPort: 0, csrfToken: "tok_test_ag", pid: process.pid };
  const agServer = http.createServer(async (req, res) => {
    let raw = "";
    for await (const ch of req) raw += ch;
    const method = (req.url || "").split("/").pop();
    const body = JSON.parse(raw || "{}");
    agRpcCalls.push({ method, body });
    if (method === "GetCascadeTrajectory") {
      if (agWaitingPerm) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
            trajectory: {
              trajectoryId: "traj-ag-1",
              steps: [
                {
                  type: "CORTEX_STEP_TYPE_RUN_COMMAND",
                  status: "CORTEX_STEP_STATUS_WAITING",
                  requestedInteraction: {
                    runCommand: { proposedCommandLine: "npm run migrate" },
                  },
                  runCommand: { commandLine: "npm run migrate", proposedCommandLine: "npm run migrate" },
                },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: agBusy ? "CASCADE_RUN_STATUS_RUNNING" : "CASCADE_RUN_STATUS_IDLE",
          trajectory: {
            trajectoryId: "traj-ag-1",
            steps: [],
          },
        })
      );
      return;
    }
    if (method === "CancelCascadeInvocation") {
      setTimeout(() => { agBusy = false; }, 40);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (method === "HandleCascadeUserInteraction") {
      agWaitingPerm = false;
      agBusy = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => agServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => agServer.close(r)));
  agHub.httpPort = agServer.address().port;

  const antigravity = createAntigravityAdapter({
    findLsExe: () => "language_server.exe",
    findAgyCli: () => "",
    findActiveHub: () => agHub,
    brainDir,
    execAgentApi: async (_exe, args) => {
      if (args[1] === "send-message") {
        agSent.push(args[args.length - 1]);
        agBusy = true;
        return { stdout: JSON.stringify({ conversationId: agSid }), stderr: "" };
      }
      return { stdout: JSON.stringify({ running: agBusy }), stderr: "" };
    },
  });

  // Mock DSH RPC server where mode="steer" is rejected first so fallback to mode="queue" is verified, then enabled!
  const dshModes = [];
  const dshCancels = [];
  let acceptDshSteer = false;
  const dshServer = http.createServer(async (req, res) => {
    let raw = "";
    for await (const ch of req) raw += ch;
    const env = JSON.parse(raw || "{}");
    const method = env.method;
    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "server-response", rpcId: env.rpcId, result: { ok: true, value } }));
    };
    const fail = (message) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "server-response", rpcId: env.rpcId, result: { ok: false, error: { code: "invalid_mode", message } } }));
    };
    if (method === "session/list") return reply({ items: [{ sessionId: "session-dddddddd-1111-2222-3333-444444444444" }] });
    if (method === "session/state") return reply({ active: true, running: true, queue: [], pendingInput: [] });
    if (method === "session/prompt") {
      const m = env.payload?.args?.request?.mode;
      dshModes.push(m);
      if (m === "steer" && !acceptDshSteer) return fail("mode steer unsupported");
      return reply({ accepted: true });
    }
    if (method === "session/cancel") {
      dshCancels.push(env.payload?.args?.request?.sessionId);
      return reply({ cancelled: true });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => dshServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => dshServer.close(r)));

  const dsh = createDshAdapter({
    findBin: () => "",
    homeDir,
    dshHome: path.join(homeDir, ".dsh"),
    serverUrls: [`http://127.0.0.1:${dshServer.address().port}`],
  });
  await dsh.refreshProbe();

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([
      ["antigravity", antigravity],
      ["dsh", dsh],
    ]),
  });
  t.after(() => hub.close());

  // 1. Antigravity Turn 1 busy -> live steer injects WITHOUT queueing or cancelling Turn 1!
  const agT1 = await hub.dispatchTask({ target: `antigravity:${agSid}`, prompt: "start ag task" });
  assert.equal(agT1.delivery, "push");
  assert.equal(agBusy, true);

  const agSteer = await hub.notifyOrInbox({
    action: "steer",
    to_agent: `ag:${agSid.slice(0, 8)}`,
    message: "also update changelog",
  });
  assert.equal(agSteer.delivery, "push");
  assert.equal(agSteer.steered, true);
  assert.equal(agSteer.steerStrategy, "agentapi_inject");
  assert.equal(hub.store.getTask(agT1.task.taskId).status, "working");
  assert.equal(agSent.length, 2);

  // 2. Antigravity waiting for permission -> agent_notify("allow") resolves via HandleCascadeUserInteraction!
  agWaitingPerm = true;
  const agApproved = await hub.notifyOrInbox({
    action: "send",
    to_agent: `ag:${agSid.slice(0, 8)}`,
    message: "allow",
  });
  assert.equal(agApproved.delivery, "push");
  assert.equal(agApproved.transport, "connect_rpc");
  assert.equal(agApproved.resumed, true);
  assert.ok(agRpcCalls.some((c) => c.method === "HandleCascadeUserInteraction"));

  // 3. Antigravity interrupt + redirect waits for CancelCascadeInvocation settle, then sends!
  agBusy = true;
  const agInt = await hub.notifyOrInbox({
    action: "interrupt",
    to_agent: `ag:${agSid.slice(0, 8)}`,
    message: "switch to plan B",
  });
  assert.equal(agInt.interrupted, true);
  assert.equal(agInt.delivery, "push");
  assert.ok(agRpcCalls.some((c) => c.method === "CancelCascadeInvocation"));
  assert.match(agSent[agSent.length - 1], /switch to plan B/);

  // 4. DSH steer fallback -> native steer -> sessionId cancel without transport hint
  const dshSid = "session-dddddddd-1111-2222-3333-444444444444";
  const dshFallback = await hub.notifyOrInbox({
    action: "steer",
    to_agent: `dsh:${dshSid}`,
    message: "fallback steer",
  });
  assert.equal(dshFallback.delivery, "push");
  assert.equal(dshFallback.steerStrategy, "dsh_queue_fallback");
  assert.deepEqual(dshModes, ["steer", "queue"]);

  acceptDshSteer = true;
  const dshNative = await hub.notifyOrInbox({
    action: "steer",
    to_agent: `dsh:${dshSid}`,
    message: "native steer",
  });
  assert.equal(dshNative.delivery, "push");
  assert.equal(dshNative.steered, true);
  assert.equal(dshNative.steerStrategy, "dsh_steer");

  const dshInt = await hub.notifyOrInbox({
    action: "interrupt",
    to_agent: `dsh:${dshSid}`,
  });
  assert.equal(dshInt.interrupted, true);
  assert.deepEqual(dshCancels, [dshSid]);
});

test("Non-steerable CLI degrades steer to front-of-queue priority, blocks notify collisions, and ACP interrupt settles cleanly", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const cliPrompts = [];
  const sleepers = [];

  const claudeCli = createClaudeAdapter({
    findBin: () => process.execPath,
    homeDir,
    env: { ANTHROPIC_API_KEY: "sk-ant-test-oneshot" },
    authStatusFn: () => ({ loggedIn: true }),
    spawnCli: ({ args, taskId, store }) => {
      const msgIdx = args.indexOf("-p");
      cliPrompts.push(msgIdx >= 0 ? args[msgIdx + 1] : args.join(" "));
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore", windowsHide: true });
      sleepers.push(child);
      if (taskId && store) {
        store.updateTask(taskId, { pid: child.pid, status: "working" });
      }
      return child;
    },
  });
  t.after(() => {
    for (const c of sleepers) {
      try { c.kill(); } catch {}
    }
  });

  // Mock ACP client with cancellable turn
  const acpPrompts = [];
  let acpCancelCount = 0;
  const mockAcpFactory = () => {
    let onUpdate = null;
    let pendingReject = null;
    return {
      pid: process.pid,
      closed: false,
      protocolVersion: 1,
      capabilities: {},
      agentCapabilities: { loadSession: true },
      on() {},
      once() {},
      off() {},
      async start() {},
      async initialize() {
        return { protocolVersion: 1, agentInfo: { name: "mock-kimi" }, agentCapabilities: { loadSession: true } };
      },
      getStderrTail() { return ""; },
      getSessionState() { return null; },
      onSessionUpdate: null,
      onPermissionRequest: null,
      async newSession() { return { sessionId: "acp_sid_01" }; },
      async loadSession({ sessionId }) { return { sessionId }; },
      async prompt({ prompt }) {
        const text = Array.isArray(prompt) ? prompt.map((p) => p.text).join("") : String(prompt);
        acpPrompts.push(text);
        if (text.includes("ACP_HOLD")) {
          return await new Promise((_resolve, reject) => {
            pendingReject = reject;
          });
        }
        return { stopReason: "end_turn", text: "done:" + text };
      },
      cancel() {
        acpCancelCount += 1;
        if (pendingReject) {
          const rej = pendingReject;
          pendingReject = null;
          const err = new Error("Cancelled");
          err.code = -32800;
          setTimeout(() => rej(err), 30);
        }
      },
      async close() {},
    };
  };

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([["claude", claudeCli]]),
    acpClientFactory: mockAcpFactory,
  });
  t.after(() => hub.close());
  hub.providers.set(
    "kimi",
    createAcpProvider({
      def: { engine: "kimi", label: "Kimi" },
      homeDir,
      acpManager: hub.acpManager,
    })
  );

  // 1. Busy one-shot claude_cli: normal queue goes to pos 1, steer goes to FRONT (pos 1, priority=high)!
  const c1 = await hub.dispatchTask({ target: "claude:sid_oneshot_1", prompt: "base turn", cwd: dir });
  assert.equal(c1.delivery, "push");
  assert.equal(cliPrompts.length, 1);

  const cNormalQ = await hub.dispatchTask({ target: "claude:sid_oneshot_1", prompt: "normal queued", cwd: dir });
  assert.equal(cNormalQ.delivery, "queue");
  assert.equal(cNormalQ.queuePosition, 1);

  const cSteerFallback = await hub.dispatchTask({
    target: "claude:sid_oneshot_1",
    prompt: "urgent steer ahead",
    delivery_mode: "steer",
    cwd: dir,
  });
  assert.equal(cSteerFallback.delivery, "queue");
  assert.equal(cSteerFallback.priority, "high");
  assert.equal(cSteerFallback.queuePosition, 1);
  assert.equal(cSteerFallback.steerSupported, false);
  assert.equal(cSteerFallback.steerFallback, "priority_queue");
  assert.match(cSteerFallback.hint, /delivery_mode='interrupt'/);

  // agent_notify(action="send") while one-shot CLI pid is alive must queue safely instead of colliding!
  const cNotifySafe = await hub.notifyOrInbox({
    action: "send",
    to_agent: "claude:sid_oneshot_1",
    message: "do not collide",
  });
  assert.equal(cNotifySafe.delivery, "queue");
  assert.equal(cliPrompts.length, 1);

  // Complete c1 -> urgent steer drains FIRST ahead of normal queued task!
  await hub.getOrUpdateResult({ task_id: c1.task.taskId, action: "complete", result_text: "done" });
  for (let i = 0; i < 30; i += 1) {
    if (cliPrompts.length >= 2) break;
    await delay(30);
  }
  assert.equal(cliPrompts.length, 2);
  assert.match(cliPrompts[1], /urgent steer ahead/);

  // 2. ACP busy session: interrupt settles cleanly via session/cancel before starting redirect turn!
  const a1 = await hub.dispatchTask({ engine: "kimi", profile: "acp", prompt: "ACP_HOLD first", cwd: dir });
  assert.equal(a1.task.sessionId, "acp_sid_01");
  await delay(30);

  const aRedirect = await hub.notifyOrInbox({
    action: "interrupt",
    to_agent: "kimi:acp_sid_01",
    message: "ACP_REDIRECT_NOW",
  });
  assert.equal(aRedirect.interrupted, true);
  assert.equal(aRedirect.delivery, "push");
  assert.equal(acpCancelCount, 1);
  assert.equal(hub.store.getTask(a1.task.taskId).status, "cancelled");
  assert.ok(acpPrompts.includes("ACP_REDIRECT_NOW"));
});

test("CUA desktop steer/interrupt clicks Stop button, live inbox flushes urgent steer with 0ms batch delay, and mesh.mjs parses steer/interrupt", async (t) => {
  const dir = await temporary(t);
  const cuaCalls = [];
  let generating = true;

  const mockCua = {
    async callTool(name, args) {
      cuaCalls.push({ name, args });
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              {
                window_id: 501,
                pid: 9001,
                app_name: "Cursor",
                title: "Cursor - app",
                bounds: { x: 0, y: 0, width: 1200, height: 800 },
                is_on_screen: true,
                minimized: false,
                z_index: 10,
              },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        const elements = [
          { element_token: "tok:input", role: "TextArea", name: "Ask anything", frame: { x: 700, y: 690, width: 400, height: 60 } },
          ...(generating
            ? [
                { element_token: "tok:stop", role: "Button", name: "Stop", frame: { x: 1120, y: 710, width: 40, height: 32 } },
                { element_token: "tok:steer", role: "Button", name: "Steer", frame: { x: 1070, y: 710, width: 40, height: 32 } },
              ]
            : [{ element_token: "tok:send", role: "Button", name: "Send", frame: { x: 1120, y: 710, width: 40, height: 32 } }]),
        ];
        return { structuredContent: { ui_tree_revision: 3, elements } };
      }
      if (name === "click" && args.element_token === "tok:stop") {
        generating = false;
      }
      return { structuredContent: { ok: true } };
    },
  };

  const cursor = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(dir, ".cursor"),
    findCli: () => "",
    findBundled: () => "",
    cuaClient: mockCua,
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["cursor", cursor]]),
  });
  t.after(() => hub.close());

  // 1. CUA steer injects while Stop button is visible and clicks Steer button (without clicking Stop!)
  const cuaSteer = await hub.notifyOrInbox({
    action: "steer",
    to_agent: "cursor",
    message: "keep tests green",
  });
  assert.equal(cuaSteer.delivery, "push");
  assert.equal(cuaSteer.steered, true);
  assert.equal(cuaSteer.steerStrategy, "cua_live_inject");
  assert.equal(generating, true);
  assert.ok(cuaCalls.some((c) => c.name === "click" && c.args.element_token === "tok:steer"));
  assert.ok(!cuaCalls.some((c) => c.name === "click" && c.args.element_token === "tok:stop"));

  // 2. CUA interrupt clicks Stop button, waits for it to clear, then sends new prompt!
  const cuaInt = await hub.notifyOrInbox({
    action: "interrupt",
    to_agent: "cursor",
    message: "stop and fix build",
  });
  assert.equal(cuaInt.interrupted, true);
  assert.equal(cuaInt.delivery, "push");
  assert.equal(generating, false);
  assert.ok(cuaCalls.some((c) => c.name === "click" && c.args.element_token === "tok:stop"));
  assert.ok(cuaCalls.some((c) => c.name === "click" && c.args.element_token === "tok:send"));

  // 3. Live inbox watcher flushes mode="steer" immediately (skipping 5000ms batchMs!)
  const inboxRoot = path.join(dir, "mesh-inbox");
  const watchScript = path.join(REPO_ROOT, "src", "agents", "mesh-inbox-watch.mjs");
  const watcher = spawn(
    process.execPath,
    [watchScript, "--engine", "claude", "--session", "live_steer_sid", "--root", inboxRoot, "--poll-ms", "60", "--batch-ms", "5000"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  let watchOut = "";
  watcher.stdout.on("data", (d) => { watchOut += d.toString("utf8"); });
  const watchExit = new Promise((resolve) => watcher.once("exit", resolve));
  t.after(() => { try { watcher.kill(); } catch {} });

  const armedPath = path.join(inboxRoot, "live_steer_sid", "armed.json");
  for (let i = 0; i < 40; i += 1) {
    try {
      if (JSON.parse(await readFile(armedPath, "utf8")).pid === watcher.pid) break;
    } catch {}
    await delay(40);
  }

  const t0 = Date.now();
  const delivered = await deliverEngineInboxMessage("claude", {
    sessionId: "live_steer_sid",
    from: "coordinator",
    title: "Urgent Steer",
    body: "stop refactoring, keep minimal",
    mode: "steer",
    inboxRoot,
    waitMs: 2500,
  });
  const elapsedMs = Date.now() - t0;
  await watchExit;
  assert.equal(delivered.ok, true);
  assert.equal(delivered.status, "delivered");
  assert.ok(elapsedMs < 2000, `Urgent steer must bypass 5000ms batchMs (took ${elapsedMs}ms)`);
  assert.match(watchOut, /"mode":"steer"/);
  assert.match(watchOut, /"priority":"high"/);

  // 4. mesh.mjs CLI parser supports steer, interrupt, send --steer/--interrupt/--queue, dispatch --steer
  const skillDir = path.join(dir, "skill");
  await mkdir(skillDir, { recursive: true });
  const files = buildMeshSkillFiles("zh", { skillDir });
  const meshPath = path.join(skillDir, "mesh.mjs");
  await writeFile(meshPath, files["mesh.mjs"], "utf8");
  const recorded = [];
  const mockMcp = http.createServer(async (req, res) => {
    let raw = "";
    for await (const ch of req) raw += ch;
    const msg = JSON.parse(raw || "{}");
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "tools/call") {
      recorded.push(msg.params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockMcp.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => mockMcp.close(r)));
  const mcpUrl = `http://127.0.0.1:${mockMcp.address().port}/mcp`;

  const runMesh = (argv) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [meshPath, ...argv], {
        env: { ...process.env, LOCALMCP_URL: mcpUrl },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let err = "";
      child.stderr.on("data", (d) => { err += d.toString("utf8"); });
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(err || `exit ${code}`))));
    });

  await runMesh(["steer", "codex:abc", "keep API stable"]);
  await runMesh(["interrupt", "ag:12345678"]);
  await runMesh(["interrupt", "ag:12345678", "new direction"]);
  await runMesh(["dispatch", "codex:abc", "check tests", "--steer"]);

  assert.equal(recorded[0].name, "agent_notify");
  assert.equal(recorded[0].arguments.action, "steer");
  assert.equal(recorded[0].arguments.delivery_mode, "steer");
  assert.equal(recorded[1].name, "agent_notify");
  assert.equal(recorded[1].arguments.action, "interrupt");
  assert.equal(recorded[1].arguments.message, undefined);
  assert.equal(recorded[2].arguments.action, "interrupt");
  assert.equal(recorded[2].arguments.message, "new direction");
  assert.equal(recorded[3].name, "agent_dispatch");
  assert.equal(recorded[3].arguments.delivery_mode, "steer");
});

test("ZCode app-server exposes live turn status, supports mid-turn session/send steering, and calls session/abort on cancel", async (t) => {
  const dir = await temporary(t);
  const tracePath = path.join(dir, "zcode-trace.json");
  const mockBin = path.join(dir, "mock-zcode-server.mjs");
  await writeFile(
    mockBin,
    [
      "import { writeFileSync } from 'node:fs';",
      `const tracePath = ${JSON.stringify(tracePath)};`,
      "const log = { sends: [], aborts: 0 };",
      "const save = () => writeFileSync(tracePath, JSON.stringify(log), 'utf8');",
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk; const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
      "  for (const line of lines) {",
      "    if (!line.trim()) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'session/create') {",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { session: { sessionId: msg.params.sessionId || 'zc_live_01' } } }) + '\\n');",
      "    } else if (msg.method === 'session/subscribe') {",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
      "    } else if (msg.method === 'session/send') {",
      "      log.sends.push(msg.params.content); save();",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
      "    } else if (msg.method === 'session/abort') {",
      "      log.aborts += 1; save();",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
      "    } else if (msg.method === 'session/close') {",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
      "      setTimeout(() => process.exit(0), 20);",
      "    }",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const child = runZCodeAppServerTurn({
    bin: mockBin,
    cwd: dir,
    workspaceKey: dir,
    workspacePath: dir,
    createSessionId: "zc_live_01",
    prompt: "initial zcode task",
    taskId: "task_zc_01",
    homeDir: dir,
    timeoutMs: 10_000,
  });
  t.after(() => { try { child.kill(); } catch {} });

  for (let i = 0; i < 40; i += 1) {
    try {
      const tr = JSON.parse(await readFile(tracePath, "utf8"));
      if (tr.sends.length >= 1) break;
    } catch {}
    await delay(30);
  }
  assert.equal(getZCodeTurnStatus("zc_live_01").busy, true);

  const steered = await steerZCodeAppServerTurn({ sessionId: "zc_live_01", message: "add unit tests too" });
  assert.equal(steered.delivered, true);
  assert.equal(steered.steered, true);
  assert.equal(steered.steerStrategy, "zcode_app_server");

  const cancelled = await cancelZCodeAppServerTurn({ sessionId: "zc_live_01" }, "User cancelled");
  assert.equal(cancelled.ok, true);
  assert.equal(getZCodeTurnStatus("zc_live_01").busy, false);

  const trace = JSON.parse(await readFile(tracePath, "utf8"));
  assert.deepEqual(trace.sends, ["initial zcode task", "add unit tests too"]);
  assert.equal(trace.aborts, 1);
});
