import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ACP_ERROR_CODES,
  ACP_PROTOCOL_VERSION,
  AcpClientError,
  createAcpClient,
  evaluateAcpPermissionPolicy,
} from "../src/agents/acp-client.js";
import {
  ACP_AGENT_CATALOG,
  detectAcpAgent,
  detectAllAcpAgents,
  enrichProbeWithAcp,
  getAcpAgentAliasMap,
  getAcpInstallHint,
} from "../src/agents/acp-registry.js";
import { createAgentHub } from "../src/agents/hub.js";
import { createAntigravityAdapter } from "../src/agents/providers.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createAuthService } from "../src/core/auth.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { createUiRouter } from "../src/ui/api.js";
import { createSessionController } from "../src/ui/sessions.js";
import { TURNS_PARSER_VERSION } from "../src/ui/sessions/io-cache.js";

const root = fileURLToPath(new URL("../", import.meta.url));

async function makeTempWorkspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-mcp-acp-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function buildMockAcpAgentScript() {
  return `
import { readFileSync } from "node:fs";
import readline from "node:readline";

const mode = process.env.MOCK_ACP_MODE || "full";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReqId = 100;
const pendingClientRequests = new Map();
const sessions = new Map();
let activeCancelSid = "";

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function requestClient(method, params) {
  const id = nextReqId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function notifyUpdate(sessionId, update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

async function handlePrompt(rpcId, params) {
  const sessionId = params.sessionId;
  const session = sessions.get(sessionId) || { turn: 0, cwd: process.cwd() };
  session.turn += 1;
  sessions.set(sessionId, session);

  if (mode === "crash_mid_turn") {
    process.stderr.write("simulated unexpected crash\\n");
    process.exit(2);
    return;
  }

  if (mode === "hang") {
    return;
  }

  if (mode === "cancel_wait") {
    notifyUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Waiting for cancellation..." },
    });
    notifyUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_wait_1",
      title: "Long running inspection",
      kind: "read",
      status: "in_progress",
    });
    const waitTimer = setInterval(() => {
      if (activeCancelSid === sessionId) {
        clearInterval(waitTimer);
        activeCancelSid = "";
        send({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "cancelled" } });
      }
    }, 30);
    return;
  }

  const promptText = (params.prompt || []).map((b) => b.text || "").join("");
  if (session.turn === 1 && mode === "full") {
    // 1. Stream reasoning chunk
    notifyUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Inspecting workspace file via fs/read_text_file first." },
    });

    // 2. Ask client for read permission (should auto-allow within allowedRoots)
    const readPerm = await requestClient("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tc_read_1",
        title: "Read sample.txt",
        kind: "read",
        locations: [{ path: session.cwd + "/sample.txt", line: 1 }],
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      ],
    });

    const readRes = await requestClient("fs/read_text_file", {
      sessionId,
      path: "sample.txt",
    });

    notifyUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_read_1",
      title: "Read sample.txt",
      kind: "read",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: readRes.content || "" } }],
      locations: [{ path: session.cwd + "/sample.txt", line: 1 }],
    });

    // 3. Emit plan
    notifyUpdate(sessionId, {
      sessionUpdate: "plan",
      entries: [
        { content: "Read sample input", priority: "high", status: "completed" },
        { content: "Apply edit diff", priority: "medium", status: "in_progress" },
      ],
    });

    // 4. Ask permission for edit -> client suspends for human / UI approval
    notifyUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_edit_1",
      title: "Update sample.txt",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: session.cwd + "/sample.txt", line: 1 }],
    });

    const editPerm = await requestClient("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tc_edit_1",
        title: "Edit sample.txt",
        kind: "edit",
        locations: [{ path: session.cwd + "/sample.txt", line: 1 }],
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });

    const approved = editPerm?.outcome?.outcome === "selected" && String(editPerm.outcome.optionId || "").startsWith("allow");
    if (approved) {
      await requestClient("fs/write_text_file", {
        sessionId,
        path: "sample.txt",
        content: "updated line\\n",
      });
      notifyUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_edit_1",
        status: "completed",
        content: [
          {
            type: "diff",
            path: session.cwd + "/sample.txt",
            oldText: readRes.content || "",
            newText: "updated line\\n",
          },
        ],
      });
    } else {
      notifyUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_edit_1",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "User denied write" } }],
      });
    }

    // 5. Exercise client terminal capability if client advertised terminal=true
    let termOut = "";
    try {
      const execPerm = await requestClient("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: "tc_exec_1",
          title: "Run terminal probe",
          kind: "execute",
          rawInput: { command: "custom-unsafe-runner --probe" },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      const execApproved =
        execPerm?.outcome?.outcome === "selected" && String(execPerm.outcome.optionId || "").startsWith("allow");
      if (!execApproved) {
        termOut = "exec-denied";
      } else {
        const created = await requestClient("terminal/create", {
          sessionId,
          command: process.execPath,
          args: ["-e", "process.stdout.write('term-ok')"],
          cwd: session.cwd,
        });
        await requestClient("terminal/wait_for_exit", { sessionId, terminalId: created.terminalId });
        const out = await requestClient("terminal/output", { sessionId, terminalId: created.terminalId });
        termOut = out.output || "";
        await requestClient("terminal/release", { sessionId, terminalId: created.terminalId });
      }
    } catch (err) {
      termOut = "term-denied:" + err.message;
    }

    notifyUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "Turn1 complete: perm=" + (readPerm?.outcome?.optionId || "none") + ", approved=" + approved + ", term=" + termOut + ", echo=" + promptText,
      },
    });
  } else {
    if (promptText.includes("__ACP_HOLD_250__")) {
      await new Promise((r) => setTimeout(r, 250));
    }
    notifyUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "FollowUp turn #" + session.turn + ": " + promptText },
    });
  }

  send({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn" } });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id !== undefined && !msg.method) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || "client error"));
      else pending.resolve(msg.result || {});
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Mock ACP Agent", version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { list: true, resume: true, close: true },
        },
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = "acp-sess-" + (sessions.size + 1);
    sessions.set(sessionId, { turn: 0, cwd: msg.params?.cwd || process.cwd() });
    notifyUpdate(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "plan", description: "Plan mode" }],
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId, modes: { currentModeId: "default", availableModes: [] } },
    });
    return;
  }

  if (msg.method === "session/load") {
    const sid = msg.params?.sessionId || "loaded-1";
    sessions.set(sid, { turn: 1, cwd: msg.params?.cwd || process.cwd() });
    notifyUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Replayed history line." },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    void handlePrompt(msg.id, msg.params || {});
    return;
  }

  if (msg.method === "session/cancel") {
    activeCancelSid = msg.params?.sessionId || "";
    return;
  }

  if (msg.method === "session/close") {
    sessions.delete(msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
  }
});
`;
}

test("AcpClient implements standard ACP v1 lifecycle, permission policy, fs/terminal isolation, cancel, timeout, and crash cleanup", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "work");
  const secretOutside = path.join(dir, "secret.txt");
  const mockAgentPath = path.join(dir, "mock-acp-agent.mjs");
  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, "sample.txt"), "initial line\n", "utf8");
  await writeFile(secretOutside, "top-secret", "utf8");
  await writeFile(mockAgentPath, buildMockAcpAgentScript(), "utf8");

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  // 1. Full turn with updates + suspended permission resolved externally + fs/terminal + close
  const seenUpdates = [];
  let permCallbacks = 0;
  const client = createAcpClient({
    command: mockAgentPath,
    cwd: workDir,
    config: cfg,
    policyMode: "prompt_all",
    onUpdate: (ev) => seenUpdates.push(ev.update.sessionUpdate),
    onPermissionRequest: async () => {
      permCallbacks += 1;
      return { optionId: "allow_once" };
    },
  });
  t.after(async () => {
    await client.close();
  });

  const init = await client.initialize();
  assert.equal(init.protocolVersion, ACP_PROTOCOL_VERSION);
  assert.equal(init.agentCapabilities.loadSession, true);

  const created = await client.newSession({ cwd: workDir });
  assert.equal(created.sessionId, "acp-sess-1");

  const turn1 = await client.prompt({ sessionId: created.sessionId, prompt: "hello acp" });
  assert.equal(turn1.stopReason, "end_turn");
  assert.ok(permCallbacks >= 2, "prompt_all should route permission checks to onPermissionRequest");
  assert.match(turn1.text, /Turn1 complete: perm=allow_once, approved=true, term=term-ok, echo=hello acp/);
  assert.match(turn1.thoughts, /Inspecting workspace file/);
  assert.ok(Array.isArray(turn1.plan) && turn1.plan.length === 2);
  assert.equal(turn1.toolCalls.length, 2);
  assert.ok(seenUpdates.includes("available_commands_update"));
  assert.ok(seenUpdates.includes("agent_thought_chunk"));
  assert.ok(seenUpdates.includes("tool_call"));
  assert.ok(seenUpdates.includes("tool_call_update"));
  assert.ok(seenUpdates.includes("plan"));
  assert.ok(seenUpdates.includes("agent_message_chunk"));
  assert.equal(await readFile(path.join(workDir, "sample.txt"), "utf8"), "updated line\n");

  // 2. session/load history replay
  const loaded = await client.loadSession({ sessionId: "acp-sess-1", cwd: workDir });
  assert.equal(loaded.sessionState.agentMessageParts.join(""), "Replayed history line.");

  // 3. Path traversal rejection on fs/read_text_file
  await assert.rejects(
    () =>
      client._handleReadTextFile({
        sessionId: created.sessionId,
        path: secretOutside,
      }),
    (err) => err instanceof AcpClientError && err.code === ACP_ERROR_CODES.INVALID_PARAMS
  );

  // 4. Policy evaluation checks: deny edits when allowWrites=false, deny execute when allowShell=false
  const readOnlyCfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });
  const editDenied = evaluateAcpPermissionPolicy({
    toolCall: { kind: "edit", locations: [{ path: path.join(workDir, "sample.txt") }] },
    options: [{ optionId: "reject_once", kind: "reject_once" }],
    sessionCwd: workDir,
    config: readOnlyCfg,
  });
  assert.equal(editDenied.decision, "deny");
  assert.equal(editDenied.reason, "allow_writes_disabled");

  const execDenied = evaluateAcpPermissionPolicy({
    toolCall: { kind: "execute", rawInput: { command: "echo hi" } },
    options: [{ optionId: "reject_once", kind: "reject_once" }],
    sessionCwd: workDir,
    config: readOnlyCfg,
  });
  assert.equal(execDenied.decision, "deny");
  assert.equal(execDenied.reason, "allow_shell_disabled");

  const safeShellCfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "0",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });
  const quotedSafeExec = evaluateAcpPermissionPolicy({
    toolCall: { kind: "execute", rawInput: { command: '"/opt/Author Software/bin/node" --version' } },
    options: [{ optionId: "allow_once", kind: "allow_once" }],
    sessionCwd: workDir,
    config: safeShellCfg,
  });
  assert.equal(quotedSafeExec.decision, "allow");
  const quotedWinExec = evaluateAcpPermissionPolicy({
    toolCall: { kind: "execute", rawInput: { command: '"C:\\Program Files\\nodejs\\node.exe" --version' } },
    options: [{ optionId: "allow_once", kind: "allow_once" }],
    sessionCwd: workDir,
    config: safeShellCfg,
  });
  assert.equal(quotedWinExec.decision, "allow");
  const unsafeExecAsk = evaluateAcpPermissionPolicy({
    toolCall: { kind: "execute", rawInput: { command: "custom-unsafe-runner --probe" } },
    options: [{ optionId: "allow_once", kind: "allow_once" }],
    sessionCwd: workDir,
    config: safeShellCfg,
  });
  assert.equal(unsafeExecAsk.decision, "ask");
  assert.equal(unsafeExecAsk.reason, "shell_execution_requires_confirmation");
  await client.close();

  // 5. Cancellation via session/cancel
  const cancelClient = createAcpClient({
    command: mockAgentPath,
    cwd: workDir,
    env: { ...process.env, MOCK_ACP_MODE: "cancel_wait" },
  });
  t.after(async () => {
    await cancelClient.close();
  });
  await cancelClient.initialize();
  const sCancel = await cancelClient.newSession({ cwd: workDir });
  const cancelTurnPromise = cancelClient.prompt({ sessionId: sCancel.sessionId, prompt: "wait then cancel" });
  setTimeout(() => cancelClient.cancel(sCancel.sessionId), 80);
  const cancelRes = await cancelTurnPromise;
  assert.equal(cancelRes.stopReason, "cancelled");
  await cancelClient.close();

  // 6. Unexpected subprocess exit fails in-flight prompt with stderr tail
  const crashClient = createAcpClient({
    command: mockAgentPath,
    cwd: workDir,
    env: { ...process.env, MOCK_ACP_MODE: "crash_mid_turn" },
  });
  t.after(async () => {
    await crashClient.close();
  });
  await crashClient.initialize();
  const sCrash = await crashClient.newSession({ cwd: workDir });
  await assert.rejects(
    () => crashClient.prompt({ sessionId: sCrash.sessionId, prompt: "crash" }),
    (err) => err instanceof AcpClientError && /exited.*simulated unexpected crash/i.test(err.message)
  );
  await crashClient.close();

  // 7. Request timeout cleans up without leaking process
  const hangClient = createAcpClient({
    command: mockAgentPath,
    cwd: workDir,
    env: { ...process.env, MOCK_ACP_MODE: "hang" },
    promptTimeoutMs: 120,
  });
  t.after(async () => {
    await hangClient.close();
  });
  await hangClient.initialize();
  const sHang = await hangClient.newSession({ cwd: workDir });
  await assert.rejects(
    () => hangClient.prompt({ sessionId: sHang.sessionId, prompt: "hang" }),
    (err) => err instanceof AcpClientError && err.code === ACP_ERROR_CODES.REQUEST_CANCELLED
  );
  await hangClient.close();
});

test("acp-registry detects standard ACP commands without spawning binaries and tools/list stays below 16 KB", async (t) => {
  const dir = await makeTempWorkspace(t);
  const binDir = path.join(dir, "bin");
  const home = path.join(dir, "home");
  await mkdir(binDir, { recursive: true });
  await mkdir(home, { recursive: true });

  const markerFile = path.join(dir, "canary-executed.txt");
  const ext = process.platform === "win32" ? ".cmd" : "";
  for (const name of ["kimi", "qwen", "agy"]) {
    const filePath = path.join(binDir, `${name}${ext}`);
    const body =
      process.platform === "win32"
        ? `@echo off\r\necho executed > "${markerFile}"\r\n`
        : `#!/bin/sh\necho executed > "${markerFile}"\n`;
    await writeFile(filePath, body, { mode: 0o755 });
  }

  const fakeEnv = { ...process.env, PATH: binDir, AGY_BIN: path.join(binDir, `agy${ext}`) };
  const kimiInfo = detectAcpAgent("kimi", { env: fakeEnv, home });
  assert.equal(kimiInfo.acpSupported, true);
  assert.equal(kimiInfo.protocolVersion, 1);
  assert.match(kimiInfo.acpCommand, /kimi.*acp/i);

  const qwenInfo = detectAcpAgent("qwen-code", { env: fakeEnv, home });
  assert.equal(qwenInfo.acpSupported, true);
  assert.match(qwenInfo.acpCommand, /qwen.*--acp/i);

  const enriched = enrichProbeWithAcp(
    { engine: "antigravity", available: false, transport: "none" },
    { env: fakeEnv, home }
  );
  assert.equal(enriched.acpSupported, true);
  assert.equal(enriched.protocolVersion, 1);
  assert.match(enriched.acpCommand, /agy.*acp/i);
  assert.equal(existsSync(markerFile), false, "Registry detection must never execute binaries");

  // Verify tools/list descriptor footprint remains < 16 KB
  const cfg = createRuntimeConfig({ cwd: dir, env: { LOCAL_CONTROL_ROOTS: dir } });
  const audit = createAuditLogger({ auditDir: cfg.state.auditDir });
  const registry = createToolRegistry({
    config: cfg,
    audit,
    agentHub: createAgentHub({ baseDir: cfg.state.artifactDir, homeDir: home, defaultCwd: dir }),
  });
  const payloadBytes = Buffer.byteLength(JSON.stringify(registry.descriptorsFor({ includeWrites: true })), "utf8");
  assert.ok(payloadBytes < 16_384, `Expected tools/list descriptors < 16KB, got ${payloadBytes} bytes`);
});

test("AgentHub preserves Antigravity foreground priority, routes ACP turns & permissions across MCP and /ui SSE", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "proj");
  const home = path.join(dir, "home");
  await mkdir(workDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(workDir, "sample.txt"), "before line\n", "utf8");

  const mockAgentPath = path.join(dir, "mock-acp-agent.mjs");
  await writeFile(mockAgentPath, buildMockAcpAgentScript(), "utf8");

  // 1. Verify Antigravity desktop online stays on agentapi_connectrpc instead of ACP
  const agForegroundCalls = [];
  const agOnlineProvider = createAntigravityAdapter({
    homeDir: home,
    findLsExe: () => path.join(dir, "language_server.exe"),
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 5555, csrfToken: "tok" }),
    execAgentApi: async (_file, args) => {
      agForegroundCalls.push(`exec:${args.join(" ")}`);
      return { stdout: "Created conversation 11111111-1111-1111-1111-111111111111\n", stderr: "" };
    },
    fetchImpl: async (url) => {
      agForegroundCalls.push(url);
      if (url.includes("StartCascade")) return { ok: true, json: async () => ({ cascadeId: "11111111-1111-1111-1111-111111111111" }) };
      return { ok: true, json: async () => ({}) };
    },
    cuaClient: { findWindow: async () => ({ found: true }) },
  });

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      CONNECTION_MODE: "local",
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  let clientCreateCount = 0;
  const hub = createAgentHub({
    baseDir: cfg.state.artifactDir,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    homeDir: home,
    config: cfg,
    acpClientFactory: (opts) => {
      clientCreateCount += 1;
      return createAcpClient({
        ...opts,
        command: mockAgentPath,
        args: [],
      });
    },
  });
  t.after(async () => {
    await hub.close();
  });
  hub.providers.set("antigravity", agOnlineProvider);

  const agFgRes = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "Check foreground",
    cwd: workDir,
    model: "MODEL_PLACEHOLDER",
    from_agent: "web-ui",
  });
  assert.equal(agFgRes.transport, "agentapi_connectrpc");
  assert.equal(agFgRes.foregroundVisible, true);
  assert.equal(clientCreateCount, 0);
  assert.ok(agForegroundCalls.some((u) => u.includes("SendUserCascadeMessage")));

  // 2. Wire /ui router & SSE stream + trigger ACP dispatch with suspended permission -> /ui approve -> completed
  const auth = createAuthService({ config: cfg });
  const audit = createAuditLogger({ auditDir: cfg.state.auditDir });
  const uiRouter = createUiRouter({ config: cfg, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter.close());

  const uiServer = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    void uiRouter.handle(req, res, url);
  });
  await new Promise((r) => uiServer.listen(0, "127.0.0.1", r));
  t.after(() => uiServer.close());
  const uiOrigin = `http://127.0.0.1:${uiServer.address().port}`;

  // Open SSE stream to observe real-time ACP task updates
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`${uiOrigin}/api/ui/stream`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const sseChunks = [];
  const sseReader = sseRes.body.getReader();
  const readSsePump = (async () => {
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await sseReader.read();
        if (done) break;
        sseChunks.push(decoder.decode(value, { stream: true }));
      }
    } catch {}
  })();

  // Force ACP dispatch on Antigravity explicitly with prompt_all permission policy
  const acpDispatch = await hub.dispatchTask({
    engine: "acp:antigravity",
    prompt: "Edit via ACP",
    cwd: workDir,
    profile: "prompt_all",
    from_agent: "web-ui",
  });
  assert.equal(acpDispatch.transport, "acp");
  assert.equal(acpDispatch.foregroundVisible, false);
  const taskId = acpDispatch.task.taskId;
  const sessionId = acpDispatch.task.sessionId;
  assert.equal(sessionId, "acp-sess-1");
  assert.equal(clientCreateCount, 1);

  // First read permission pauses -> approve via UI -> then edit permission pauses
  let firstPause = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "input_required") {
      firstPause = res.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(firstPause, "ACP task should pause on first session/request_permission under prompt_all");
  const req1Id = firstPause.inputRequests?.acp_permission?.requestId;
  assert.ok(req1Id);
  const approveRead = await fetch(`${uiOrigin}/api/ui/sessions/permission`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `antigravity:${sessionId}`, taskId, requestId: req1Id, optionId: "allow_once" }),
  });
  assert.equal(approveRead.status, 200);

  // Wait until edit permission pause becomes input_required
  let pausedTask = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "input_required" && res.task.inputRequests?.acp_permission?.kind === "edit") {
      pausedTask = res.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(pausedTask, "ACP task should pause on edit session/request_permission");
  assert.equal(pausedTask.inputRequests?.acp_permission?.kind, "edit");

  // Verify /api/ui/sessions exposes pendingPermission + live folded detail before approval
  const detailKey = encodeURIComponent(`antigravity:${sessionId}`);
  const listingRes = await (await fetch(`${uiOrigin}/api/ui/sessions`)).json();
  assert.ok(Array.isArray(listingRes.sessions));
  assert.ok(listingRes.engines.some((e) => e.engine === "kimi" && typeof e.acpSupported === "boolean"));

  const detailRes1 = await (await fetch(`${uiOrigin}/api/ui/sessions?detail=${detailKey}`)).json();
  const sessBefore = detailRes1.session;
  assert.ok(sessBefore);
  assert.equal(sessBefore.status, "waiting");
  assert.equal(sessBefore.pendingPermission?.kind, "edit");
  assert.ok(Array.isArray(sessBefore.pendingPermission?.options) && sessBefore.pendingPermission.options.length >= 2);

  // Approve via /api/ui/sessions/permission endpoint
  const permHttp = await fetch(`${uiOrigin}/api/ui/sessions/permission`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: `antigravity:${sessionId}`,
      taskId,
      requestId: sessBefore.pendingPermission.requestId,
      optionId: "allow_once",
    }),
  });
  assert.equal(permHttp.status, 200);
  const permJson = await permHttp.json();
  assert.equal(permJson.ok, true);

  // Approve the third permission request (terminal execute) under prompt_all so turn completes
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "completed") break;
    if (res.task.status === "input_required" && res.task.inputRequests?.acp_permission?.kind === "execute") {
      await fetch(`${uiOrigin}/api/ui/sessions/permission`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: `antigravity:${sessionId}`,
          taskId,
          requestId: res.task.inputRequests.acp_permission.requestId,
          optionId: "allow_once",
        }),
      });
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  // Wait for completion
  let completed = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "completed") {
      completed = res.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(completed, "Approved ACP task should complete");
  assert.match(completed.result?.summary || "", /approved=true/);
  assert.equal(await readFile(path.join(workDir, "sample.txt"), "utf8"), "updated line\n");

  // Verify /api/ui/sessions timeline renders thought + diff + assistant cleanly (slim payload + lazy step fetch)
  const detailRes2 = await (await fetch(`${uiOrigin}/api/ui/sessions?detail=${detailKey}`)).json();
  const sessAfter = detailRes2.session;
  assert.ok(sessAfter);
  const processGroup = sessAfter.timeline.find((item) => item.kind === "process_group");
  assert.ok(processGroup, "Timeline should fold ACP thoughts & tool calls into process_group");
  const editStep = processGroup.steps.find((st) => st.stepKind === "tool" && st.isDiff);
  assert.ok(editStep, "Timeline should include ACP edit step metadata");
  assert.equal(editStep.hasDetail, true);
  assert.equal(editStep.inputPreview, undefined, "Initial timeline should omit heavy inputPreview");
  const lazyStepRes = await (
    await fetch(`${uiOrigin}/api/ui/sessions?detail=${detailKey}&step=${encodeURIComponent(editStep.stepId)}`)
  ).json();
  assert.equal(lazyStepRes.ok, true);
  assert.match(lazyStepRes.step.inputPreview, /\+updated line/);
  const assistantMsg = sessAfter.timeline.find((item) => item.kind === "assistant");
  assert.ok(assistantMsg && /Turn1 complete/.test(assistantMsg.text));

  // Verify pooled reuse across /ui follow-up turn (zero second spawn!)
  const followUpRes = await fetch(`${uiOrigin}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `antigravity:${sessionId}`, prompt: "Second turn check" }),
  });
  assert.equal(followUpRes.status, 200);
  const followUpJson = await followUpRes.json();
  assert.equal(followUpJson.ok, true);
  assert.equal(followUpJson.transport, "acp");
  const turn2TaskId = followUpJson.task.taskId;
  let completed2 = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: turn2TaskId });
    if (res.task.status === "completed") {
      completed2 = res.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(completed2);
  assert.match(completed2.result?.summary || "", /FollowUp turn #2: Second turn check/);
  assert.equal(clientCreateCount, 1, "Follow-up turn on same ACP session should reuse pooled client");

  // Verify SSE stream pushed live session updates
  const joinedSse = sseChunks.join("");
  assert.match(joinedSse, /"type":"sessions_updated"|"type":"task_updated"/);

  sseAbort.abort();
  await readSsePump;
});

test("AgentHub supports agent_notify approval and agent_result cancel on ACP tasks", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "proj");
  const home = path.join(dir, "home");
  await mkdir(workDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(workDir, "sample.txt"), "orig\n", "utf8");

  const mockAgentPath = path.join(dir, "mock-acp-agent.mjs");
  await writeFile(mockAgentPath, buildMockAcpAgentScript(), "utf8");

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  let mockMode = "full";
  const hub = createAgentHub({
    baseDir: cfg.state.artifactDir,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    homeDir: home,
    config: cfg,
    acpClientFactory: (opts) =>
      createAcpClient({
        ...opts,
        command: mockAgentPath,
        args: [],
        env: { ...process.env, MOCK_ACP_MODE: mockMode },
      }),
  });
  t.after(async () => {
    await hub.close();
  });

  // 1. Dispatch via kimi with zero-glue ACP adapter (default safe policy: read/edit auto-allowed, non-safe execute prompts!)
  // Deny execute via agent_notify and verify terminal execution is blocked while edit succeeded cleanly
  const dispatched = await hub.dispatchTask({
    engine: "kimi",
    prompt: "Need permission then deny via agent_notify",
    cwd: workDir,
    from_agent: "coordinator",
  });
  assert.equal(dispatched.transport, "acp");
  const t1 = dispatched.task.taskId;

  let waiting = false;
  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: t1 });
    if (r.task.status === "input_required") {
      assert.equal(r.task.inputRequests?.acp_permission?.kind, "execute");
      waiting = true;
      break;
    }
    await new Promise((r2) => setTimeout(r2, 40));
  }
  assert.equal(waiting, true);

  const deniedRes = await hub.notifyOrInbox({
    to_agent: `kimi:${dispatched.task.sessionId}`,
    task_id: t1,
    message: "deny",
    from_agent: "coordinator",
  });
  assert.equal(deniedRes.ok, true);
  assert.equal(deniedRes.transport, "acp");
  assert.equal(deniedRes.resumed, true);

  let done1 = null;
  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: t1 });
    if (r.task.status === "completed") {
      done1 = r.task;
      break;
    }
    await new Promise((r2) => setTimeout(r2, 40));
  }
  assert.ok(done1);
  assert.match(done1.result?.summary || "", /term=exec-denied/);
  assert.equal(await readFile(path.join(workDir, "sample.txt"), "utf8"), "updated line\n");

  // 2. Cancel via agent_result(action="cancel") -> sends session/cancel
  mockMode = "cancel_wait";
  const cTask = await hub.dispatchTask({
    engine: "qwen-code",
    prompt: "Wait so we can cancel",
    cwd: workDir,
    new_session: true,
    from_agent: "coordinator",
  });
  const cancelled = await hub.getOrUpdateResult({
    task_id: cTask.task.taskId,
    action: "cancel",
    message: "Abort",
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.task.status, "cancelled");
});

test("AgentHub ACP queues concurrent same-session dispatches by default, supports interrupt=true, and pushes structured approval inbox notices", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "proj");
  const home = path.join(dir, "home");
  await mkdir(workDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(workDir, "sample.txt"), "hello\n", "utf8");

  const mockAgentPath = path.join(dir, "mock-acp-agent.mjs");
  await writeFile(mockAgentPath, buildMockAcpAgentScript(), "utf8");

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  let resolveWaitTurn = null;
  let cancelCount = 0;

  const clientFactory = (opts) => {
    const client = createAcpClient({
      ...opts,
      command: mockAgentPath,
      args: [],
      env: { ...process.env, MOCK_ACP_MODE: "full" },
    });
    const origPrompt = client.prompt.bind(client);
    client.prompt = async ({ sessionId, prompt }) => {
      const text = prompt?.[0]?.text || "";
      if (text.includes("SLOW_HOLD")) {
        return await new Promise((resolve, reject) => {
          resolveWaitTurn = { resolve, reject };
        });
      }
      return await origPrompt({ sessionId, prompt });
    };
    const origCancel = client.cancel.bind(client);
    client.cancel = async (sid) => {
      cancelCount += 1;
      if (resolveWaitTurn) {
        const cur = resolveWaitTurn;
        resolveWaitTurn = null;
        cur.resolve({ stopReason: "cancelled", text: "" });
      }
      return await origCancel(sid);
    };
    return client;
  };

  const hub = createAgentHub({
    baseDir: cfg.state.artifactDir,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    homeDir: home,
    config: cfg,
    acpClientFactory: clientFactory,
  });
  t.after(async () => {
    await hub.close();
  });

  // 1. Dispatch Task 1 holding session busy -> Task 2 queues by default (does NOT cancel Task 1!)
  const first = await hub.dispatchTask({
    engine: "kimi",
    prompt: "SLOW_HOLD turn 1",
    cwd: workDir,
    from_agent: "coordinator",
  });
  const sid = first.task.sessionId;
  assert.equal(first.delivery, "direct");
  assert.equal(first.task.status, "working");

  const second = await hub.dispatchTask({
    target: `kimi:${sid}`,
    prompt: "SECOND_TURN after idle",
    cwd: workDir,
    from_agent: "coordinator",
  });
  assert.equal(second.queued, true);
  assert.equal(second.delivery, "queue");
  assert.equal(second.queuePosition, 1);
  assert.equal(second.blockingTaskId, first.task.taskId);
  assert.equal(second.task.status, "queued");
  assert.equal(hub.store.getTask(first.task.taskId).status, "working");

  // Complete Task 1 -> Task 2 auto-drains onto same ACP session & triggers permission pause
  resolveWaitTurn.resolve({ stopReason: "end_turn", text: "first finished" });
  resolveWaitTurn = null;

  let secondWaiting = null;
  for (let i = 0; i < 80; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: second.task.taskId, from_agent: "coordinator" });
    if (r.task.status === "input_required") {
      secondWaiting = r;
      break;
    }
    await new Promise((res) => setTimeout(res, 40));
  }
  assert.ok(secondWaiting, "Queued ACP task should drain after Task 1 finishes and pause for approval");
  assert.equal(secondWaiting.task.uiStatus, "waiting_approval");
  assert.ok(secondWaiting.task.inputRequests?.acp_permission?.requestId);

  // agent_list reflects waiting / waiting_approval (NOT idle!)
  const listed = await hub.listAgents({ engine: "kimi", include_sessions: true });
  const listedSess = listed.discoveredSessions.find((s) => s.sessionId === sid);
  assert.equal(listedSess?.status, "waiting");
  assert.equal(listedSess?.uiStatus, "waiting_approval");
  assert.equal(listedSess?.waitingApproval, true);

  // Coordinator inbox automatically received structured approval notification (no duplicate spam)
  const inbox = await hub.notifyOrInbox({ action: "inbox", from_agent: "coordinator", include_read: true });
  const approvalMsgs = inbox.messages.filter((m) => m.taskId === second.task.taskId && m.delivery === "approval_wait");
  assert.equal(approvalMsgs.length, 1);
  assert.match(approvalMsgs[0].content, new RegExp(second.task.taskId));
  assert.match(approvalMsgs[0].content, new RegExp(secondWaiting.task.inputRequests.acp_permission.requestId));
  assert.match(approvalMsgs[0].content, /agent_notify/);
  assert.equal(approvalMsgs[0].meta?.uiStatus, "waiting_approval");

  // Answering via agent_notify without to_agent resolves from task_id and resumes -> completes
  const resumed = await hub.notifyOrInbox({
    task_id: second.task.taskId,
    message: "deny",
    from_agent: "coordinator",
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resumed, true);
  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: second.task.taskId });
    if (r.task.status === "completed") break;
    await new Promise((res) => setTimeout(res, 40));
  }
  assert.equal(hub.store.getTask(second.task.taskId).status, "completed");

  // 2. Explicit interrupt=true preempts an active ACP turn immediately
  const hold2 = await hub.dispatchTask({
    target: `kimi:${sid}`,
    prompt: "SLOW_HOLD urgent target",
    cwd: workDir,
    from_agent: "coordinator",
  });
  assert.equal(hold2.task.status, "working");

  const preempt = await hub.dispatchTask({
    target: `kimi:${sid}`,
    prompt: "URGENT_PREEMPT",
    cwd: workDir,
    interrupt: true,
    from_agent: "coordinator",
  });
  assert.equal(preempt.delivery, "push");
  assert.equal(preempt.interrupted, true);
  assert.deepEqual(preempt.interruptedTaskIds, [hold2.task.taskId]);
  assert.equal(hub.store.getTask(hold2.task.taskId).status, "cancelled");
  assert.ok(cancelCount >= 1);

  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: preempt.task.taskId });
    if (r.task.status === "input_required") {
      await hub.notifyOrInbox({ task_id: preempt.task.taskId, message: "deny", from_agent: "coordinator" });
    } else if (r.task.status === "completed") {
      break;
    }
    await new Promise((res) => setTimeout(res, 40));
  }
  assert.equal(hub.store.getTask(preempt.task.taskId).status, "completed");
});

test("AgentHub /ui sessions/send preserves transport='acp' across cold uiDb waiting transitions and queues busy ACP turns via Hub", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "proj");
  const home = path.join(dir, "home");
  await mkdir(workDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(workDir, "sample.txt"), "before line\n", "utf8");

  const mockAgentPath = path.join(dir, "mock-acp-agent.mjs");
  await writeFile(mockAgentPath, buildMockAcpAgentScript(), "utf8");

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      CONNECTION_MODE: "local",
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  const hub = createAgentHub({
    baseDir: cfg.state.artifactDir,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    homeDir: home,
    config: cfg,
    acpClientFactory: (opts) =>
      createAcpClient({
        ...opts,
        command: mockAgentPath,
        args: [],
      }),
  });
  t.after(async () => {
    await hub.close();
  });

  const uiRouter = createUiRouter({
    config: cfg,
    auth: createAuthService({ config: cfg }),
    audit: createAuditLogger({ auditDir: cfg.state.auditDir }),
    agentHub: hub,
    homeDir: home,
  });
  t.after(() => uiRouter.close());

  const uiServer = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    void uiRouter.handle(req, res, url);
  });
  await new Promise((r) => uiServer.listen(0, "127.0.0.1", r));
  t.after(() => uiServer.close());
  const uiOrigin = `http://127.0.0.1:${uiServer.address().port}`;

  const first = await hub.dispatchTask({
    engine: "acp:antigravity",
    prompt: "Edit via ACP",
    cwd: workDir,
    profile: "prompt_all",
    from_agent: "web-ui",
  });
  const taskId = first.task.taskId;
  const sessionId = first.task.sessionId;
  const detailKey = encodeURIComponent(`antigravity:${sessionId}`);

  // Persist "waiting" status into SQLite uiDb while permission is pending
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "input_required") {
      const detailWhileWaiting = await (await fetch(`${uiOrigin}/api/ui/sessions?detail=${detailKey}`)).json();
      assert.equal(detailWhileWaiting.session.status, "waiting");
      await fetch(`${uiOrigin}/api/ui/sessions/permission`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: `antigravity:${sessionId}`,
          taskId,
          requestId: res.task.inputRequests.acp_permission.requestId,
          optionId: "allow_once",
        }),
      });
    } else if (res.task.status === "completed") {
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(hub.store.getTask(taskId).status, "completed");

  // Cold cache detail read + immediate /api/ui/sessions/send (<15ms, before bgSyncTimer)
  const detailAfter = await (await fetch(`${uiOrigin}/api/ui/sessions?detail=${detailKey}`)).json();
  assert.equal(detailAfter.session.status, "ready");
  assert.equal(detailAfter.session.pendingPermission, null);
  const listAfter = await (await fetch(`${uiOrigin}/api/ui/sessions?force=1`)).json();
  const listedSessionAfter = listAfter.sessions?.find((s) => s.id === `antigravity:${sessionId}`);
  assert.equal(listedSessionAfter?.status, "ready");
  assert.equal(hub.store.getTask(taskId).status, "completed");

  const followUpRes = await fetch(`${uiOrigin}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `antigravity:${sessionId}`, prompt: "FollowUp quick send" }),
  });
  assert.equal(followUpRes.status, 200);
  const followUpJson = await followUpRes.json();
  assert.equal(followUpJson.ok, true);
  assert.equal(followUpJson.transport, "acp");
  assert.equal(Boolean(followUpJson.queued), false);
  assert.ok(followUpJson.task?.taskId);

  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: followUpJson.task.taskId });
    if (r.task.status === "completed") break;
    await new Promise((res) => setTimeout(res, 20));
  }

  // Sending while a 250ms ACP turn is still active routes into Hub ACP queue with transport='acp'
  const slowRes = await fetch(`${uiOrigin}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `antigravity:${sessionId}`, prompt: "Hold active __ACP_HOLD_250__" }),
  });
  assert.equal(slowRes.status, 200);
  const slowJson = await slowRes.json();
  assert.equal(slowJson.ok, true);
  assert.equal(slowJson.transport, "acp");

  const busySendRes = await fetch(`${uiOrigin}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `antigravity:${sessionId}`, prompt: "Queued via Hub ACP" }),
  });
  assert.equal(busySendRes.status, 200);
  const busySendJson = await busySendRes.json();
  assert.equal(busySendJson.ok, true);
  assert.equal(busySendJson.transport, "acp");
  assert.equal(busySendJson.queued, true);
  assert.equal(busySendJson.delivery, "queue");
  assert.ok(busySendJson.task?.taskId);

  for (let i = 0; i < 80; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: busySendJson.task.taskId });
    if (r.task.status === "completed") break;
    await new Promise((res) => setTimeout(res, 30));
  }
  assert.equal(hub.store.getTask(busySendJson.task.taskId).status, "completed");
});

test("ACP catalog covers 50+ standard agents (part of 67+ outer-shell engines) with aliases, env propagation, and trilingual install hints", async (t) => {
  assert.ok(ACP_AGENT_CATALOG.length >= 50, `Expected >=50 ACP agents, got ${ACP_AGENT_CATALOG.length}`);
  const aliasMap = getAcpAgentAliasMap();
  assert.equal(aliasMap.get("trae"), "traecli");
  assert.equal(aliasMap.get("droid"), "factory-droid");
  assert.equal(aliasMap.get("vibe"), "mistral-vibe");
  assert.equal(aliasMap.get("oh-my-pi"), "omp");
  assert.equal(aliasMap.get("pi-coding-agent"), "pi");

  const dir = await makeTempWorkspace(t);
  const binDir = path.join(dir, "bin");
  const home = path.join(dir, "home");
  await mkdir(binDir, { recursive: true });
  await mkdir(home, { recursive: true });

  const canary = path.join(dir, "canary-paseo.txt");
  const ext = process.platform === "win32" ? ".cmd" : "";
  for (const binName of ["vtcode", "traecli", "droid", "pi-acp", "omp", "vibe-acp", "devin", "junie"]) {
    const filePath = path.join(binDir, `${binName}${ext}`);
    const body =
      process.platform === "win32"
        ? `@echo off\r\necho executed > "${canary}"\r\n`
        : `#!/bin/sh\necho executed > "${canary}"\n`;
    await writeFile(filePath, body, { mode: 0o755 });
  }

  const fakeEnv = { ...process.env, PATH: binDir };
  const vt = detectAcpAgent("vtcode", { env: fakeEnv, home });
  assert.equal(vt.acpSupported, true);
  assert.equal(vt.env?.VT_ACP_ENABLED, "1");
  assert.equal(vt.env?.VT_ACP_ZED_ENABLED, "1");
  assert.match(vt.acpCommand, /vtcode.*acp/i);

  const trae = detectAcpAgent("trae", { env: fakeEnv, home });
  assert.equal(trae.engine, "traecli");
  assert.equal(trae.acpSupported, true);
  assert.match(trae.acpCommand, /traecli.*acp serve/i);

  const droid = detectAcpAgent("factory-droid", { env: fakeEnv, home });
  assert.equal(droid.acpSupported, true);
  assert.equal(droid.params?.supportsMcpServers, false);
  assert.equal(droid.env?.DROID_DISABLE_AUTO_UPDATE, "true");

  const all = detectAllAcpAgents({ env: fakeEnv, home });
  for (const expectedEngine of ["pi", "omp", "vtcode", "traecli", "factory-droid", "mistral-vibe", "devin", "junie"]) {
    assert.ok(all.some((e) => e.engine === expectedEngine && e.acpSupported), `Expected ${expectedEngine} detected`);
  }
  assert.equal(existsSync(canary), false, "Catalog expansion must never execute binaries during detection");

  assert.match(getAcpInstallHint("omp", "zh"), /@oh-my-pi\/pi-coding-agent/);
  assert.match(getAcpInstallHint("omp", "en"), /@oh-my-pi\/pi-coding-agent/);
  assert.match(getAcpInstallHint("omp", "ja"), /@oh-my-pi\/pi-coding-agent/);
});

test("createSessionController cold rescan & SQLite turn cache normalize completed ACP status to ready without orphan false-failure", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "proj");
  const home = path.join(dir, "home");
  await mkdir(workDir, { recursive: true });
  await mkdir(home, { recursive: true });

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      CONNECTION_MODE: "local",
      ALLOW_AGENTS: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  const hub = createAgentHub({
    baseDir: cfg.state.artifactDir,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    homeDir: home,
    config: cfg,
  });
  t.after(async () => {
    await hub.close();
  });

  const sid = "acp-cold-race-1";
  const sessionKey = `antigravity:${sid}`;
  const task = hub.store.createTask({
    targetAgent: "acp:antigravity",
    engine: "antigravity",
    transport: "acp",
    sessionId: sid,
    cwd: workDir,
    prompt: "Check ACP terminal state",
    status: "completed",
    result: { summary: "Done", sessionId: sid, stopReason: "end_turn" },
  });

  hub.acpManager.listKnownSessions = () => [
    {
      id: sessionKey,
      sessionId: sid,
      engine: "antigravity",
      title: "ACP done session",
      cwd: workDir,
      status: "idle",
      transport: "acp",
      acpSupported: true,
      mtimeMs: Date.now(),
    },
  ];
  hub.acpManager.hasTask = () => false;

  const ctl = createSessionController({
    config: cfg,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(cfg.state.artifactDir, "ui-cache.sqlite"),
    enableTurnIndexer: false,
  });
  t.after(() => ctl.close());

  const listed = await ctl.listSessions({ force: true });
  const item = listed.sessions.find((s) => s.id === sessionKey);
  assert.equal(item?.status, "ready");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hub.store.getTask(task.taskId).status, "completed");

  const persisted = ctl.uiDb.getSession(sessionKey);
  ctl.uiDb.upsertSessions(
    [
      {
        ...persisted,
        status: "waiting",
        pendingPermission: { requestId: "stale-perm" },
        activeTaskId: task.taskId,
        totalTurns: 1,
      },
    ],
    { pruneIds: false }
  );
  ctl.uiDb.saveSessionTurns(sessionKey, {
    sessionObj: persisted,
    turns: [{ id: "turn-1", kind: "user", text: "Check ACP terminal state", time: new Date().toISOString() }],
    sourceMtimeMs: Number(persisted?.sourceMtimeMs || persisted?.mtimeMs || 0),
    sourceSize: Number(persisted?.sourceSize || 0),
    parserVer: TURNS_PARSER_VERSION,
    status: "waiting",
  });
  const cachedDetail = await ctl.getSessionDetail(sessionKey);
  assert.equal(cachedDetail.session?.status, "ready");
  assert.equal(cachedDetail.session?.pendingPermission, null);
  assert.equal(cachedDetail.session?.timeline?.length, 1);
});
