import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
} from "../desktop/runtime-manager.cjs";
import {
  extractCpuTag,
  extractGpuTag,
  extractHardwareTag,
  extractCleanHostnameSlug,
  sanitizeTunnelSubdomainPrefix,
  detectLocalGpuNames,
} from "../desktop/tunnel-subdomain.cjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import frp from "../desktop/frp-helper.cjs";
import { migrateLegacyUserData } from "../desktop/migration.cjs";
import hotUpdater from "../desktop/hot-updater.cjs";
import { buildHotPatchBundle, createZipFromDirectory } from "./build-hot-patch.mjs";
import { createAgentHub } from "../src/agents/hub.js";
import {
  buildAgentApiEnv,
  createAntigravityAdapter,
  createClaudeAdapter,
  createCodexAdapter,
  createDefaultProviders,
  createDesktopIdeAdapter,
  createDshAdapter,
  createGeminiCliAdapter,
  createOpenCodeAdapter,
  createWorkBuddyAdapter,
  createZCodeAdapter,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
} from "../src/agents/providers.js";
import { pushViaCua } from "../src/agents/cua-push.js";
import { createSessionController } from "../src/ui/sessions.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../src/core/mesh.js";
import { buildServerInstructions, discoverLocalSkills, invalidateDiscoveryCache } from "../src/core/context-discovery.js";
import { createAuthService } from "../src/core/auth.js";
import { createAuditLogger } from "../src/core/audit.js";

const root = fileURLToPath(new URL("../", import.meta.url));
async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("desktop launches backend, authenticates, reloads permissions and serves both protocol eras", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_WRITES = false;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = "http://127.0.0.1:" + port;
    const headers = { "x-secret-key": manager.sessionSecret, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const post = (body, extra = {}) => fetch(origin + "/mcp", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    const rpc = async (method, params = {}, modern = false) => {
      const routing = {};
      if (modern) {
        params = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } };
        routing["mcp-protocol-version"] = "2026-07-28";
        routing["mcp-method"] = method;
        if (params.name) routing["mcp-name"] = params.name;
      }
      const res = await post({ jsonrpc: "2.0", id: 1, method, params }, routing);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("mcp-session-id"), null);
      const body = await res.json();
      assert.equal(body.error, undefined);
      return body.result;
    };
    assert.equal((await (await fetch(origin + "/health")).json()).ok, true);
    assert.equal((await fetch(origin + "/mcp")).status, 401);
    assert.equal((await fetch(origin + "/mcp", { headers })).status, 405);
    assert.equal((await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })).protocolVersion, "2025-11-25");
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    assert.ok((await rpc("server/discover", {}, true)).supportedVersions.includes("2026-07-28"));
    const expectedPlatformToolCount = process.platform === "win32" ? 28 : process.platform === "darwin" ? 23 : 22;
    const client = new Client({ name: "local-mcp-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp"), { requestInit: { headers: { "x-secret-key": manager.sessionSecret } } }));
      assert.equal((await client.listTools()).tools.length, expectedPlatformToolCount);
      assert.equal((await client.callTool({ name: "computer_status", arguments: {} })).structuredContent.platform, process.platform);
    } finally {
      await client.close();
    }
    const tools = (await rpc("tools/list")).tools.map(tool => tool.name);
    assert.equal(tools.length, expectedPlatformToolCount);
    assert.deepEqual((await rpc("tools/list", {}, true)).tools.map(tool => tool.name), tools);
    const invalidRoute = await post({ jsonrpc: "2.0", id: 5, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }, { "mcp-method": "server/discover" });
    assert.equal(invalidRoute.status, 400);
    assert.equal((await invalidRoute.json()).error.code, -32020);
    const unsupported = await post({ jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } }, { "mcp-method": "tools/list", "mcp-protocol-version": "2099-01-01" });
    assert.equal((await unsupported.json()).error.code, -32022);
    assert.equal((await post({}, { origin: "https://example.invalid" })).status, 403);
    assert.equal((await fetch(origin + "/__local_admin/state", { headers: { ...headers, forwarded: "for=unknown" } })).status, 404);
    const marker = randomUUID();
    const args = { name: "write_file", arguments: { path: "fixture.txt", content: marker, mode: "create" } };
    assert.equal((await rpc("tools/call", args)).isError, true);
    manager.settings.permissions.ALLOW_WRITES = true;
    manager.writeSessionEnvFile(port, manager.sessionSecret);
    assert.equal((await fetch(origin + "/__local_admin/reload", { method: "POST", headers })).status, 200);
    assert.equal((await rpc("tools/call", args, true)).structuredContent.bytesWritten, marker.length);
    assert.equal((await rpc("tools/call", args)).isError, true);
    assert.equal(await readFile(path.join(dir, "fixture.txt"), "utf8"), marker);
    const read = await rpc("tools/call", { name: "read_file", arguments: { path: "fixture.txt", maxBytes: 2 } });
    assert.equal(read.structuredContent.bytesRead, 2);
    for (const file of [manager.sessionEnvPath, path.dirname(dir)]) {
      assert.equal((await rpc("tools/call", { name: "read_file", arguments: { path: file } })).isError, true);
    }
    // GUIDE.md is intentionally exposed to connected agents and surfaced in computer_status & instructions
    assert.equal((await rpc("tools/call", { name: "write_file", arguments: { path: manager.guidePath, content: "- 优先使用中文简洁回复\n" } })).isError, undefined);
    const statusWithGuide = (await rpc("tools/call", { name: "computer_status", arguments: {} })).structuredContent;
    assert.ok(statusWithGuide.guide.rules.includes("优先使用中文简洁回复"));
    assert.ok((await rpc("server/discover", {}, true)).instructions.includes("优先使用中文简洁回复"));
    assert.equal((await rpc("tools/call", { name: "computer_status", arguments: { extra: true } })).isError, true);
    const audit = await readFile(path.join(manager.auditDir, "actions.jsonl"), "utf8");
    for (const value of [manager.sessionSecret, marker, manager.sessionEnvPath]) assert.ok(!audit.includes(value));
    assert.ok(audit.includes("write_file"));

    // Desktop invocation log reader & live SSE audit stream must surface actions.jsonl entries cleanly
    const initialRecords = manager.readLogs("audit", 100);
    assert.ok(initialRecords.length >= 5, "readLogs('audit') should return recorded tool invocations");
    assert.ok(initialRecords.some(r => r.tool === "write_file" && r.level === "info" && r.message.includes("密钥鉴权")));
    assert.ok(initialRecords.some(r => r.tool === "read_file" && r.level === "error" && r.message.includes("调用失败")));

    manager.sessionPort = port;
    manager.ensureBackendSse(port, manager.sessionSecret);
    await delay(120);
    const liveEventPromise = once(manager, "audit-event");
    await rpc("tools/call", { name: "computer_status", arguments: {} });
    const [liveEvent] = await liveEventPromise;
    assert.equal(liveEvent.tool, "computer_status");
    assert.equal(liveEvent.ok, true);
    const afterLiveRecords = manager.readLogs("audit", 100);
    assert.equal(afterLiveRecords.at(-1).tool, "computer_status");

    await manager.clearLog("audit");
    assert.deepEqual(manager.readLogs("audit", 100), []);
    manager.stopBackendSse();
  } finally {
    await manager.dispose();
  }
});

test("all five agent tools share persistent task handles and enforce terminal states", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({ cwd: dir, env: { SECRET_KEY: randomUUID() } });
  const options = { baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() };
  const registry = () => createToolRegistry({ config, auth: createAuthService({ config }), audit: createAuditLogger({ auditDir: config.state.auditDir }), agentHub: createAgentHub(options) });
  let service = registry();
  async function call(name, args) {
    const result = await service.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  }
  await call("agent_register", { agent_id: "worker", delivery_mode: "inbox" });
  assert.ok((await call("agent_list", {})).registered.some(a => a.agentId === "worker"));
  const dispatch = () => call("agent_dispatch", { target: "worker", prompt: "fixture" });
  for (const [action, expected] of [["complete", "completed"], ["fail", "failed"], ["cancel", "cancelled"]]) {
    const job = await dispatch();
    const task_id = job.task?.taskId ?? job.taskId;
    service = registry();
    const result = action => call("agent_result", { task_id, action });
    assert.equal((await result("get")).task.status, "working");
    assert.equal((await result("input_required")).task.status, "input_required");
    assert.equal((await call("agent_notify", { task_id, to_agent: "worker", message: "continue" })).task.status, "working");
    assert.equal((await result(action)).task.status, expected);
    assert.equal((await result("cancel")).task.status, expected);
  }
  assert.ok((await call("agent_notify", { action: "inbox", from_agent: "worker" })).ok);
});

test("FRP configuration round trips with ephemeral credentials", () => {
  const settings = { frpServerAddr: "localhost", frpPublicUrl: "https://example.invalid", frpProxyType: "tcp", frpRemotePort: 9000, frpAuthToken: randomUUID() + ' #"\\\\', frpProtocol: "quic", frpTlsEnable: true };
  assert.ok(frp.isFrpConfigReady(settings));
  const parsed = frp.parseSimpleFrpToml(frp.buildFrpcToml(settings, 8787));
  assert.ok(parsed.authToken === settings.frpAuthToken);
  assert.equal(parsed.protocol, "quic");
  assert.equal(parsed.tlsEnable, true);
  assert.throws(() => frp.buildFrpcToml(settings, 65536));
  assert.equal(frp.isFrpConfigReady({ ...settings, frpRemotePort: -1 }), false);
});

test("CLI provider persists the parsed result of a real child process", async t => {
  const dir = await temporary(t);
  const marker = randomUUID();
  const script = [
    "#!/usr/bin/env node",
    "process.stderr.write(" + JSON.stringify(marker) + ");",
    "console.log(JSON.stringify({ response: 'fixture result', detail: " + JSON.stringify(marker) + " }, null, 2));",
  ].join("\n");
  if (process.platform === "win32") {
    const pkg = path.join(dir, "node_modules", "@google", "gemini-cli");
    await mkdir(pkg, { recursive: true });
    await writeFile(path.join(pkg, "package.json"), JSON.stringify({ bin: { gemini: "index.js" } }));
    await writeFile(path.join(pkg, "index.js"), script);
    await writeFile(path.join(dir, "gemini.cmd"), "exit /b 1");
  } else {
    await writeFile(path.join(dir, "gemini"), script, { mode: 0o700 });
  }
  const previous = process.env.PATH;
  process.env.PATH = dir + path.delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  const hub = createAgentHub({ baseDir: dir, defaultCwd: dir });
  const job = await hub.dispatchTask({ engine: "gemini", prompt: "fixture" });
  const id = job.task.taskId;
  const deadline = Date.now() + 5000;
  while (hub.store.getTask(id).status === "working" && Date.now() < deadline) await delay(20);
  assert.equal(hub.store.getTask(id).status, "completed");
  assert.equal(hub.store.readTaskOutput(id).text, "fixture result");
});

test("migration restores desktop settings once", async t => {
  const dir = await temporary(t);
  const legacy = path.join(dir, "previous", ".mcp-artifacts");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "desktop-settings.json"), "{}");
  const options = { appDataDir: dir, targetDataDir: path.join(dir, "local-mcp"), legacyNames: ["previous"] };
  assert.ok(migrateLegacyUserData(options).migrated);
  assert.equal(migrateLegacyUserData(options).reason, "already_initialized");
});

test("canonical paths contain reads and writes across directory links", async t => {
  const dir = await temporary(t);
  const root = path.join(dir, "allowed");
  const outside = path.join(dir, "other");
  await mkdir(root);
  await mkdir(outside);
  await symlink(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const config = createRuntimeConfig({ cwd: root, env: { SECRET_KEY: randomUUID() } });
  await assert.rejects(config.resolveAllowedPath("link"), /outside/);
  await assert.rejects(config.resolveAllowedPath("link/new", { mustExist: false }), /outside/);
  assert.equal(await config.resolveAllowedPath("new", { mustExist: false }), path.join(await realpath(root), "new"));
});

test("OAuth requires local approval and exchanges a bound S256 code once", async t => {
  const config = createRuntimeConfig({ cwd: await temporary(t), env: { SECRET_KEY: randomUUID() } });
  const auth = createAuthService({ config });
  function request(text, method = "POST", extraHeaders = {}) {
    return Object.assign(Readable.from([Buffer.from(text)]), {
      method,
      headers: { host: "localhost", ...extraHeaders },
    });
  }
  function response() {
    return {
      writeHead(status, headers = {}) { Object.assign(this, { status, headers }); return this; },
      end(body) { this.body = body; },
    };
  }
  const redirect = "http://localhost/callback";
  const registration = response();
  await auth.handleRegister(request(JSON.stringify({ client_name: "Gemini", redirect_uris: [redirect] })), registration);
  assert.equal(registration.status, 201);
  const clientId = JSON.parse(registration.body).client_id;
  const verifier = randomUUID() + randomUUID();
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  // Localized GET /oauth/authorize page (zh / en / ja)
  const getParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "local.read",
  });
  const getZh = response();
  await auth.handleAuthorize(
    request("", "GET", { "accept-language": "zh-CN,zh;q=0.9" }),
    getZh,
    new URL(`http://localhost/oauth/authorize?${getParams}`)
  );
  assert.equal(getZh.status, 200);
  assert.ok(getZh.body.includes("授权 Gemini 连接本机") && getZh.body.includes("连接密钥"));

  const getJa = response();
  await auth.handleAuthorize(
    request("", "GET", { "accept-language": "ja-JP,ja;q=0.9" }),
    getJa,
    new URL(`http://localhost/oauth/authorize?${getParams}`)
  );
  assert.equal(getJa.status, 200);
  assert.ok(getJa.body.includes("Gemini の接続を許可") && getJa.body.includes("接続キー"));

  const fields = new URLSearchParams({
    client_id: clientId, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: "S256",
    scope: "local.read", approve: "1", state: randomUUID(),
  });
  const authorize = async () => {
    const res = response();
    await auth.handleAuthorize(request(fields.toString()), res, new URL("http://localhost/oauth/authorize"));
    return res;
  };
  const denied = await authorize();
  assert.equal(denied.status, 403);
  assert.ok(String(denied.body).includes("连接密钥不匹配"));

  // Pasting full MCP URL with ?secret-key= also succeeds seamlessly
  fields.set("pin", `https://mcp.example.com/mcp?secret-key=${encodeURIComponent(config.state.secretKey)}`);
  const approved = await authorize();
  assert.equal(approved.status, 302);
  const callback = new URL(approved.headers.Location);
  assert.equal(callback.searchParams.get("state"), fields.get("state"));
  const payload = new URLSearchParams({ client_id: fields.get("client_id"), redirect_uri: redirect,
    code: callback.searchParams.get("code"), grant_type: "authorization_code", code_verifier: verifier });
  const token = response();
  await auth.handleToken(request(payload.toString()), token);
  assert.equal(token.status, 200);
  const tokenJson = JSON.parse(token.body);
  assert.ok(tokenJson.refresh_token);

  // Stateless token + persisted client registration survive backend restart (fresh createAuthService)
  const restartedAuth = createAuthService({ config });
  const ctx = restartedAuth.authenticateRequest({ headers: { authorization: "Bearer " + tokenJson.access_token } }, callback);
  restartedAuth.requireReadAuth(ctx);
  assert.throws(() => restartedAuth.requireControlAuth("", ctx));

  // Refresh token works across restart
  const refreshPayload = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: tokenJson.refresh_token,
  });
  const refreshed = response();
  await restartedAuth.handleToken(request(refreshPayload.toString()), refreshed);
  assert.equal(refreshed.status, 200);
  const refreshedCtx = restartedAuth.authenticateRequest(
    { headers: { authorization: "Bearer " + JSON.parse(refreshed.body).access_token } },
    callback
  );
  restartedAuth.requireReadAuth(refreshedCtx);

  // Rotating secretKey immediately invalidates previously issued stateless tokens
  const prevSecret = config.state.secretKey;
  config.state.secretKey = randomUUID();
  assert.equal(
    restartedAuth.authenticateRequest({ headers: { authorization: "Bearer " + tokenJson.access_token } }, callback).kind,
    "anonymous"
  );
  config.state.secretKey = prevSecret;

  const replay = response();
  await auth.handleToken(request(payload.toString()), replay);
  assert.equal(replay.status, 400);
});

test("upgraded read_file, write_file, edit_file, apply_patch, transfer_file and search_files work end to end", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  async function callOk(name, args) {
    const res = await registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.ok(!res.isError, name + " failed: " + res.content[0].text);
    return res.structuredContent;
  }

  async function callErr(name, args) {
    const res = await registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.equal(res.isError, true, name + " should have failed");
    return res.content[0].text;
  }

  // 1. write_file utf8 + read_file line-range & line numbers & byte offset
  const sampleText = ["alpha", "beta", "gamma", "delta", "epsilon"].join("\r\n") + "\r\n";
  await callOk("write_file", { path: "notes.txt", content: sampleText, mode: "create" });

  const lineSlice = await callOk("read_file", { path: "notes.txt", startLine: 2, endLine: 4, withLineNumbers: true });
  assert.equal(lineSlice.totalLines, 5);
  assert.equal(lineSlice.startLine, 2);
  assert.equal(lineSlice.endLine, 4);
  assert.equal(lineSlice.content, "2: beta\n3: gamma\n4: delta");

  const dshSlice = await callOk("read_file", { path: "notes.txt", offset: 2, limit: 3 });
  assert.equal(dshSlice.content, "2: beta\n3: gamma\n4: delta");
  const chunk1 = await callOk("read_file", { path: "notes.txt", byteOffset: 0, maxBytes: 7 });
  const chunk2 = await callOk("read_file", { path: "notes.txt", byteOffset: chunk1.nextOffset, maxBytes: 100 });
  assert.equal(chunk1.content + chunk2.content, sampleText);
  assert.equal(chunk2.eof, true);

  // 2. write_file base64 binary + append
  const binA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  const binB = Buffer.from([0x1a, 0x0a, 0x00, 0x01]);
  await callOk("write_file", { path: "bin/img.bin", content: binA.toString("base64"), encoding: "base64", mode: "create" });
  const binAppend = await callOk("write_file", { path: "bin/img.bin", content: binB.toString("base64"), encoding: "base64", mode: "append" });
  assert.equal(binAppend.totalSize, binA.length + binB.length);
  assert.deepEqual(await readFile(path.join(dir, "bin/img.bin")), Buffer.concat([binA, binB]));

  // 3. edit_file: exact replace, CRLF preservation, atomic rollback on failure, line-range partial fill, dryRun
  const editPreview = await callOk("edit_file", { path: "notes.txt", old_string: "beta\ngamma", new_string: "BETA\nGAMMA", dryRun: true });
  assert.equal(editPreview.dryRun, true);
  assert.ok(editPreview.diff.includes("-beta"));
  assert.equal(await readFile(path.join(dir, "notes.txt"), "utf8"), sampleText);

  await callOk("edit_file", { path: "notes.txt", old_string: "beta\ngamma", new_string: "BETA\nGAMMA" });
  const afterEdit = await readFile(path.join(dir, "notes.txt"), "utf8");
  assert.ok(afterEdit.includes("BETA\r\nGAMMA\r\n"), "CRLF should be preserved");

  // Atomic failure: second edit does not exist -> first edit must NOT be written
  await callErr("edit_file", {
    path: "notes.txt",
    edits: [
      { old_string: "alpha", new_string: "SHOULD_NOT_COMMIT" },
      { old_string: "nonexistent-needle", new_string: "x" },
    ],
  });
  assert.ok((await readFile(path.join(dir, "notes.txt"), "utf8")).startsWith("alpha\r\n"));

  // Line-range partial fill
  await callOk("edit_file", { path: "notes.txt", startLine: 4, endLine: 4, content: "DELTA_NEW" });
  assert.ok((await readFile(path.join(dir, "notes.txt"), "utf8")).includes("DELTA_NEW\r\n"));

  // 4. apply_patch: Codex Begin/End Patch (Add + Update + Move + Delete) and unified diff
  const codexPatch = [
    "*** Begin Patch",
    "*** Add File: src/hello.js",
    "+export function greet(name) {",
    "+  return 'hi ' + name;",
    "+}",
    "*** Update File: notes.txt",
    "*** Move to: docs/notes-renamed.txt",
    "@@",
    " alpha",
    "-BETA",
    "+BETA_PATCHED",
    " GAMMA",
    "*** End Patch",
  ].join("\n");
  const patchRes = await callOk("apply_patch", { patch: codexPatch });
  assert.equal(patchRes.format, "codex");
  assert.equal(patchRes.summary.added, 1);
  assert.equal(patchRes.summary.moved, 1);
  assert.ok((await readFile(path.join(dir, "docs/notes-renamed.txt"), "utf8")).includes("BETA_PATCHED\r\n"));

  const unifiedDiff = [
    "--- a/src/hello.js",
    "+++ b/src/hello.js",
    "@@ -1,3 +1,3 @@",
    " export function greet(name) {",
    "-  return 'hi ' + name;",
    "+  return 'hello ' + name;",
    " }",
  ].join("\n");
  const uniRes = await callOk("apply_patch", { patch: unifiedDiff });
  assert.equal(uniRes.format, "unified");
  assert.ok((await readFile(path.join(dir, "src/hello.js"), "utf8")).includes("hello "));

  // Reject path escape in apply_patch
  await callErr("apply_patch", {
    patch: "*** Begin Patch\n*** Add File: ../escape.txt\n+bad\n*** End Patch",
  });

  // 5. transfer_file: write_chunk + read_chunk with SHA-256, stat, copy, move, delete, download_url
  const payloadBuf = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz".repeat(50));
  const fullSha = createHash("sha256").update(payloadBuf).digest("hex");
  const part1 = payloadBuf.subarray(0, 700);
  const part2 = payloadBuf.subarray(700);

  const w1 = await callOk("transfer_file", {
    action: "write_chunk",
    path: "xfer/blob.dat",
    offset: 0,
    truncate: true,
    dataBase64: part1.toString("base64"),
    expectedChunkSha256: createHash("sha256").update(part1).digest("hex"),
  });
  assert.equal(w1.nextOffset, 700);

  const w2 = await callOk("transfer_file", {
    action: "write_chunk",
    path: "xfer/blob.dat",
    offset: w1.nextOffset,
    eof: true,
    dataBase64: part2.toString("base64"),
    expectedFileSha256: fullSha,
  });
  assert.equal(w2.fileSha256, fullSha);

  const r1 = await callOk("transfer_file", { action: "read_chunk", path: "xfer/blob.dat", offset: 0, length: 900 });
  const r2 = await callOk("transfer_file", { action: "read_chunk", path: "xfer/blob.dat", offset: r1.nextOffset, length: 2000 });
  assert.equal(r2.eof, true);
  const reassembled = Buffer.concat([Buffer.from(r1.dataBase64, "base64"), Buffer.from(r2.dataBase64, "base64")]);
  assert.deepEqual(reassembled, payloadBuf);

  const st = await callOk("transfer_file", { action: "stat", path: "xfer/blob.dat" });
  assert.equal(st.exists, true);
  assert.equal(st.sha256, fullSha);

  await callOk("transfer_file", { action: "copy", path: "xfer/blob.dat", destination: "xfer/blob-copy.dat" });
  await callOk("transfer_file", { action: "move", path: "xfer/blob-copy.dat", destination: "xfer/blob-moved.dat" });
  await callOk("transfer_file", { action: "delete", path: "xfer/blob-moved.dat" });
  assert.equal((await callOk("transfer_file", { action: "stat", path: "xfer/blob-moved.dat" })).exists, false);

  // download_url via local ephemeral HTTP server
  const downloadBytes = Buffer.from("downloaded-payload-" + randomUUID());
  const dlServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(downloadBytes);
  });
  await new Promise(resolve => dlServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { dlServer.closeAllConnections?.(); dlServer.close(); });
  const dlPort = dlServer.address().port;
  const dlRes = await callOk("transfer_file", {
    action: "download_url",
    path: "xfer/from-http.bin",
    url: "http://127.0.0.1:" + dlPort + "/file.bin",
    expectedFileSha256: createHash("sha256").update(downloadBytes).digest("hex"),
  });
  assert.equal(dlRes.bytesWritten, downloadBytes.length);
  assert.deepEqual(await readFile(path.join(dir, "xfer/from-http.bin")), downloadBytes);

  // upload_url (raw PUT + multipart POST) via local ephemeral HTTP server
  let putReceived = null;
  let multipartReceived = "";
  const ulServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.method === "PUT") putReceived = body;
      else multipartReceived = body.toString("utf8");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, size: body.length }));
    });
  });
  await new Promise(resolve => ulServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { ulServer.closeAllConnections?.(); ulServer.close(); });
  const ulPort = ulServer.address().port;
  const putRes = await callOk("transfer_file", { action: "upload_url", path: "xfer/from-http.bin", url: "http://127.0.0.1:" + ulPort + "/put" });
  assert.equal(putRes.bytesSent, downloadBytes.length);
  assert.deepEqual(putReceived, downloadBytes);
  const postRes = await callOk("transfer_file", { action: "upload_url", path: "xfer/from-http.bin", url: "http://127.0.0.1:" + ulPort + "/form", multipartField: "file" });
  assert.equal(postRes.method, "POST");
  assert.ok(multipartReceived.includes('filename="from-http.bin"'));

  // 6. search_files: glob and content regex
  const globRes = await callOk("search_files", { path: ".", pattern: "*.js" });
  assert.ok(globRes.matches.some(m => m.path === "src/hello.js"));

  const grepRes = await callOk("search_files", { path: ".", query: "hello ' \\+", isRegex: true });
  assert.equal(grepRes.matches.length, 1);
  assert.equal(grepRes.matches[0].path, "src/hello.js");
  assert.equal(grepRes.matches[0].line, 2);
});

test("skill directory discovery locks the primary library and autoScanDrives toggles cleanly", async t => {
  const fakeHome = await temporary(t);
  const oldSkillDir = path.join(fakeHome, ".claude", "skills", "legacy-helper");
  const newSkillDir = path.join(fakeHome, ".codex", "skills", "fresh-builder");
  await mkdir(oldSkillDir, { recursive: true });
  await writeFile(path.join(oldSkillDir, "SKILL.md"), "---\nname: legacy-helper\n---\n");
  await delay(30);
  await mkdir(newSkillDir, { recursive: true });
  await writeFile(path.join(newSkillDir, "SKILL.md"), "---\nname: fresh-builder\n---\n");

  const discovered = discoverLocalSkills({ homedir: fakeHome });
  assert.equal(discovered.directories.length, 2);
  assert.deepEqual(discovered.skills.map(skill => skill.name), ["fresh-builder", "legacy-helper"]);
  assert.equal(discovered.activeDirectory.id, "agents");
  const custom = discoverLocalSkills({ homedir: fakeHome, primarySkillDir: path.dirname(newSkillDir) });
  assert.deepEqual(custom.activeDirectory.skills, ["fresh-builder"]);
  assert.equal(discovered.mostRecentSkill.name, "fresh-builder");

  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  assert.equal(manager.settings.autoScanDrives, true);
  assert.ok(manager.detectSystemDrives().every((d) => manager.settings.allowedRoots.includes(d)));

  const manualSnap = await manager.setAutoScanDrives(false);
  assert.equal(manualSnap.settings.autoScanDrives, false);
  const reenabledSnap = await manager.setAutoScanDrives(true);
  assert.equal(reenabledSnap.settings.autoScanDrives, true);
  assert.ok(manager.detectSystemDrives().every((d) => reenabledSnap.allowedRoots.includes(d)));
});

test("run_shell executes cross-platform scripts with lossless UTF-8 and workdir support", async t => {
  const dir = await temporary(t);
  const sub = path.join(dir, "sub");
  await mkdir(sub, { recursive: true });
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_SHELL: "1", ALLOW_UNSAFE_SHELL: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const cmd =
    process.platform === "win32"
      ? '$msg = "中文UTF8无损输出"; Write-Output "$msg|$((Get-Location).Path)"'
      : 'msg="中文UTF8无损输出"; printf "%s|%s\\n" "$msg" "$(pwd)"';

  const res = await registry.callTool(
    { params: { name: "run_shell", arguments: { command: cmd, workdir: sub } } },
    { kind: "secret-key" }
  );
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(res.structuredContent.exitCode, 0);
  assert.ok(res.structuredContent.stdout.text.includes("中文UTF8无损输出|"));
  assert.ok(res.structuredContent.stdout.text.includes("sub"));
});

test("hot-updater builds ~200KB patch bundle, verifies SHA-256 & ABI, links node_modules, and respects idle safety", async t => {
  const outDir = await temporary(t);
  const dataDir = await temporary(t);
  const { patchPath, manifest } = buildHotPatchBundle({ outDir });
  const zipBuffer = await readFile(patchPath);
  assert.ok(zipBuffer.length > 50_000 && zipBuffer.length < 2_000_000, "hot patch should be lightweight");

  // Reject wrong SHA-256
  assert.throws(() =>
    hotUpdater.stageHotPatch({
      zipBuffer,
      expectedSha256: "0".repeat(64),
      targetVersion: "9.9.9",
      expectedRuntimeAbi: manifest.runtimeAbi,
      currentVersion: "0.0.1",
      currentRuntimeAbi: manifest.runtimeAbi,
      dataDir,
      bundledAppDir: root,
    })
  );

  // Reject mismatched runtime ABI
  assert.throws(() =>
    hotUpdater.stageHotPatch({
      zipBuffer,
      expectedSha256: manifest.patchSha256,
      targetVersion: "9.9.9",
      expectedRuntimeAbi: "abi-e99-different",
      currentVersion: "0.0.1",
      currentRuntimeAbi: manifest.runtimeAbi,
      dataDir,
      bundledAppDir: root,
    })
  );

  // Valid stage & activate + node_modules link check
  const staged = hotUpdater.stageHotPatch({
    zipBuffer,
    expectedSha256: manifest.patchSha256,
    targetVersion: "9.9.9",
    expectedRuntimeAbi: manifest.runtimeAbi,
    currentVersion: "0.0.1",
    currentRuntimeAbi: manifest.runtimeAbi,
    dataDir,
    bundledAppDir: root,
  });
  assert.equal(staged.version, "9.9.9");
  const activated = hotUpdater.activateStagedHotPatch({ dataDir, currentVersion: "0.0.1" });
  assert.equal(activated.version, "9.9.9");
  await readFile(path.join(activated.appDir, "node_modules", "@modelcontextprotocol", "sdk", "package.json"), "utf8");

  // Idle safety checks (window active, recent MCP call, active agent task, off-peak quiet window)
  const tenMinAgo = Date.now() - 10 * 60 * 1000;
  assert.equal(
    hotUpdater.isSafeIdleWindow({ dataDir, startedAtMs: tenMinAgo, isWindowActive: true }).safe,
    false
  );
  const offPeakNow = new Date(2026, 11, 5, 3, 30, 0);
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: offPeakNow.getTime() - 10 * 60 * 1000,
      isWindowActive: false,
      now: offPeakNow,
    }).safe,
    true
  );

  // Recent audit write blocks idle update
  const auditDir = path.join(dataDir, ".mcp-audit");
  await mkdir(auditDir, { recursive: true });
  await writeFile(path.join(auditDir, "actions.jsonl"), '{"tool":"read_file"}\n');
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: Date.now() - 30 * 60 * 1000,
      isWindowActive: false,
    }).safe,
    false
  );

  // Default rotateKeyEachSession is false & live hot-swap preserves ephemeral tunnel URL, port, and secret key!
  const manager = new RuntimeManager(root, { dataDir });
  assert.equal(manager.settings.rotateKeyEachSession, false);
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dataDir];
  const port = await manager.pickFreePort();
  manager.sessionPort = port;
  manager.sessionSecret = manager.settings.persistedSecretKey;
  manager.publicOrigin = "https://keep-same-temp-domain.trycloudflare.com";
  manager.activeProvider = "cloudflare_quick";
  manager.phase = "connected";
  manager.writeSessionEnvFile(port, manager.sessionSecret);

  // Modify staged v9.9.9 package.json version so we can verify backendChild swaps to 9.9.9 live
  const pkg999Path = path.join(activated.appDir, "package.json");
  const pkg999 = JSON.parse(await readFile(pkg999Path, "utf8"));
  pkg999.version = "9.9.9";
  await writeFile(pkg999Path, JSON.stringify(pkg999, null, 2) + "\n", "utf8");

  try {
    await manager.spawnBackend(manager.generation, port);
    const snapAfterSwap = await manager.hotSwapBackendAndVersion(activated);
    assert.equal(snapAfterSwap.phase, "connected");
    assert.equal(snapAfterSwap.publicOrigin, "https://keep-same-temp-domain.trycloudflare.com");
    assert.equal(snapAfterSwap.sessionPort, port);
    assert.equal(snapAfterSwap.connectorUrl, `https://keep-same-temp-domain.trycloudflare.com/mcp?secret-key=${manager.sessionSecret}`);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.version, "9.9.9");
  } finally {
    await manager.dispose();
  }
});

test("MCP self_update tool checks remote version and performs lossless post-response live hot-swap", async t => {
  const outDir = await temporary(t);
  const dataDir = await temporary(t);

  // Build a real hot-patch bundle and rewrite its staged version to 9.9.9
  const { patchPath, manifest } = buildHotPatchBundle({ outDir });
  const tempExtract = await temporary(t);
  hotUpdater.stageHotPatch({
    zipBuffer: await readFile(patchPath),
    expectedSha256: manifest.patchSha256,
    targetVersion: "9.9.9",
    expectedRuntimeAbi: manifest.runtimeAbi,
    currentVersion: "0.0.10",
    currentRuntimeAbi: manifest.runtimeAbi,
    dataDir: tempExtract,
    bundledAppDir: root,
  });
  const act999 = hotUpdater.activateStagedHotPatch({ dataDir: tempExtract, currentVersion: "0.0.10" });
  const pkg999Path = path.join(act999.appDir, "package.json");
  const pkg999 = JSON.parse(await readFile(pkg999Path, "utf8"));
  pkg999.version = "9.9.9";
  await writeFile(pkg999Path, JSON.stringify(pkg999, null, 2) + "\n", "utf8");

  // Re-zip 9.9.9 appDir or serve original verified zip + update package.json via buildHotPatchBundle trick:
  // Even better: serve original verified zip as 9.9.9 (stageHotPatch sets staged.version = manifest.version = "9.9.9",
  // and let's also build zip with package.json 9.9.9 so server.js readPackageVersion() returns "9.9.9"!)
  const patch999Zip = path.join(outDir, "LocalMCP-9.9.9-app-patch.zip");
  // Remove linked node_modules junction/symlink before re-packing lightweight patch zip
  await rm(path.join(act999.appDir, "node_modules"), { recursive: true, force: true });
  createZipFromDirectory(act999.appDir, patch999Zip);
  const zip999Bytes = await readFile(patch999Zip);
  const sha999 = createHash("sha256").update(zip999Bytes).digest("hex");

  let serverOrigin = "";
  const updateSrv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        version: "9.9.9",
        notes: ["MCP self_update E2E verified"],
        releasePage: serverOrigin + "/release",
        downloads: {
          patch: serverOrigin + "/LocalMCP-9.9.9-app-patch.zip",
          patchManifest: serverOrigin + "/patch-manifest.json",
        },
      }));
      return;
    }
    if (req.url === "/patch-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        version: "9.9.9",
        runtimeAbi: manifest.runtimeAbi,
        patchFile: "LocalMCP-9.9.9-app-patch.zip",
        patchSize: zip999Bytes.length,
        patchSha256: sha999,
      }));
      return;
    }
    if (req.url === "/LocalMCP-9.9.9-app-patch.zip") {
      res.writeHead(200, { "content-type": "application/zip" });
      res.end(zip999Bytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => updateSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => { updateSrv.closeAllConnections?.(); updateSrv.close(); });
  serverOrigin = `http://127.0.0.1:${updateSrv.address().port}`;

  const manager = new RuntimeManager(root, {
    dataDir,
    isBundled: true,
    mode: "installed",
    updateSources: [serverOrigin + "/version.json"],
    allowLoopbackPatchForTests: true,
  });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dataDir];
  const port = await manager.pickFreePort();
  manager.sessionPort = port;
  manager.sessionSecret = manager.settings.persistedSecretKey;
  manager.publicOrigin = "https://self-update-keep-alive.trycloudflare.com";
  manager.phase = "connected";
  manager.writeSessionEnvFile(port, manager.sessionSecret);

  try {
    await manager.spawnBackend(manager.generation, port);
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callMcp = async (name, args = {}) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.error, undefined);
      assert.equal(body.result.isError, undefined);
      return body.result.structuredContent;
    };

    const checkRes = await callMcp("self_update", { action: "check" });
    assert.equal(checkRes.hasUpdate, true);
    assert.equal(checkRes.latestVersion, "9.9.9");
    assert.equal(checkRes.liveHotSwapSupported, true);

    const applyRes = await callMcp("self_update", { action: "apply" });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.updated, true);
    assert.equal(applyRes.targetVersion, "9.9.9");
    assert.equal(applyRes.tunnelPreserved, true);
    assert.equal(applyRes.connectorUrlUnchanged, true);

    // Wait for the 300ms post-response deferred hot-swap to finish cleanly
    const deadline = Date.now() + 8000;
    let statusAfter = null;
    while (Date.now() < deadline) {
      await delay(200);
      try {
        statusAfter = await callMcp("computer_status", {});
        if (statusAfter.version === "9.9.9" && !manager.backendHotSwapping) break;
      } catch {}
    }
    assert.equal(statusAfter?.version, "9.9.9");
    assert.equal(manager.backendHotSwapping, false);
    assert.equal(manager.publicOrigin, "https://self-update-keep-alive.trycloudflare.com");
    assert.equal(manager.getConnectorUrl(), `https://self-update-keep-alive.trycloudflare.com/mcp?secret-key=${manager.sessionSecret}`);
  } finally {
    await manager.dispose();
  }
});

test("local desktop serves MCP without a tunnel and rejects foreign HTTP origins and hosts", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local" });
  manager.connectAndVerifyTunnel = () => assert.fail("unexpected tunnel");
  try {
    const state = await manager.startSession();
    assert.equal(state.phase, "connected", state.errorMessage);
    const endpoint = "http://127.0.0.1:" + state.sessionPort;
    assert.equal(state.connectorUrl, endpoint + "/mcp");
    assert.equal((await fetch(endpoint + "/__local_admin/state")).status, 401);
    assert.equal((await fetch(endpoint, { headers: { origin: "https://example.invalid" } })).status, 403);
    assert.equal((await fetch(endpoint, { headers: { forwarded: "for=unknown" } })).status, 403);
    const badHost = await new Promise((resolve, reject) => {
      httpGet(endpoint, { headers: { host: "example.invalid" } }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    assert.equal(badHost, 403);
    const client = new Client({ name: "local-mode-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(state.connectorUrl)));
      await client.callTool({ name: "agent_register", arguments: { agent_id: "mesh-fixture", engine: "custom", delivery_mode: "inbox" } });
      const agents = await client.callTool({ name: "agent_list", arguments: {} });
      assert.ok(agents.structuredContent.engines.some(engine => engine.engine === "dsh"));
      assert.ok(agents.structuredContent.engines.some(engine => engine.engine === "workbuddy"));
    } finally { await client.close(); }
    installMesh(dir, [], dir);
    const script = path.join(dir, "localmcp-mesh", "mesh.mjs");
    const meshCall = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], {
      env: { ...process.env, LOCALMCP_URL: state.connectorUrl }, encoding: "utf8", timeout: 8000, windowsHide: true,
    }));
    assert.ok(meshCall("list").engines.some(engine => engine.engine === "dsh"));
    const receipt = meshCall("dispatch", "mesh-fixture", "temporary inbox check");
    assert.ok(receipt.task.taskId);
    const result = meshCall("result", receipt.task.taskId);
    assert.equal(result.task.taskId, receipt.task.taskId);
    uninstallMesh(dir, dir);
    await manager.setWorkspaceRoots([]);
    const admin = await fetch(endpoint + "/__local_admin/state", { headers: { "x-secret-key": manager.sessionSecret } });
    assert.deepEqual((await admin.json()).allowedRoots, []);
    assert.deepEqual(manager.loadSettings().allowedRoots, []);
    const key = manager.settings.persistedSecretKey;
    await manager.stopSession();
    manager.saveSettings({ connectionMode: "tunnel" });
    assert.equal(manager.loadSettings().persistedSecretKey, key);
  } finally { await manager.dispose(); }
});

test("mesh links are selective and collisions preserve unrelated skills", async t => {
  const home = await temporary(t);
  const src = path.join(home, ".agents", "skills", "localmcp-mesh");
  const claude = path.join(home, ".claude", "skills", "localmcp-mesh");
  const conflict = path.join(home, ".dsh", "skills", "localmcp-mesh");
  await mkdir(conflict, { recursive: true });
  await writeFile(path.join(conflict, "SKILL.md"), "user skill");
  assert.throws(() => installMesh("", ["claude","dsh"], home));
  assert.equal(meshInstalled("", home), false);
  await assert.rejects(realpath(claude));
  installMesh("", ["claude","workbuddy"], home);
  assert.equal(await realpath(claude), await realpath(src));
  assert.ok(discoverLocalSkills({ homedir: home }).directories.find(d => d.id === "claude").linked);
  uninstallMesh("", home);
  await assert.rejects(realpath(claude));
  await assert.rejects(realpath(src));
  assert.equal(await readFile(path.join(conflict, "SKILL.md"), "utf8"), "user skill");
});

test("community prompt ignores 1st/2nd launch with 0-4 calls, triggers strictly at 5/50/200/1000 call milestones, snoozes 3 days, and generates 36-char UUID secrets", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  try {
    // Default random secret is now a standard 36-char UUID
    assert.match(manager.settings.persistedSecretKey, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);

    // Connecting and relaunching with < 5 calls must NOT show prompt
    manager.saveSettings({ everConnected: true, totalToolCalls: 4 });
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);
    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);

    // 1st milestone: 5 calls
    manager.saveSettings({ totalToolCalls: 5 });
    const at5 = manager.getCommunityPromptState(1000);
    assert.equal(at5.shouldShow, true);
    assert.equal(at5.milestone, 5);
    assert.equal(at5.qqGroup, "801123215");

    manager.respondCommunityPrompt("snooze", 1000);
    const threeDays = 3 * 24 * 60 * 60 * 1000;
    assert.equal(manager.getCommunityPromptState(1000 + threeDays - 1).shouldShow, false);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays);

    // 2nd milestone: 50 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 50 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 1000).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays + 1000);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 2000).shouldShow, false);

    // 3rd milestone: 200 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 200 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 3000).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays + 3000);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 4000).shouldShow, false);

    // 4th milestone: 1000 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 1000 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 5000).shouldShow, true);

    // Dismissing hides permanently even across higher call counts & relaunches
    manager.respondCommunityPrompt("dismiss", 1000 + threeDays + 5000);
    manager.saveSettings({ totalToolCalls: 5000 });
    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000 + threeDays * 20).shouldShow, false);
  } finally {
    await manager.dispose();
  }
});

test("desktop_inspect and desktop_act enforce permissions and call bundled Cua Driver when available", async t => {
  const dir = await temporary(t);
  const { resolveCuaDriverBinary, disposeCuaClient } = await import("../src/tools/desktop-cua.js");
  t.after(() => disposeCuaClient());
  const config = createRuntimeConfig({
    cwd: dir,
    env: {
      ...process.env,
      LOCAL_CONTROL_ROOTS: dir,
      ALLOW_GUI: "0",
      ALLOW_SCREENSHOT: "0",
      SECRET_KEY: "test-cua-key-1234",
    },
  });
  const auth = createAuthService(config);
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const agentHub = createAgentHub({ baseDir: config.state.artifactDir });
  const registry = createToolRegistry({ config, auth, audit, agentHub });
  const names = registry.descriptors.map((d) => d.name);
  assert.ok(names.includes("desktop_inspect"));
  assert.ok(names.includes("desktop_act"));

  const denied = await registry.callTool(
    { params: { name: "desktop_act", arguments: { tool: "click", arguments: { pid: 1, x: 1, y: 1 } } } },
    { kind: "secret-key" }
  );
  assert.equal(denied.isError, true);

  const bin = resolveCuaDriverBinary();
  if (bin) {
    const enabledConfig = createRuntimeConfig({
      cwd: dir,
      env: {
        ...process.env,
        LOCAL_CONTROL_ROOTS: dir,
        ALLOW_GUI: "1",
        ALLOW_SCREENSHOT: "1",
        SECRET_KEY: "test-cua-key-1234",
      },
    });
    const enabledRegistry = createToolRegistry({
      config: enabledConfig,
      auth: createAuthService(enabledConfig),
      audit,
      agentHub,
    });
    const blockedTool = await enabledRegistry.callTool(
      { params: { name: "desktop_act", arguments: { tool: "install_extension", arguments: {} } } },
      { kind: "secret-key" }
    );
    assert.equal(blockedTool.isError, true);

    const listed = await enabledRegistry.callTool(
      { params: { name: "desktop_inspect", arguments: { action: "list_windows" } } },
      { kind: "secret-key" }
    );
    assert.notEqual(listed.isError, true, JSON.stringify(listed));
    const text = listed.content?.[0]?.text || "";
    assert.ok(text.length > 10);
  }
});

test("silent single-user updater handoff covers Windows /S user-dir, legacy takeover, and macOS .app.zip swap", async t => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const hu = req("../desktop/hot-updater.cjs");

  assert.equal(hu.isLegacyProgramFilesInstall("C:\\Program Files\\LocalMCP\\LocalMCP.exe", "win32", { ProgramFiles: "C:\\Program Files" }), true);
  assert.equal(hu.isLegacyProgramFilesInstall("C:\\Users\\alice\\AppData\\Local\\Programs\\LocalMCP\\LocalMCP.exe", "win32", { ProgramFiles: "C:\\Program Files" }), false);
  assert.equal(hu.resolveMacAppBundlePath("/Applications/本地智控.app/Contents/MacOS/本地智控"), "/Applications/本地智控.app");
  assert.equal(hu.resolveMacAppBundlePath("/usr/local/bin/node"), "");

  assert.equal(hu.consumeReconnectMarker(dir), false);
  hu.writeReconnectMarker(dir);
  assert.equal(hu.consumeReconnectMarker(dir), true);
  assert.equal(hu.consumeReconnectMarker(dir), false);

  const spawned = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { unref() {} };
  };

  const winRes = hu.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "setup.bin"),
    currentPid: 42424,
    relaunchArgs: ["--silent", "--reconnect-once"],
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.ok(winRes.targetExe.endsWith(path.join("Programs", "LocalMCP", "LocalMCP.exe")));
  const winMsiRes = hu.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "LocalMCP-win-x64.msi"),
    currentPid: 42425,
    relaunchArgs: [],
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: () => ({ unref() {} }),
    tmpDir: dir,
  });
  assert.ok(winMsiRes.targetExe.endsWith(path.join("Programs", "local-mcp", "LocalMCP.exe")));
  await mkdir(path.join(dir, "LocalAppData", "Programs", "LocalMCP"), { recursive: true });
  const nsisClean = hu.cleanupLegacyNsisUserInstall({
    execPath: winMsiRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: () => ({ unref() {} }),
    tmpDir: dir,
  });
  assert.equal(nsisClean.triggered, true);
  const winScript = await readFile(winRes.scriptPath, "utf8");
  assert.ok(winScript.includes("'@('/S')'") === false && winScript.includes("@('/S')"));
  assert.equal(spawned[0].opts.env.__MCP_UPD_PID, "42424");
  assert.ok(spawned[0].opts.env.__MCP_UPD_ARGS_JSON.includes("--reconnect-once"));

  const fakePfRoot = path.join(dir, "FakeProgramFiles");
  const fakeLegacyDir = path.join(fakePfRoot, "LocalMCP");
  await mkdir(fakeLegacyDir, { recursive: true });
  await writeFile(path.join(fakeLegacyDir, "Uninstall LocalMCP.exe"), "stub");
  const clean1 = hu.cleanupLegacyProgramFilesInstall({
    execPath: winRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { ProgramFiles: fakePfRoot },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(clean1.triggered, true);
  const clean2 = hu.cleanupLegacyProgramFilesInstall({
    execPath: winRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { ProgramFiles: fakePfRoot },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(clean2.triggered, false);
  assert.equal(clean2.reason, "already_attempted");

  const macRes = hu.launchMacSilentInstaller({
    zipPath: path.join(dir, "LocalMCP-mac-arm64.zip"),
    currentPid: 51515,
    appBundlePath: "/Applications/本地智控.app",
    relaunchArgs: ["--reconnect-once"],
    env: {},
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  const macScript = await readFile(macRes.scriptPath, "utf8");
  assert.ok(macScript.includes("/usr/bin/ditto -x -k"));
  assert.ok(macScript.includes("/usr/bin/xattr -cr"));
  assert.equal(spawned[2].opts.env.__MCP_UPD_APP, "/Applications/本地智控.app");
  assert.equal(spawned[2].opts.env.__MCP_UPD_RECONNECT, "1");
});

test("ChatGPT secret-key mode strips mixed-auth securitySchemes while blocking unauthenticated MCP and exposing OAuth discovery on named tunnels", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  const namedOrigin = ["https", "://", "mcp-fixed.invalid"].join("");
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.sessionSecret = randomUUID();
  manager.activeProvider = "cloudflare_auth";
  manager.publicOrigin = namedOrigin;
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret, {
    tunnelMode: "cloudflare_auth",
    publicMcpUrl: namedOrigin + "/mcp",
  });

  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");

    // 1. Named tunnel exposes oauth: true and serves /.well-known/* without secret-key
    const health = await (await fetch(origin + "/health")).json();
    assert.equal(health.quickTunnelProtected, false);
    assert.equal(health.oauth, true);

    const prmRes = await fetch(origin + "/.well-known/oauth-protected-resource");
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json();
    assert.equal(prm.resource, namedOrigin + "/mcp");
    assert.deepEqual(prm.authorization_servers, [namedOrigin]);

    const asRes = await fetch(origin + "/.well-known/oauth-authorization-server");
    assert.equal(asRes.status, 200);
    const asMeta = await asRes.json();
    assert.equal(asMeta.issuer, namedOrigin);

    // 2. Unauthenticated POST /mcp (initialize / tools/list) is strictly blocked with 401 + WWW-Authenticate
    const unauthPost = await fetch(origin + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "probe", version: "1.0" } },
      }),
    });
    assert.equal(unauthPost.status, 401);
    assert.ok(
      (unauthPost.headers.get("www-authenticate") || "").includes(
        `resource_metadata="${namedOrigin}/.well-known/oauth-protected-resource/mcp"`
      )
    );

    // 3. Secret-key authenticated tools/list omits _meta.securitySchemes so ChatGPT NONE auth never triggers mixed-auth error
    const keyUrl = `${origin}/mcp?secret-key=${encodeURIComponent(manager.sessionSecret)}`;
    const listClassic = await fetch(keyUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(listClassic.status, 200);
    const toolsClassic = (await listClassic.json()).result.tools;
    const expectedPlatformToolCount = process.platform === "win32" ? 28 : process.platform === "darwin" ? 23 : 22;
    assert.equal(toolsClassic.length, expectedPlatformToolCount);
    assert.equal(toolsClassic.some(tool => tool.name === "run_applescript"), process.platform === "darwin");
    assert.equal(toolsClassic.some(tool => tool.name === "run_powershell"), process.platform === "win32");
    assert.ok(toolsClassic.every(tool => tool._meta?.securitySchemes === undefined));
    assert.ok(toolsClassic.every(tool => tool.inputSchema?.properties?.control_pin === undefined));

    const listModern = await fetch(keyUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });
    assert.equal(listModern.status, 200);
    const toolsModern = (await listModern.json()).result.tools;
    assert.ok(toolsModern.every(tool => tool._meta?.securitySchemes === undefined));
  } finally {
    await manager.dispose();
  }
});

test("multi-language copy, localized release notes, and release-asset readiness verification", async t => {
  const { getUiCopy, pickLocalizedNotes, resolveUiLocale } = await import("../src/ui/copy.js");

  assert.equal(resolveUiLocale("auto", "zh-CN"), "zh");
  assert.equal(resolveUiLocale("auto", "ja-JP"), "ja");
  assert.equal(resolveUiLocale("auto", "en-US"), "en");
  assert.equal(resolveUiLocale("auto", "fr-FR"), "en");
  assert.equal(resolveUiLocale("ja", "zh-CN"), "ja");

  assert.equal(getUiCopy("zh").desktop.settings.secDisplay, "界面与语言");
  assert.equal(getUiCopy("en").desktop.settings.secDisplay, "Display & Language");
  assert.equal(getUiCopy("ja").desktop.settings.secDisplay, "表示と言語");

  const sampleUpdate = {
    notes: ["中文说明"],
    notesI18n: {
      zh: ["中文说明"],
      en: ["English note"],
      ja: ["日本語の更新内容"],
    },
  };
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "zh"), ["中文说明"]);
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "en"), ["English note"]);
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "ja"), ["日本語の更新内容"]);

  // Verify checkForUpdates skips unreleased 404 manifests and selects published release with notesI18n
  const dir = await temporary(t);
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/unreleased-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "99.0.0",
          notes: ["未构建完的版本"],
          notesI18n: { zh: ["未构建完的版本"], en: ["Pending build"], ja: ["ビルド中"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            patchManifest: srvOrigin + "/missing-99-manifest.json",
            winSetup: srvOrigin + "/missing-99-setup.exe",
            macZip: srvOrigin + "/missing-99-mac.zip",
          },
        })
      );
      return;
    }
    if (req.url === "/published-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "98.0.0",
          notes: ["已就绪中文更新"],
          notesI18n: { zh: ["已就绪中文更新"], en: ["Published EN note"], ja: ["公開済み更新"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            patchManifest: srvOrigin + "/ready-98-manifest.json",
            winSetup: srvOrigin + "/ready-98-setup.exe",
            macZip: srvOrigin + "/ready-98-mac.zip",
          },
        })
      );
      return;
    }
    if (req.url === "/ready-98-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "98.0.0" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  srvOrigin = ["http", "://127.0.0.1:", String(srv.address().port)].join("");

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    updateSources: [srvOrigin + "/unreleased-version.json", srvOrigin + "/published-version.json"],
  });
  manager.saveSettings({ language: "ja" });
  assert.equal(manager.getSnapshot().settings.language, "ja");

  const upd = await manager.checkForUpdates({ silent: false });
  assert.equal(upd.hasUpdate, true);
  assert.equal(upd.latestVersion, "98.0.0");
  assert.deepEqual(upd.notesI18n.ja, ["公開済み更新"]);

  const { buildReleaseNotesMarkdown } = await import("./format-release-notes.mjs");
  const { computeReleasesToPrune } = await import("./prune-old-releases.mjs");
  const mdBody = buildReleaseNotesMarkdown({
    tagName: "v98.1.0",
    versionMeta: {
      version: "98.1.0",
      notesI18n: {
        zh: ["第一条中文说明", "第二条中文说明"],
        en: ["First EN note", "Second EN note"],
        ja: ["日本語ノート1", "日本語ノート2"],
      },
    },
    checksumLines: ["abc123  LocalMCP-98.1.0-win-x64.msi"],
  });
  assert.ok(mdBody.indexOf("linux-amd64.deb") !== -1);
  assert.ok(mdBody.indexOf("linux-amd64.deb") < mdBody.indexOf("linux-x64.AppImage"));

  const ghSrv = createHttpServer((req, res) => {
    if (req.url === "/gh-latest") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          tag_name: "v98.1.0",
          html_url: "https://github.com/ssesweb/local-mcp/releases/tag/v98.1.0",
          body: mdBody,
          assets: [
            { name: "LocalMCP-98.1.0-win-x64.msi", browser_download_url: "https://example.com/win.msi" },
            { name: "patch-LocalMCP-98.1.0-app-patch.zip", browser_download_url: "https://example.com/patch-LocalMCP-98.1.0-app-patch.zip" },
            { name: "patch-manifest.json", browser_download_url: "https://example.com/patch-manifest.json" },
          ],
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => ghSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => { ghSrv.closeAllConnections?.(); ghSrv.close(); });
  const ghParsed = await manager.fetchSingleUpdateSource(`http://127.0.0.1:${ghSrv.address().port}/gh-latest`);
  assert.equal(ghParsed.patchUrl, "https://example.com/patch-LocalMCP-98.1.0-app-patch.zip");
  assert.deepEqual(ghParsed.notesI18n.zh, ["第一条中文说明", "第二条中文说明"]);
  assert.deepEqual(ghParsed.notesI18n.en, ["First EN note", "Second EN note"]);
  assert.deepEqual(ghParsed.notesI18n.ja, ["日本語ノート1", "日本語ノート2"]);

  const prunePlan = computeReleasesToPrune(
    ["v0.1.9", "v0.1.8", "v0.1.0", "v0.0.18", "v0.0.17", "v0.0.1"],
    "0.1.9"
  );
  assert.equal(prunePlan.activeSeries, "0.1");
  assert.deepEqual(prunePlan.keep, ["v0.1.9", "v0.1.8", "v0.1.0", "v0.0.18"]);
  assert.deepEqual(prunePlan.prune, ["v0.0.17", "v0.0.1"]);
});

test("unified tool catalog auto-injects mesh skill, cleans up on disable, and pins GUIDE.md to top of MCP instructions", async t => {
  const home = await temporary(t);
  const dataDir = await temporary(t);
  const { autoSyncMesh, cleanupOwnedMeshEverywhere } = await import("../src/core/mesh.js");
  const { TOOL_CATALOG } = await import("../src/core/tool-catalog.js");

  assert.ok(TOOL_CATALOG.some((e) => e.id === "codex" && e.engine === "codex"));
  assert.ok(TOOL_CATALOG.some((e) => e.id === "cursor" && e.meshTarget === true));

  const userSkillDir = path.join(home, ".cursor", "skills", "custom-user-skill");
  await mkdir(userSkillDir, { recursive: true });
  await writeFile(path.join(userSkillDir, "SKILL.md"), "---\nname: custom-user-skill\ndescription: keep me\n---\n");

  const sync1 = autoSyncMesh("", home, new Set(["codex"]));
  assert.equal(sync1.ok, true);
  assert.ok(sync1.linkedIds.includes("cursor"));
  assert.ok(sync1.linkedIds.includes("codex"));
  assert.equal(sync1.linkedIds.includes("windsurf"), false);

  await mkdir(path.join(home, ".zcode"), { recursive: true });
  const sync2 = autoSyncMesh("", home, new Set(["codex"]));
  assert.ok(sync2.linkedIds.includes("zcode"));

  const manager = new RuntimeManager(root, { dataDir });
  try {
    const discovered = await manager.discoverLocalTools({ autoSync: false, homedir: home });
    assert.equal(discovered.autoInjectMesh, true);
    const cursorRow = discovered.catalogRows.find((r) => r.id === "cursor");
    assert.ok(cursorRow);
    assert.equal(cursorRow.hasMesh, true);
    assert.equal(cursorRow.skillCount, 2);

    const afterOff = await manager.setAutoInjectMesh(false, { homedir: home });
    assert.equal(afterOff.autoInjectMesh, false);
    assert.equal(afterOff.installed, false);
    const cursorRowAfter = afterOff.catalogRows.find((r) => r.id === "cursor");
    assert.equal(cursorRowAfter.hasMesh, false);
    assert.equal(cursorRowAfter.skillCount, 1);
    assert.ok((await readFile(path.join(userSkillDir, "SKILL.md"), "utf8")).includes("keep me"));

    manager.saveGuideContent("- 默认中文直答\n- 删除先移回收站");
    const preview = await manager.buildInstructionPreview();
    const guideIdx = preview.instructions.indexOf("Priority user guide");
    const defaultIdx = preview.instructions.indexOf("Default working practices:");
    assert.ok(guideIdx > 0 && guideIdx < 220, `expected GUIDE at top (<220), got ${guideIdx}`);
    assert.ok(guideIdx < defaultIdx);
    assert.ok(preview.instructions.includes("- 默认中文直答"));

    const liveOverride = await manager.buildInstructionPreview("- 临时预览规则");
    assert.ok(liveOverride.instructions.includes("- 临时预览规则"));
  } finally {
    cleanupOwnedMeshEverywhere("", home);
    await manager.dispose();
  }
});


test("fast-search query builders, Everything loopback index acceleration, and zero-hit fallback", async t => {
  const { buildEverythingSearchQuery, extractMdfindSpec, fastSearchCandidateFiles } = await import("../src/core/fast-search.js");

  const evQuery = buildEverythingSearchQuery("C:\\Users\\demo\\Documents", "*.pdf");
  assert.ok(evQuery.includes('"C:\\Users\\demo\\Documents\\"'));
  assert.ok(evQuery.includes("file:"));
  assert.ok(evQuery.includes('"*.pdf"'));
  assert.ok(evQuery.includes("!\\node_modules\\"));

  const mdPdf = extractMdfindSpec("**/*.pdf");
  assert.deepEqual(mdPdf, { predicate: 'kMDItemFSName == "*.pdf"c', authoritativeZero: true });
  const mdSub = extractMdfindSpec("renderer-src");
  assert.deepEqual(mdSub, { predicate: 'kMDItemFSName == "*renderer-src*"c', authoritativeZero: false });

  if (process.platform === "win32") {
    const dir = await realpath(await temporary(t));
    const sub = path.join(dir, "contracts");
    const nm = path.join(dir, "node_modules", "pkg");
    await mkdir(sub, { recursive: true });
    await mkdir(nm, { recursive: true });
    const contractFile = path.join(sub, "q4-agreement.txt");
    const ignoredFile = path.join(nm, "q4-agreement.txt");
    const secretEnv = path.join(dir, ".env");
    await writeFile(contractFile, "Signed Q4 contract Clause 42\n");
    await writeFile(ignoredFile, "node_modules noise\n");
    await writeFile(secretEnv, "SECRET_KEY=hidden\n");

    let fakeResults = [
      { type: "file", path: sub, name: "q4-agreement.txt" },
      { type: "file", path: nm, name: "q4-agreement.txt" },
      { type: "file", path: dir, name: ".env" },
    ];

    const srv = createHttpServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      const s = u.searchParams.get("search") || "";
      res.writeHead(200, { "content-type": "application/json" });
      if (!s) {
        res.end(JSON.stringify({ totalResults: 1200, results: [] }));
        return;
      }
      res.end(JSON.stringify({ totalResults: fakeResults.length, results: fakeResults }));
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    t.after(() => { srv.closeAllConnections?.(); srv.close(); });

    const prevHttp = process.env.EVERYTHING_HTTP_URL;
    const prevForce = process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
    process.env.EVERYTHING_HTTP_URL = ["http", "://127.0.0.1:", String(srv.address().port)].join("");
    process.env.LOCAL_MCP_FORCE_FAST_SEARCH = "1";
    t.after(() => {
      if (prevHttp === undefined) delete process.env.EVERYTHING_HTTP_URL;
      else process.env.EVERYTHING_HTTP_URL = prevHttp;
      if (prevForce === undefined) delete process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
      else process.env.LOCAL_MCP_FORCE_FAST_SEARCH = prevForce;
    });

    const fastRes = await fastSearchCandidateFiles({
      rootDir: dir,
      pattern: "*agreement*",
      includeHidden: false,
      maxResults: 20,
      assertPublicPath: (p) => {
        if (path.basename(p) === ".env") throw new Error("blocked");
      },
      matchesFilePattern: (rel, name) => name.includes("agreement") || rel.includes("agreement"),
      skipDirs: new Set(["node_modules", ".git"]),
      artifactDir: dir,
      allowedRoots: [dir],
    });
    assert.ok(fastRes);
    assert.equal(fastRes.engine, "everything");
    assert.deepEqual(fastRes.matches.map((m) => m.path), ["contracts/q4-agreement.txt"]);

    const config = createRuntimeConfig({
      cwd: dir,
      env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
    });
    const registry = createToolRegistry({
      config,
      auth: createAuthService({ config }),
      audit: createAuditLogger({ auditDir: config.state.auditDir }),
      agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
    });

    const hitRes = await registry.callTool(
      { params: { name: "search_files", arguments: { path: dir, pattern: "*.txt", query: "Clause 42" } } },
      { kind: "secret-key" }
    );
    assert.equal(hitRes.isError, undefined);
    assert.equal(hitRes.structuredContent.engine, "everything");
    assert.equal(hitRes.structuredContent.count, 1);
    assert.equal(hitRes.structuredContent.matches[0].path, "contracts/q4-agreement.txt");

    fakeResults = [];
    const freshFile = path.join(sub, "brand-new.txt");
    await writeFile(freshFile, "fresh\n");
    const fallbackRes = await registry.callTool(
      { params: { name: "search_files", arguments: { path: dir, pattern: "brand-new.txt" } } },
      { kind: "secret-key" }
    );
    assert.equal(fallbackRes.isError, undefined);
    assert.equal(fallbackRes.structuredContent.count, 1);
    assert.equal(fallbackRes.structuredContent.matches[0].path, "contracts/brand-new.txt");
  }
});

test("auto-localized skills (zh/en/ja), session.env auto-discovery, and cross-platform localmcp-calendar skill pack", async t => {
  const home = await temporary(t);
  const dataDir = await temporary(t);
  const calStorage = path.join(home, ".test-calendar-store");
  const { autoSyncMesh, uninstallMesh } = await import("../src/core/mesh.js");
  const { buildDefaultHints } = await import("../src/core/context-discovery.js");

  assert.ok(buildDefaultHints("win32", "zh")[0].includes("edit_file"));
  assert.ok(buildDefaultHints("darwin", "en")[0].includes("Prefer edit_file"));
  assert.ok(buildDefaultHints("darwin", "ja")[0].includes("を優先し"));

  autoSyncMesh("", home, new Set(["codex"]), "zh");
  const meshMdPath = path.join(home, ".agents", "skills", "localmcp-mesh", "SKILL.md");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("本地多智能体协作"));

  autoSyncMesh("", home, new Set(["codex"]), "en");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("Multi-Agent Collaboration"));

  autoSyncMesh("", home, new Set(["codex"]), "ja");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("ローカルマルチエージェント連携"));

  uninstallMesh("", home);
  await assert.rejects(readFile(meshMdPath, "utf8"));

  const manager = new RuntimeManager(root, { dataDir });
  try {
    manager.saveSettings({ language: "zh" });
    const afterEnable = await manager.setSkillPackEnabled("calendar", true, { homedir: home });
    const calPack = afterEnable.skillPacks.find((p) => p.id === "calendar");
    assert.ok(calPack);
    assert.equal(calPack.installed, true);
    assert.equal(calPack.platformBadge, "WIN · MAC");

    const calMdPath = path.join(home, ".agents", "skills", "localmcp-calendar", "SKILL.md");
    const calScriptPath = path.join(home, ".agents", "skills", "localmcp-calendar", "calendar.mjs");
    assert.ok((await readFile(calMdPath, "utf8")).includes("本地日程写入与查询"));

    manager.saveSettings({ language: "en" });
    const enDiscovered = await manager.discoverLocalTools({ autoSync: true, homedir: home });
    assert.equal(enDiscovered.skillPacks.find((p) => p.id === "calendar").title, "Local Calendar & Reminders");
    assert.ok((await readFile(calMdPath, "utf8")).includes("Local Calendar & Reminders"));

    const runCal = (...cliArgs) =>
      JSON.parse(
        execFileSync(process.execPath, [calScriptPath, ...cliArgs], {
          encoding: "utf8",
          timeout: 10000,
          windowsHide: true,
          env: {
            ...process.env,
            LOCALMCP_CALENDAR_MOCK: "1",
            LOCALMCP_CALENDAR_DIR: calStorage,
          },
        })
      );

    const added = runCal(
      "add",
      "--title",
      "v0.1.4 Release Sync",
      "--start",
      "2026-12-08T10:00:00Z",
      "--duration",
      "45",
      "--location",
      "Room A",
      "--notes",
      "Verify Everything & Calendar pack",
      "--reminder",
      "10"
    );
    assert.equal(added.ok, true);
    assert.equal(added.event.title, "v0.1.4 Release Sync");
    const icsRaw = await readFile(added.event.icsPath, "utf8");
    assert.ok(icsRaw.includes("BEGIN:VCALENDAR"));
    assert.ok(icsRaw.includes("SUMMARY:v0.1.4 Release Sync"));
    assert.ok(icsRaw.includes("TRIGGER:-PT10M"));

    const listed = runCal("list", "--from", "2026-12-08T00:00:00Z", "--days", "3");
    assert.equal(listed.count, 1);
    assert.equal(listed.events[0].id, added.event.id);

    const removed = runCal("remove", "--id", added.event.id);
    assert.equal(removed.ok, true);
    const listedAfter = runCal("list", "--from", "2026-12-08T00:00:00Z", "--days", "3");
    assert.equal(listedAfter.count, 0);

    const afterDisable = await manager.setSkillPackEnabled("calendar", false, { homedir: home });
    assert.equal(afterDisable.skillPacks.find((p) => p.id === "calendar").installed, false);
    await assert.rejects(readFile(calMdPath, "utf8"));
  } finally {
    await manager.dispose();
  }
});


test("slimmed MCP context keeps tools/list under 16KB, prunes cross-platform tools, and preserves OAuth _meta only when needed", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: "1234567890", CONNECTION_MODE: "tunnel", TUNNEL_MODE: "cloudflare_named", PUBLIC_MCP_URL: "https://mcp.example.com/mcp" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const secretTools = registry.descriptorsFor({ kind: "secret-key" });
  const secretChars = JSON.stringify(secretTools).length;
  assert.ok(secretChars < 16000, `Expected slimmed tools/list < 16000 chars, got ${secretChars}`);
  assert.ok(secretTools.every((tool) => tool._meta === undefined && tool.title === undefined));
  assert.ok(secretTools.every((tool) => tool.inputSchema?.properties?.control_pin === undefined));

  const oauthTools = registry.descriptorsFor({ kind: "oauth" });
  assert.ok(oauthTools.some((tool) => tool._meta?.["openai/toolInvocation/invoking"]));
  assert.ok(oauthTools.some((tool) => Array.isArray(tool._meta?.securitySchemes)));

  const statusRes = await registry.callTool(
    { params: { name: "computer_status", arguments: {} } },
    { kind: "secret-key" }
  );
  assert.equal(statusRes.isError, undefined);
  assert.ok(Array.isArray(statusRes.structuredContent.localSkills.skills));
  assert.ok(statusRes.structuredContent.hints.every((h) => !h.startsWith("[用户引导]")));
});

test("multi-hop hot-update flattens node_modules junctions across pruning and desktop UI guards against shrink/undef regressions", async t => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const { activateStagedHotPatch, ensureNodeModulesLink, getHotUpdatePaths } = req("../desktop/hot-updater.cjs");

  const baseDir = await realpath(await temporary(t));
  const dataDir = await realpath(await temporary(t));
  const bundledAppDir = path.join(baseDir, "bundled-app");
  const realModules = path.join(bundledAppDir, "node_modules");
  await mkdir(path.join(realModules, "@modelcontextprotocol"), { recursive: true });
  await mkdir(path.join(realModules, "dotenv"), { recursive: true });
  await writeFile(path.join(realModules, "dotenv", "package.json"), JSON.stringify({ name: "dotenv", version: "16.0.0" }));
  await writeFile(path.join(bundledAppDir, "package.json"), JSON.stringify({ name: "local-mcp", version: "0.1.0" }));

  const makeMockExtracted = async (ver) => {
    const { versionsDir, stagedFile } = getHotUpdatePaths(dataDir);
    const vDir = path.join(versionsDir, `v${ver}`);
    await mkdir(path.join(vDir, "desktop", "renderer-dist"), { recursive: true });
    await mkdir(path.join(vDir, "src"), { recursive: true });
    await writeFile(path.join(vDir, "package.json"), JSON.stringify({ name: "local-mcp", version: ver }));
    await writeFile(path.join(vDir, "desktop", "main.cjs"), "// main\n");
    await writeFile(path.join(vDir, "desktop", "runtime-manager.cjs"), "module.exports = {};\n");
    await writeFile(path.join(vDir, "desktop", "preload.cjs"), "// preload\n");
    await writeFile(path.join(vDir, "desktop", "renderer-dist", "index.html"), "<html></html>\n");
    await writeFile(path.join(vDir, "src", "server.js"), "// server\n");
    await writeFile(stagedFile, JSON.stringify({ version: ver, runtimeAbi: "abi-test", appDir: vDir }));
    return vDir;
  };

  const prevOverrideEnv = process.env.LOCAL_MCP_BUNDLED_APP_DIR;
  delete process.env.LOCAL_MCP_BUNDLED_APP_DIR;
  t.after(() => {
    if (prevOverrideEnv !== undefined) process.env.LOCAL_MCP_BUNDLED_APP_DIR = prevOverrideEnv;
  });

  const manager = new RuntimeManager(bundledAppDir, { dataDir });
  try {
    // Simulate 3 consecutive in-place hot-updates (0.1.0 -> 0.1.1 -> 0.1.2 -> 0.1.3) where 0.1.1 gets pruned!
    for (const nextVer of ["0.1.1", "0.1.2", "0.1.3"]) {
      const vDir = await makeMockExtracted(nextVer);
      ensureNodeModulesLink(vDir, manager.getBundledAppDir());
      const activated = activateStagedHotPatch({
        dataDir,
        currentVersion: manager.appVersion,
        bundledAppDir: manager.getBundledAppDir(),
      });
      assert.ok(activated);
      await manager.hotSwapBackendAndVersion(activated);
      assert.equal(manager.getBundledAppDir(), bundledAppDir);
    }

    const v3Modules = path.join(getHotUpdatePaths(dataDir).versionsDir, "v0.1.3", "node_modules");
    assert.equal(await realpath(v3Modules), await realpath(realModules));
    const dotenvPkg = JSON.parse(await readFile(path.join(v3Modules, "dotenv", "package.json"), "utf8"));
    assert.equal(dotenvPkg.name, "dotenv");
  } finally {
    await manager.dispose();
  }

  // Verify App.jsx does not reference undefined uiLocale={uiLocale} and all 8 settings blocks carry shrink-0
  const appJsx = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.equal(appJsx.includes("uiLocale={uiLocale}"), false);
  assert.equal(appJsx.includes("uiLocale={resolvedLang}"), true);
  const settingsSlice = appJsx.slice(appJsx.indexOf("[ SYS // CONFIG ]"));
  const settingsPanels = settingsSlice.match(/className="hg-panel[^"]*"/g) || [];
  assert.equal(settingsPanels.length, 8);
  for (const panel of settingsPanels) {
    assert.ok(panel.includes("shrink-0"), `Settings panel missing shrink-0: ${panel}`);
  }
});

test("expose_port proxies local HTTP, redirects, and WebSocket through LocalMCP tunnel with strict guards", async t => {
  const dir = await temporary(t);
  const upstream = createHttpServer((req, res) => {
    if (req.url.startsWith("/hello")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        url: req.url,
        host: req.headers.host,
        secretHeader: req.headers["x-secret-key"] || null,
      }));
      return;
    }
    if (req.url === "/echo" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(Buffer.concat(chunks));
      });
      return;
    }
    if (req.url === "/redir") {
      res.writeHead(302, { location: "/done?from=redir" });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  upstream.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || req.url !== "/ws") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.on("data", (buf) => {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode !== 0x1) return;
      const masked = (buf[1] & 0x80) !== 0;
      const len = buf[1] & 0x7f;
      const offset = masked ? 6 : 2;
      const payload = Buffer.alloc(len);
      if (masked) {
        const mask = buf.subarray(2, 6);
        for (let i = 0; i < len; i += 1) payload[i] = buf[offset + i] ^ mask[i % 4];
      } else {
        buf.copy(payload, 0, offset, offset + len);
      }
      const reply = Buffer.from("echo:" + payload.toString("utf8"));
      const frame = Buffer.concat([Buffer.from([0x81, reply.length]), reply]);
      socket.write(frame);
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise((resolve) => { upstream.closeAllConnections?.(); upstream.close(resolve); }));

  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const wsOrigin = ["ws", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    // 1. Open tunnel and verify idempotent reuse on same port
    const opened = await callTool("expose_port", { action: "open", port: upstreamPort, ttlMinutes: 10, label: "demo" });
    assert.equal(opened.isError, undefined);
    const { token, pathPrefix } = opened.structuredContent;
    assert.ok(token && token.length >= 16);
    assert.equal(pathPrefix, `/p/${token}/`);

    const reopened = await callTool("expose_port", { action: "open", port: upstreamPort });
    assert.equal(reopened.structuredContent.token, token);

    // 2. List active tunnels
    const listed = await callTool("expose_port", { action: "list" });
    assert.equal(listed.structuredContent.count, 1);
    assert.equal(listed.structuredContent.tunnels[0].port, upstreamPort);

    // 3. Bare /p/<token> redirects to /p/<token>/
    const bareRes = await fetch(`${origin}/p/${token}`, { redirect: "manual" });
    assert.equal(bareRes.status, 302);
    assert.equal(bareRes.headers.get("location"), `/p/${token}/`);

    // 4. Proxied GET strips x-secret-key and adds x-robots-tag
    const helloRes = await fetch(`${origin}/p/${token}/hello?x=1`, {
      headers: { "x-secret-key": manager.sessionSecret },
    });
    assert.equal(helloRes.status, 200);
    assert.equal(helloRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const helloJson = await helloRes.json();
    assert.equal(helloJson.url, "/hello?x=1");
    assert.equal(helloJson.secretHeader, null);

    // 5. Proxied POST preserves body
    const echoRes = await fetch(`${origin}/p/${token}/echo`, { method: "POST", body: "hello-tunnel" });
    assert.equal(echoRes.status, 200);
    assert.equal(await echoRes.text(), "hello-tunnel");

    // 6. Upstream relative Location redirect is rewritten under /p/<token>/
    const redirRes = await fetch(`${origin}/p/${token}/redir`, { redirect: "manual" });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get("location"), `/p/${token}/done?from=redir`);

    // 7. WebSocket upgrade passthrough works end-to-end
    const wsReply = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsOrigin}/p/${token}/ws`);
      const timer = setTimeout(() => reject(new Error("WebSocket echo timed out")), 5000);
      ws.addEventListener("open", () => ws.send("ping-tunnel"));
      ws.addEventListener("message", (ev) => {
        clearTimeout(timer);
        ws.close();
        resolve(String(ev.data));
      });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(wsReply, "echo:ping-tunnel");

    // 8. Guard: cannot expose LocalMCP's own port
    const selfBlocked = await callTool("expose_port", { action: "open", port });
    assert.equal(selfBlocked.isError, true);

    // 9. Close tunnel and verify immediate 404
    const closed = await callTool("expose_port", { action: "close", token });
    assert.equal(closed.structuredContent.removedCount, 1);
    const afterClose = await fetch(`${origin}/p/${token}/hello`);
    assert.equal(afterClose.status, 404);

    // 10. Guard: ALLOW_OPEN=false blocks open while list still works
    manager.settings.permissions.ALLOW_OPEN = false;
    manager.writeSessionEnvFile(port, manager.sessionSecret);
    assert.equal((await fetch(origin + "/__local_admin/reload", { method: "POST", headers })).status, 200);
    const blockedByPerm = await callTool("expose_port", { action: "open", port: upstreamPort });
    assert.equal(blockedByPerm.isError, true);
    const listStillWorks = await callTool("expose_port", { action: "list" });
    assert.equal(listStillWorks.isError, undefined);
    assert.equal(listStillWorks.structuredContent.count, 0);
  } finally {
    await manager.dispose();
  }
});


test("expose_port mode='reverse' relays HTTP over authenticated WebSocket from remote sandbox", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    // 1. Open reverse relay without specifying a local port
    const opened = await callTool("expose_port", { action: "open", mode: "reverse", ttlMinutes: 10, label: "linux-sandbox" });
    assert.equal(opened.isError, undefined);
    const { token, relayUrl, relayKey, connected } = opened.structuredContent;
    assert.ok(token && token.length >= 16);
    assert.ok(relayKey && relayKey.length >= 16);
    assert.ok(relayUrl.includes(`/r/${token}?key=`));
    assert.equal(connected, false);

    // 2. Before client connects, preview returns 502
    const beforeConn = await fetch(`${origin}/p/${token}/`);
    assert.equal(beforeConn.status, 502);

    // 3. list() must not expose relayKey
    const listedBefore = await callTool("expose_port", { action: "list" });
    assert.equal(listedBefore.structuredContent.tunnels[0].relayKey, undefined);
    assert.equal(listedBefore.structuredContent.tunnels[0].connected, false);

    // 4. Wrong relay key is rejected
    const badWsRejected = await new Promise((resolve) => {
      const badWs = new WebSocket(relayUrl.replace(relayKey, "wrong-key"));
      badWs.addEventListener("open", () => { badWs.close(); resolve(false); });
      badWs.addEventListener("error", () => resolve(true));
      badWs.addEventListener("close", () => resolve(true));
    });
    assert.equal(badWsRejected, true);

    // 5. Connect authenticated reverse relay client
    const ws = new WebSocket(relayUrl);
    t.after(() => { try { ws.close(); } catch {} });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("relay ready timed out")), 5000);
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "ready") {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.addEventListener("error", (err) => { clearTimeout(timer); reject(err); });
    });

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type !== "http_req") return;
      if (msg.path === "/redir") {
        ws.send(JSON.stringify({
          type: "http_res",
          id: msg.id,
          status: 302,
          headers: { location: "/target" },
          bodyBase64: "",
        }));
        return;
      }
      const reqBody = msg.bodyBase64 ? Buffer.from(msg.bodyBase64, "base64").toString("utf8") : "";
      const out = JSON.stringify({ method: msg.method, path: msg.path, body: reqBody, secretHeader: msg.headers["x-secret-key"] || null });
      ws.send(JSON.stringify({
        type: "http_res",
        id: msg.id,
        status: 200,
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(out, "utf8").toString("base64"),
      }));
    });

    const listedConnected = await callTool("expose_port", { action: "list" });
    assert.equal(listedConnected.structuredContent.tunnels[0].connected, true);

    // 6. GET, POST, and relative redirect all work end-to-end
    const getRes = await fetch(`${origin}/p/${token}/index.html?v=1`, { headers: { "x-secret-key": manager.sessionSecret } });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const getJson = await getRes.json();
    assert.equal(getJson.path, "/index.html?v=1");
    assert.equal(getJson.secretHeader, null);

    const postRes = await fetch(`${origin}/p/${token}/echo`, { method: "POST", body: "from-browser" });
    assert.equal(postRes.status, 200);
    assert.equal((await postRes.json()).body, "from-browser");

    const redirRes = await fetch(`${origin}/p/${token}/redir`, { redirect: "manual" });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get("location"), `/p/${token}/target`);

    // 7. Close tears down relay and returns 404
    const closed = await callTool("expose_port", { action: "close", token });
    assert.equal(closed.structuredContent.removedCount, 1);
    const afterClose = await fetch(`${origin}/p/${token}/`);
    assert.equal(afterClose.status, 404);
    try { ws.close(); } catch {}
  } finally {
    await manager.dispose();
  }
});


test("expose_port mode='reverse' relays HTTP over HTTPS long-poll + POST fallback", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    const opened = await callTool("expose_port", { action: "open", mode: "reverse", ttlMinutes: 10, label: "poll-sandbox" });
    assert.equal(opened.isError, undefined);
    const { token, relayHttpUrl, relayKey } = opened.structuredContent;
    assert.ok(relayHttpUrl && relayHttpUrl.includes(`/r/${token}?key=`));

    // Wrong key rejected with 403
    const badPoll = await fetch(relayHttpUrl.replace(relayKey, "bad-key"));
    assert.equal(badPoll.status, 403);

    // Start one long-poll GET, then fire browser request and submit POST response
    const pollPromise = fetch(relayHttpUrl);
    await delay(50);

    const listed = await callTool("expose_port", { action: "list" });
    assert.equal(listed.structuredContent.tunnels[0].connected, true);

    const browserPromise = fetch(`${origin}/p/${token}/hello?via=poll`, {
      method: "POST",
      body: "ping-poll",
    });

    const pollRes = await pollPromise;
    assert.equal(pollRes.status, 200);
    const reqMsg = await pollRes.json();
    assert.equal(reqMsg.type, "http_req");
    assert.equal(reqMsg.path, "/hello?via=poll");
    assert.equal(Buffer.from(reqMsg.bodyBase64, "base64").toString("utf8"), "ping-poll");

    const postRes = await fetch(relayHttpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "http_res",
        id: reqMsg.id,
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
        bodyBase64: Buffer.from("pong-poll", "utf8").toString("base64"),
      }),
    });
    assert.equal(postRes.status, 200);

    const browserRes = await browserPromise;
    assert.equal(browserRes.status, 200);
    assert.equal(browserRes.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(await browserRes.text(), "pong-poll");

    await callTool("expose_port", { action: "close", token });
    assert.equal((await fetch(relayHttpUrl)).status, 404);
  } finally {
    await manager.dispose();
  }
});


test("desktop settings atomic backup self-heals corrupted JSON and per-agent session switch persists", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  try {
    manager.saveSettings({ deviceName: "HealthyBox", disabledSessionEngines: ["dsh"] });
    // Second write populates .bak with previous valid settings
    manager.saveSettings({ deviceName: "HealthyBoxV2", disabledSessionEngines: ["dsh", "claude"] });
    assert.deepEqual(manager.settings.disabledSessionEngines, ["dsh", "claude"]);

    // Corrupt primary desktop-settings.json
    await writeFile(manager.settingsPath, "{ broken json !!!", "utf8");
    const recovered = manager.loadSettings();
    assert.equal(recovered.deviceName, "HealthyBox");
    assert.deepEqual(recovered.disabledSessionEngines, ["dsh"]);

    // Per-agent session toggle persists cleanly
    await manager.setSessionEngineEnabled("codex", false, { homedir: dir });
    assert.ok(manager.settings.disabledSessionEngines.includes("codex"));
    await manager.setSessionEngineEnabled("codex", true, { homedir: dir });
    assert.equal(manager.settings.disabledSessionEngines.includes("codex"), false);

    // resetSettingsToDefaults restores clean defaults
    const snap = manager.resetSettingsToDefaults();
    assert.equal(snap.settings.deviceName, "");
    assert.deepEqual(manager.settings.disabledSessionEngines, []);
  } finally {
    await manager.dispose();
  }
});

test("update downloader resumes via HTTP Range 206 after disconnects, prunes stale packages, and probes hot vs full mode", async t => {
  const dir = await temporary(t);
  const legacyDir = await temporary(t);
  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 31 + 17) & 0xff;
  }

  let getCount = 0;
  const observedRanges = [];
  const observedIfRanges = [];
  let srvOrigin = "";

  const probeManager = new RuntimeManager(root, {
    dataDir: dir,
    isBundled: true,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    downloadRetryDelaysMs: [15, 15, 15, 15, 15],
    downloadStallTimeoutMs: 5000,
  });
  t.after(() => probeManager.dispose());
  const currentAbi = probeManager.getRuntimeAbi();

  const srv = createHttpServer((req, res) => {
    if (req.url === "/LocalMCP-99.2.0-win-x64.msi") {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "content-length": String(payload.length),
          etag: '"msi-etag-v1"',
        });
        res.end();
        return;
      }
      getCount += 1;
      const rangeHeader = String(req.headers.range || "");
      observedRanges.push(rangeHeader);
      observedIfRanges.push(String(req.headers["if-range"] || ""));

      if (getCount === 1) {
        res.writeHead(200, {
          "content-length": String(payload.length),
          "accept-ranges": "bytes",
          etag: '"msi-etag-v1"',
        });
        res.write(payload.subarray(0, 40960), () => {
          setTimeout(() => req.socket.destroy(), 10);
        });
        return;
      }

      const m = rangeHeader.match(/^bytes=(\d+)-$/);
      const start = m ? Number(m[1]) : 0;
      if (getCount === 2) {
        const endChunk = Math.min(payload.length, start + 40960);
        res.writeHead(206, {
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          "content-length": String(payload.length - start),
          etag: '"msi-etag-v1"',
        });
        res.write(payload.subarray(start, endChunk), () => {
          setTimeout(() => req.socket.destroy(), 10);
        });
        return;
      }

      res.writeHead(206, {
        "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
        "content-length": String(payload.length - start),
        etag: '"msi-etag-v1"',
      });
      res.end(payload.subarray(start));
      return;
    }

    if (req.url === "/hot-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "99.2.0",
          notes: ["热更新测试"],
          notesI18n: { zh: ["热更新测试"], en: ["Hot update test"], ja: ["ホット更新テスト"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            patchManifest: srvOrigin + "/hot-manifest.json",
            patch: srvOrigin + "/patch-LocalMCP-99.2.0-app-patch.zip",
            winSetup: srvOrigin + "/LocalMCP-99.2.0-win-x64.msi",
            macZip: srvOrigin + "/LocalMCP-99.2.0-mac-arm64.zip",
            linuxDeb: srvOrigin + "/LocalMCP-99.2.0-linux-amd64.deb",
            linuxAppImage: srvOrigin + "/LocalMCP-99.2.0-linux-x64.AppImage",
          },
        })
      );
      return;
    }

    if (req.url === "/hot-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "99.2.0", runtimeAbi: currentAbi, patchSize: 471859 }));
      return;
    }

    if (req.url === "/full-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "99.3.0",
          notes: ["全量更新测试"],
          notesI18n: { zh: ["全量更新测试"], en: ["Full update test"], ja: ["フル更新テスト"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            patchManifest: srvOrigin + "/mismatch-manifest.json",
            patch: srvOrigin + "/patch-LocalMCP-99.3.0-app-patch.zip",
            winSetup: srvOrigin + "/LocalMCP-99.3.0-win-x64.msi",
            macZip: srvOrigin + "/LocalMCP-99.3.0-mac-arm64.zip",
            linuxDeb: srvOrigin + "/LocalMCP-99.3.0-linux-amd64.deb",
            linuxAppImage: srvOrigin + "/LocalMCP-99.3.0-linux-x64.AppImage",
          },
        })
      );
      return;
    }

    if (req.url === "/mismatch-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "99.3.0", runtimeAbi: "abi-e99-b9-mismatch", patchSize: 471859 }));
      return;
    }

    if (
      req.url === "/LocalMCP-99.3.0-win-x64.msi" ||
      req.url === "/LocalMCP-99.3.0-mac-arm64.zip" ||
      req.url === "/LocalMCP-99.3.0-linux-amd64.deb" ||
      req.url === "/LocalMCP-99.3.0-linux-x64.AppImage"
    ) {
      res.writeHead(200, { "content-length": "155189248" });
      res.end();
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  srvOrigin = ["http", "://127.0.0.1:", String(srv.address().port)].join("");

  // 1. checkForUpdates identifies hot update mode + expectedBytes
  probeManager.updateSources = [srvOrigin + "/hot-version.json"];
  const hotUpd = await probeManager.checkForUpdates({ silent: false });
  assert.equal(hotUpd.hasUpdate, true);
  assert.equal(hotUpd.updateMode, "hot");
  assert.equal(hotUpd.expectedBytes, 471859);

  // 2. checkForUpdates identifies full update mode + expectedBytes from HEAD
  probeManager.updateSources = [srvOrigin + "/full-version.json"];
  const fullUpd = await probeManager.checkForUpdates({ silent: false });
  assert.equal(fullUpd.hasUpdate, true);
  assert.equal(fullUpd.updateMode, "full");
  assert.equal(fullUpd.expectedBytes, 155189248);

  // 3. downloadAndPrepareUpdate resumes across two disconnects via HTTP Range 206
  const sawRetrying = [];
  probeManager.on("state", (snap) => {
    if (snap?.updateInfo?.retrying) sawRetrying.push(snap.updateInfo.downloadedBytes);
  });
  probeManager.updateInfo.downloadUrl = srvOrigin + "/LocalMCP-99.2.0-win-x64.msi";
  probeManager.updateInfo.updateMode = "full";
  probeManager.updateInfo.expectedBytes = payload.length;

  const dlRes = await probeManager.downloadAndPrepareUpdate();
  assert.equal(dlRes.ok, true);
  assert.equal(dlRes.ext, ".msi");
  assert.equal(path.dirname(dlRes.installerPath), probeManager.downloadsDir);
  assert.equal(getCount, 3);
  assert.equal(observedRanges[0], "");
  assert.equal(observedRanges[1], "bytes=40960-");
  assert.equal(observedIfRanges[1], '"msi-etag-v1"');
  assert.equal(observedRanges[2], "bytes=81920-");
  assert.ok(sawRetrying.length >= 2);

  const downloadedBuf = await readFile(dlRes.installerPath);
  assert.ok(downloadedBuf.equals(payload));
  await assert.rejects(() => stat(`${dlRes.installerPath}.part`));
  await assert.rejects(() => stat(`${dlRes.installerPath}.part.meta.json`));
  assert.equal(probeManager.updateInfo.downloading, false);
  assert.equal(probeManager.updateInfo.retrying, false);
  assert.equal(probeManager.updateInfo.downloadProgress, 100);
  assert.equal(probeManager.updateInfo.downloadedBytes, payload.length);
  assert.equal(probeManager.updateInfo.totalBytes, payload.length);

  // Second call reuses existing verified installer without issuing another GET
  const reuseRes = await probeManager.downloadAndPrepareUpdate();
  assert.equal(reuseRes.reused, true);
  assert.equal(getCount, 3);

  // 4. pruneDownloadedUpdates removes outdated/expired packages and preserves newer .part + meta
  const outdatedMsi = path.join(probeManager.downloadsDir, "LocalMCP-0.0.1-win-x64.msi");
  const currentPart = path.join(probeManager.downloadsDir, `LocalMCP-${probeManager.appVersion}-win-x64.msi.part`);
  const expiredPart = path.join(probeManager.downloadsDir, "LocalMCP-99.9.9-win-x64.msi.part");
  const keepPart = path.join(probeManager.downloadsDir, "LocalMCP-99.8.8-win-x64.msi.part");
  const keepMeta = `${keepPart}.meta.json`;
  const legacyOldExe = path.join(legacyDir, "LocalMCP-0.0.2-win-x64-setup.exe");
  const unrelatedFile = path.join(probeManager.downloadsDir, "unrelated-notes.txt");

  await writeFile(outdatedMsi, "old");
  await writeFile(currentPart, "cur");
  await writeFile(expiredPart, "expired");
  await writeFile(keepPart, "partial-new");
  await writeFile(keepMeta, JSON.stringify({ url: "https://example.invalid/a.msi", totalBytes: 999 }));
  await writeFile(legacyOldExe, "legacy");
  await writeFile(unrelatedFile, "keep-me");

  const oldDate = new Date(Date.now() - 50 * 60 * 60 * 1000);
  await utimes(expiredPart, oldDate, oldDate);

  const pruneRes = probeManager.pruneDownloadedUpdates({
    scanDirs: [probeManager.downloadsDir, legacyDir],
  });
  assert.ok(pruneRes.removed.includes(outdatedMsi));
  assert.ok(pruneRes.removed.includes(currentPart));
  assert.ok(pruneRes.removed.includes(expiredPart));
  assert.ok(pruneRes.removed.includes(legacyOldExe));
  await assert.rejects(() => stat(outdatedMsi));
  await assert.rejects(() => stat(currentPart));
  await assert.rejects(() => stat(expiredPart));
  await assert.rejects(() => stat(legacyOldExe));
  assert.ok((await stat(keepPart)).isFile());
  assert.ok((await stat(keepMeta)).isFile());
  assert.ok((await stat(unrelatedFile)).isFile());

  // 5. MSI silent update script removes leftover NSIS Uninstall *.exe & HKCU entries without executing uninstaller
  const winSilentScript = hotUpdater.buildWindowsSilentUpdateScript();
  assert.ok(winSilentScript.includes("msiexec.exe") && winSilentScript.includes("'/qn'"));
  assert.ok(winSilentScript.includes("Uninstall *.exe"));
  assert.ok(winSilentScript.includes("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"));
  assert.ok(winSilentScript.includes("WindowsInstaller -ne 1"));
});

test("macOS DMG guide generator, auto-eject, DMG run detection, and Downloads cert.pem adoption", async t => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const dmgGen = req("../desktop/dmg-guide-gen.cjs");
  const hu = req("../desktop/hot-updater.cjs");
  const { adoptDownloadedCloudflareCert } = req("../desktop/runtime-manager.cjs");

  // 1. DMG background PNG header & dimensions
  const pngBuf = dmgGen.createMacDmgBackgroundPng({ width: 540, height: 380 });
  assert.ok(Buffer.isBuffer(pngBuf) && pngBuf.length > 100);
  assert.equal(pngBuf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(pngBuf.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(pngBuf.readUInt32BE(16), 540);
  assert.equal(pngBuf.readUInt32BE(20), 380);

  // 2. Offline DMG Install Helper HTML includes zh/en/ja copy, xattr -cr, hdiutil detach, and install.sh fallback
  const helperHtml = dmgGen.createMacDmgInstallHelperHtml({ version: "0.1.10" });
  assert.ok(helperHtml.includes("简体中文"));
  assert.ok(helperHtml.includes("English"));
  assert.ok(helperHtml.includes("日本語"));
  assert.ok(helperHtml.includes("已复制！请打开终端 Command+V 回车"));
  assert.ok(helperHtml.includes("Copied! Open Terminal"));
  assert.ok(helperHtml.includes("コピー完了！ターミナルで"));
  assert.ok(helperHtml.includes('xattr -cr "/Applications/LocalMCP.app"'));
  assert.ok(helperHtml.includes('hdiutil detach "$VOL" -quiet'));
  assert.ok(helperHtml.includes("复制给 AI 助手"));
  assert.ok(helperHtml.includes("https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh"));

  // 3. isRunningFromMacDmgVolume & ejectMountedLocalMcpDmgs
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控", "darwin"),
    true
  );
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Applications/本地智控.app/Contents/MacOS/本地智控", "darwin"),
    false
  );
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控", "win32"),
    false
  );

  const fakeVolumes = path.join(dir, "Volumes");
  await mkdir(path.join(fakeVolumes, "Macintosh HD"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "本地智控 v0.1.9"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "本地智控 v0.1.10"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "LocalMCP 0.1.8"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "OtherDisk"), { recursive: true });

  const detachCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    detachCalls.push({ cmd, args, opts });
    return { unref() {} };
  };

  const skipWin = hu.ejectMountedLocalMcpDmgs({
    execPath: "/Applications/本地智控.app/Contents/MacOS/本地智控",
    platform: "win32",
    volumesDir: fakeVolumes,
    spawnFn: fakeSpawn,
  });
  assert.equal(skipWin.skipped, true);
  assert.equal(detachCalls.length, 0);

  const ejectRes = hu.ejectMountedLocalMcpDmgs({
    execPath: "/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控",
    platform: "darwin",
    volumesDir: fakeVolumes,
    spawnFn: fakeSpawn,
  });
  assert.equal(ejectRes.skipped, false);
  assert.deepEqual(ejectRes.skippedVolumes, ["本地智控 v0.1.10"]);
  assert.equal(detachCalls.length, 2);
  for (const call of detachCalls) {
    assert.equal(call.cmd, "/usr/bin/hdiutil");
    assert.equal(call.args[0], "detach");
    assert.equal(call.args[2], "-quiet");
    assert.equal(call.opts.detached, true);
    assert.equal(call.opts.stdio, "ignore");
  }
  const detachedNames = detachCalls.map(c => path.basename(c.args[1])).sort();
  assert.deepEqual(detachedNames, ["LocalMCP 0.1.8", "本地智控 v0.1.9"]);

  const macUpdateScript = hu.buildMacSilentUpdateScript();
  assert.ok(macUpdateScript.includes("/usr/bin/hdiutil detach"));
  const macMoveScript = hu.buildMacMoveFromDmgScript();
  assert.ok(macMoveScript.includes("/usr/bin/ditto"));
  assert.ok(macMoveScript.includes("/usr/bin/xattr -cr"));
  assert.ok(macMoveScript.includes("/usr/bin/hdiutil detach"));

  // 4. Downloads/cert.pem fallback adoption
  const fakeHome = path.join(dir, "fake-home");
  const fakeDownloads = path.join(fakeHome, "Downloads");
  await mkdir(fakeDownloads, { recursive: true });
  const dlCert = path.join(fakeDownloads, "cert.pem");
  const targetCert = path.join(fakeHome, ".cloudflared", "cert.pem");
  const sessionStart = Date.now();

  // Stale cert should be ignored
  await writeFile(dlCert, "-----BEGIN ARGO TUNNEL TOKEN-----\nabc\n-----END ARGO TUNNEL TOKEN-----\n");
  const staleTime = new Date(sessionStart - 10_000);
  await utimes(dlCert, staleTime, staleTime);
  const staleRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(staleRes.adopted, false);
  assert.equal(staleRes.reason, "stale");

  // Invalid content should be ignored
  await writeFile(dlCert, "not a cloudflare tunnel token");
  const freshTime = new Date(sessionStart + 500);
  await utimes(dlCert, freshTime, freshTime);
  const badRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(badRes.adopted, false);
  assert.equal(badRes.reason, "invalid_token");

  // Valid fresh cert should be moved into ~/.cloudflared/cert.pem
  const validCert = "-----BEGIN ARGO TUNNEL TOKEN-----\nVALIDTOKEN==\n-----END ARGO TUNNEL TOKEN-----\n";
  await writeFile(dlCert, validCert);
  await utimes(dlCert, freshTime, freshTime);
  const okRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(okRes.adopted, true);
  assert.equal(await readFile(targetCert, "utf8"), validCert);
  await assert.rejects(() => stat(dlCert));
});

test("cleanupAllManagedSkillsEverywhere and cleanCachesAndInjections remove managed skills and caches while preserving user skills and config", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const { autoSyncMesh, cleanupAllManagedSkillsEverywhere } = await import("../src/core/mesh.js");
  const { installSkillPack } = await import("../src/core/skill-packs.js");

  await mkdir(path.join(home, ".codex", "skills"), { recursive: true });
  await mkdir(path.join(home, ".claude", "skills"), { recursive: true });
  await mkdir(path.join(home, ".cursor", "skills"), { recursive: true });
  await mkdir(path.join(home, ".gemini", "skills"), { recursive: true });

  autoSyncMesh("", home, new Set(["codex", "claude"]), "zh");
  installSkillPack("localmcp-calendar", {
    primarySkillDir: "",
    homedir: home,
    locale: "zh",
    detectedEngines: new Set(["codex", "claude"]),
  });

  // Extra managed skill directory outside mesh/calendar names
  const extraManaged = path.join(home, ".gemini", "skills", "localmcp-extra");
  await mkdir(extraManaged, { recursive: true });
  await writeFile(path.join(extraManaged, "SKILL.md"), "---\nname: localmcp-extra\n---\n<!-- localmcp-managed: extra -->\n");

  // User-created unmanaged skills and user symlink must be preserved
  const userPrimarySkill = path.join(home, ".agents", "skills", "my-custom-skill");
  await mkdir(userPrimarySkill, { recursive: true });
  await writeFile(path.join(userPrimarySkill, "SKILL.md"), "---\nname: my-custom-skill\n---\n# User Skill\n");
  const userLinkedSkill = path.join(home, ".claude", "skills", "my-custom-skill");
  await symlink(userPrimarySkill, userLinkedSkill, process.platform === "win32" ? "junction" : "dir");
  const userCodexSkill = path.join(home, ".codex", "skills", "user-only");
  await mkdir(userCodexSkill, { recursive: true });
  await writeFile(path.join(userCodexSkill, "SKILL.md"), "# User Only\n");

  const rmgr = new RuntimeManager(root, { dataDir, mode: "installed" });
  t.after(() => rmgr.dispose());
  rmgr.saveSettings({
    deviceName: "KeepMyName",
    autoInjectMesh: true,
    enabledSkillPacks: ["localmcp-calendar"],
  });
  await writeFile(rmgr.guidePath, "# My Personal Guide\n");
  await writeFile(rmgr.baseEnvPath, "MCP_SERVER_NAME=KeepEnv\n");
  await writeFile(path.join(rmgr.downloadsDir, "old-installer.msi"), "x".repeat(4096));
  await writeFile(path.join(rmgr.artifactDir, "oauth-clients.json"), JSON.stringify({ clients: ["c1"] }));
  await writeFile(rmgr.mainLogPath, "log line 1\n".repeat(40));
  await writeFile(path.join(rmgr.logDir, "desktop-main.log.1"), "rotated log\n");
  await writeFile(path.join(rmgr.auditDir, "actions.jsonl"), '{"tool":"read_file"}\n');

  const hotRoot = path.join(rmgr.artifactDir, "hot-update");
  const activeVerDir = path.join(hotRoot, "versions", "v0.1.10");
  const oldVerDir = path.join(hotRoot, "versions", "v0.1.9");
  await mkdir(activeVerDir, { recursive: true });
  await mkdir(oldVerDir, { recursive: true });
  await writeFile(path.join(activeVerDir, "marker.txt"), "active");
  await writeFile(path.join(oldVerDir, "stale.bin"), "y".repeat(2048));
  await writeFile(path.join(hotRoot, "active.json"), JSON.stringify({ version: "0.1.10", dir: activeVerDir }));
  await writeFile(path.join(hotRoot, "staged.json"), JSON.stringify({ version: "0.1.11", dir: oldVerDir }));

  const res = await rmgr.cleanCachesAndInjections({ homedir: home });
  assert.equal(res.ok, true);
  assert.ok(res.removedSkills >= 4, `expected >= 4 removed skills, got ${res.removedSkills}`);
  assert.ok(res.freedBytes >= 6144, `expected >= 6144 freed bytes, got ${res.freedBytes}`);
  assert.equal(rmgr.settings.autoInjectMesh, false);
  assert.equal(rmgr.settings.deviceName, "KeepMyName");

  // Managed skills are gone
  await assert.rejects(() => stat(path.join(home, ".agents", "skills", "localmcp-mesh")));
  await assert.rejects(() => stat(path.join(home, ".agents", "skills", "localmcp-calendar")));
  await assert.rejects(() => stat(path.join(home, ".codex", "skills", "localmcp-mesh")));
  await assert.rejects(() => stat(path.join(home, ".claude", "skills", "localmcp-calendar")));
  await assert.rejects(() => stat(extraManaged));

  // User skills remain intact
  assert.equal(await readFile(path.join(userPrimarySkill, "SKILL.md"), "utf8"), "---\nname: my-custom-skill\n---\n# User Skill\n");
  assert.ok((await stat(userLinkedSkill)).isDirectory());
  assert.equal(await readFile(path.join(userCodexSkill, "SKILL.md"), "utf8"), "# User Only\n");

  // Caches cleared, active hot-update and user config preserved
  await assert.rejects(() => stat(path.join(rmgr.downloadsDir, "old-installer.msi")));
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "oauth-clients.json")));
  await assert.rejects(() => stat(path.join(rmgr.logDir, "desktop-main.log.1")));
  await assert.rejects(() => stat(oldVerDir));
  await assert.rejects(() => stat(path.join(hotRoot, "staged.json")));
  assert.equal(await readFile(rmgr.mainLogPath, "utf8"), "");
  assert.equal(await readFile(path.join(rmgr.auditDir, "actions.jsonl"), "utf8"), "");
  assert.equal(await readFile(path.join(activeVerDir, "marker.txt"), "utf8"), "active");
  assert.ok((await stat(path.join(hotRoot, "active.json"))).isFile());
  assert.equal(await readFile(rmgr.guidePath, "utf8"), "# My Personal Guide\n");
  assert.equal(await readFile(rmgr.baseEnvPath, "utf8"), "MCP_SERVER_NAME=KeepEnv\n");
  const persisted = JSON.parse(await readFile(rmgr.settingsPath, "utf8"));
  assert.equal(persisted.deviceName, "KeepMyName");
  assert.equal(persisted.autoInjectMesh, false);

  // Calling cleanupAllManagedSkillsEverywhere again is a clean no-op
  const second = cleanupAllManagedSkillsEverywhere("", home);
  assert.equal(second.removedCount, 0);
  assert.deepEqual(second.removedPaths, []);
});

test("factoryReset rotates 36-char UUID key and respects clearGuide flag, and prepareUninstall enforces mode guard", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const rmgr = new RuntimeManager(root, { dataDir, mode: "installed" });
  t.after(() => rmgr.dispose());
  const oldKey = "custom-old-secret-123456";
  rmgr.saveSettings({
    deviceName: "OldDevice",
    theme: "dark",
    customSecretKey: oldKey,
    frpServerAddr: "frp.example.com",
  });
  await writeFile(rmgr.guidePath, "# Keep Me First\n");
  await writeFile(rmgr.baseEnvPath, "SECRET_KEY=from-dotenv\n");
  await writeFile(path.join(rmgr.artifactDir, "oauth-clients.json"), "{}");

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const snapKeepGuide = await rmgr.factoryReset({ clearGuide: false, homedir: home });
  assert.equal(snapKeepGuide.settings.deviceName, "");
  assert.equal(snapKeepGuide.settings.theme, "auto");
  assert.equal(snapKeepGuide.settings.frpServerAddr, "");
  assert.equal(snapKeepGuide.settings.customSecretKey.length, 36);
  assert.match(snapKeepGuide.settings.customSecretKey, uuidRe);
  assert.notEqual(snapKeepGuide.settings.customSecretKey, oldKey);
  assert.equal(await readFile(rmgr.guidePath, "utf8"), "# Keep Me First\n");
  await assert.rejects(() => stat(rmgr.baseEnvPath));
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "oauth-clients.json")));

  const keyAfterFirstReset = snapKeepGuide.settings.customSecretKey;
  const snapClearGuide = await rmgr.factoryReset({ clearGuide: true, homedir: home });
  assert.equal(snapClearGuide.settings.customSecretKey.length, 36);
  assert.match(snapClearGuide.settings.customSecretKey, uuidRe);
  assert.notEqual(snapClearGuide.settings.customSecretKey, keyAfterFirstReset);
  await assert.rejects(() => stat(rmgr.guidePath));
  assert.equal(rmgr.readGuideContent(), "");

  // Dev mode must refuse self-uninstall
  const devMgr = new RuntimeManager(root, { dataDir: path.join(dir, "dev-data"), mode: "dev" });
  t.after(() => devMgr.dispose());
  await assert.rejects(() => devMgr.prepareUninstall({ purgeAllData: false, homedir: home }), /源码开发目录/);

  // Installed mode prepareUninstall succeeds and clears hot-update cache
  const hotDir = path.join(rmgr.artifactDir, "hot-update", "versions", "v0.1.10");
  await mkdir(hotDir, { recursive: true });
  await writeFile(path.join(hotDir, "a.js"), "console.log(1);");
  const uninstPrep = await rmgr.prepareUninstall({ purgeAllData: false, homedir: home });
  assert.equal(uninstPrep.ok, true);
  assert.equal(uninstPrep.purgeAllData, false);
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "hot-update")));

  const winUninstPs1 = hotUpdater.buildWindowsUninstallScript();
  assert.ok(winUninstPs1.includes("msiexec.exe"));
  assert.ok(winUninstPs1.includes("Uninstall *.exe"));
  const macUninstSh = hotUpdater.buildMacUninstallScript();
  assert.ok(macUninstSh.includes("$HOME/.Trash"));
  assert.ok(macUninstSh.includes("/usr/bin/hdiutil detach"));
});

test("injectWixUninstallCleanup injects non-upgrade WiX CustomAction and win-uninstall-cleanup.ps1 passes PowerShell AST check", async t => {
  const { injectWixUninstallCleanup } = await import("../desktop/build-release.cjs");

  const sampleWithSeq = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Product Id="*" Name="本地智控" UpgradeCode="00000000-0000-0000-0000-000000000000" Version="0.1.10" Manufacturer="Test">
    <CustomAction Id="runAfterFinish" FileKey="mainExecutable" ExeCommand="" Execute="immediate" Impersonate="yes" Return="asyncNoWait"/>
    <InstallExecuteSequence>
      <Custom Action="runAfterFinish" After="InstallFinalize">NOT Installed AND UILevel >= 4</Custom>
    </InstallExecuteSequence>
  </Product>
</Wix>`;

  const patched = injectWixUninstallCleanup(sampleWithSeq);
  assert.ok(patched.includes('Id="cleanupOnUninstall"'));
  assert.ok(patched.includes("win-uninstall-cleanup.ps1"));
  assert.ok(patched.includes('<Custom Action="cleanupOnUninstall" After="InstallInitialize"><![CDATA[REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE]]></Custom>'));
  assert.equal(injectWixUninstallCleanup(patched), patched, "injection must be idempotent");

  const sampleNoSeq = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Product Id="*" Name="本地智控" UpgradeCode="00000000-0000-0000-0000-000000000000" Version="0.1.10" Manufacturer="Test">
  </Product>
</Wix>`;
  const patchedNoSeq = injectWixUninstallCleanup(sampleNoSeq);
  assert.ok(patchedNoSeq.includes("<InstallExecuteSequence>"));
  assert.ok(patchedNoSeq.includes('Id="cleanupOnUninstall"'));
  assert.ok(patchedNoSeq.includes('REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE'));

  if (process.platform === "win32") {
    const ps1Path = path.join(root, "desktop", "win-uninstall-cleanup.ps1");
    const astCheck = (filePath) => {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:PS1_PATH, [ref]$null, [ref]$errors); if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 } else { Write-Output 'AST_OK' }`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, PS1_PATH: filePath },
        }
      );
      assert.ok(out.includes("AST_OK"));
    };
    astCheck(ps1Path);

    const dir = await temporary(t);
    const tmpUninst = path.join(dir, "win-uninst-check.ps1");
    await writeFile(tmpUninst, "\uFEFF" + hotUpdater.buildWindowsUninstallScript() + "\r\n", "utf8");
    astCheck(tmpUninst);
  }
});

function listZipEntryNames(zipBuf) {
  const names = [];
  for (let i = 0; i <= zipBuf.length - 46; i += 1) {
    if (zipBuf.readUInt32LE(i) !== 0x02014b50) continue;
    const nameLen = zipBuf.readUInt16LE(i + 28);
    const extraLen = zipBuf.readUInt16LE(i + 30);
    const commentLen = zipBuf.readUInt16LE(i + 32);
    if (i + 46 + nameLen > zipBuf.length) continue;
    names.push(zipBuf.subarray(i + 46, i + 46 + nameLen).toString("utf8"));
    i += 46 + nameLen + extraLen + commentLen - 1;
  }
  return names;
}

test("hot-patch ZIP uses forward slashes, extractor normalizes backslash entries, and macOS updater migrates legacy bundle name", async t => {
  const outDir = await temporary(t);
  const { patchPath } = buildHotPatchBundle({ outDir });
  const zipBuf = await readFile(patchPath);
  const entryNames = listZipEntryNames(zipBuf);

  assert.ok(entryNames.length > 10);
  assert.equal(entryNames.some((n) => n.includes("\\")), false, "Hot-patch ZIP entries must use forward slashes");
  for (const required of [
    "package.json",
    "desktop/main.cjs",
    "desktop/hot-updater.cjs",
    "desktop/runtime-manager.cjs",
    "desktop/renderer-dist/index.html",
    "src/server.js",
  ]) {
    assert.ok(entryNames.includes(required), `Hot-patch ZIP missing entry: ${required}`);
  }

  // Simulate POSIX extraction of a legacy Windows-backslash zip and verify normalization + traversal guard
  if (process.platform !== "win32") {
    const extractDir = await temporary(t);
    await writeFile(path.join(extractDir, "package.json"), "{}");
    await writeFile(path.join(extractDir, "desktop\\main.cjs"), "main");
    await writeFile(path.join(extractDir, "desktop\\runtime-manager.cjs"), "rm");
    await writeFile(path.join(extractDir, "desktop\\preload.cjs"), "pre");
    await writeFile(path.join(extractDir, "desktop\\renderer-dist\\index.html"), "html");
    await writeFile(path.join(extractDir, "src\\server.js"), "srv");
    await writeFile(path.join(extractDir, "..\\outside-escape.txt"), "nope");
    hotUpdater.normalizeExtractedBackslashEntries(extractDir);
    hotUpdater.validateExtractedAppDir(extractDir);
    assert.equal(await readFile(path.join(extractDir, "desktop", "main.cjs"), "utf8"), "main");
    await assert.rejects(() => stat(path.join(path.dirname(extractDir), "outside-escape.txt")));
  }

  // macOS DMG move defaults to /Applications/LocalMCP.app and silent updater migrates 本地智控.app -> LocalMCP.app
  const dmgMoveRes = hotUpdater.launchMacDmgMoveToApplications({
    currentAppPath: "/Volumes/LocalMCP v0.1.15/LocalMCP.app",
    volumePath: "/Volumes/LocalMCP v0.1.15",
    currentPid: 99999,
    spawnFn: () => ({ unref() {} }),
    tmpDir: outDir,
  });
  assert.equal(dmgMoveRes.targetAppPath, "/Applications/LocalMCP.app");
  const dmgScript = await readFile(dmgMoveRes.scriptPath, "utf8");
  assert.ok(dmgScript.includes('"/Applications/本地智控.app"'));

  const macUpdScript = hotUpdater.buildMacSilentUpdateScript();
  assert.ok(macUpdScript.includes('OLD_BASE" = "本地智控.app"'));
  assert.ok(macUpdScript.includes('TARGET_APP="${APP_PARENT}/LocalMCP.app"'));
  assert.ok(macUpdScript.includes('/usr/bin/xattr -cr "$TARGET_APP"'));
  assert.ok(macUpdScript.includes('"$LAUNCH_APP"'));
});

test("search_files filters, time ranges, maxDepth, sorting, metadata, and cross-platform query builders", async t => {
  const {
    normalizeExtensions,
    parseTimeFilter,
    normalizeSearchOptions,
    windowsFileTimeToMs,
  } = await import("../src/core/search-filters.js");
  const { buildEverythingSearchQuery, extractMdfindSpec } = await import("../src/core/fast-search.js");

  // 1. Unit checks for filter normalization and time parsing
  assert.deepEqual(normalizeExtensions(["pdf", ".PNG", "*.JPG", " .tar.gz ", "", "pdf"]), [
    "pdf",
    "png",
    "jpg",
    "tar.gz",
  ]);

  const fixedNow = Date.parse("2026-12-08T12:00:00.000Z");
  assert.equal(parseTimeFilter("24h", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 24 * 3600 * 1000);
  assert.equal(parseTimeFilter("7d", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 7 * 86400 * 1000);
  assert.equal(parseTimeFilter("-30m", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 30 * 60 * 1000);
  assert.equal(
    parseTimeFilter("2026-12-01", "modifiedAfter", { boundary: "after", nowMs: fixedNow }),
    Date.parse("2026-12-01T00:00:00.000Z")
  );
  assert.equal(
    parseTimeFilter("2026-12-01", "modifiedBefore", { boundary: "before", nowMs: fixedNow }),
    Date.parse("2026-12-01T23:59:59.999Z")
  );
  assert.throws(() => parseTimeFilter("not-a-valid-date", "modifiedAfter"), /Invalid time filter/);

  // 2026-01-01T00:00:00.000Z in Windows FILETIME (100ns ticks since 1601-01-01)
  const expected2026Ms = Date.parse("2026-01-01T00:00:00.000Z");
  const ft2026 = String(BigInt(expected2026Ms) * 10000n + 116444736000000000n);
  assert.equal(windowsFileTimeToMs(ft2026), expected2026Ms);
  assert.equal(windowsFileTimeToMs("0"), null);
  assert.equal(windowsFileTimeToMs("18446744073709551615"), null);
  assert.equal(windowsFileTimeToMs(""), null);

  assert.throws(() => normalizeSearchOptions({}), /Provide at least one search or filter criterion/);
  assert.throws(() => normalizeSearchOptions({ fileType: "dir", query: "hello" }), /Cannot combine fileType="dir"/);
  const depthOnlyOpts = normalizeSearchOptions({ maxDepth: 2, sortBy: "mtime", sortOrder: "asc" });
  assert.equal(depthOnlyOpts.maxDepth, 2);
  assert.equal(depthOnlyOpts.sortBy, "mtime");
  assert.equal(depthOnlyOpts.sortOrder, "asc");

  // 2. Cross-platform index query builders (Windows Everything + macOS Spotlight mdfind)
  const evDirQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "", { fileType: "dir" });
  assert.ok(evDirQuery.includes("folder:"));
  assert.ok(!evDirQuery.includes("file:"));
  const evExtQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "", {
    fileType: "file",
    extensions: [".PDF", "png"],
  });
  assert.ok(evExtQuery.includes("file:"));
  assert.ok(evExtQuery.includes("ext:pdf;png"));
  const evAnyQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "report", { fileType: "any" });
  assert.ok(!evAnyQuery.includes("file:") && !evAnyQuery.includes("folder:"));

  const mdExt = extractMdfindSpec("", { extensions: [".pdf", "png"] });
  assert.equal(mdExt.predicate, '(kMDItemFSName == "*.pdf"c || kMDItemFSName == "*.png"c)');
  const mdDirAndTime = extractMdfindSpec("", {
    fileType: "dir",
    modifiedAfterMs: Date.parse("2026-12-01T00:00:00.000Z"),
    createdBeforeMs: Date.parse("2026-12-08T00:00:00.000Z"),
  });
  assert.ok(mdDirAndTime.predicate.includes('kMDItemContentType == "public.folder"'));
  assert.ok(mdDirAndTime.predicate.includes("kMDItemFSContentChangeDate >= $time.iso(2026-12-01T00:00:00Z)"));
  assert.ok(mdDirAndTime.predicate.includes("kMDItemFSCreationDate <= $time.iso(2026-12-08T00:00:00Z)"));
  assert.equal(mdDirAndTime.authoritativeZero, false);

  // 3. End-to-end search_files against a real 3-level directory tree (fallback walk)
  const dir = await realpath(await temporary(t));
  const sub1 = path.join(dir, "sub1");
  const sub2 = path.join(dir, "sub2");
  const deep = path.join(sub1, "deep");
  await mkdir(deep, { recursive: true });
  await mkdir(sub2, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const fOldestRoot = path.join(dir, "root-oldest.pdf");
  const fNewPng = path.join(dir, "root-new.png");
  const fMidPdf = path.join(sub1, "mid.pdf");
  const fMidTxt = path.join(sub1, "mid.txt");
  const fDeepVeryOld = path.join(deep, "very-old.pdf");
  const fDeepTxt = path.join(deep, "deep.txt");

  await writeFile(fOldestRoot, "1234567890");
  await writeFile(fNewPng, "x".repeat(500));
  await writeFile(fMidPdf, "y".repeat(120));
  await writeFile(fMidTxt, "line1\nfound target-needle in depth 2\n");
  await writeFile(fDeepVeryOld, "old");
  await writeFile(fDeepTxt, "found target-needle in depth 3\n");

  await utimes(fOldestRoot, nowSec - 10 * 86400, nowSec - 10 * 86400);
  await utimes(fNewPng, nowSec - 3600, nowSec - 3600);
  await utimes(fMidPdf, nowSec - 3 * 86400, nowSec - 3 * 86400);
  await utimes(fMidTxt, nowSec - 2 * 86400, nowSec - 2 * 86400);
  await utimes(fDeepVeryOld, nowSec - 30 * 86400, nowSec - 30 * 86400);
  await utimes(fDeepTxt, nowSec - 1800, nowSec - 1800);

  const stateDir = await realpath(await temporary(t));
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: createAgentHub({ baseDir: path.join(stateDir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const callSearch = (argumentsObj) =>
    registry.callTool({ params: { name: "search_files", arguments: argumentsObj } }, { kind: "secret-key" });

  // Reference scenario: earliest files within 2 levels
  const earliestDepth2 = await callSearch({
    path: dir,
    maxDepth: 2,
    sortBy: "mtime",
    sortOrder: "asc",
    maxResults: 2,
  });
  assert.equal(earliestDepth2.isError, undefined);
  assert.equal(earliestDepth2.structuredContent.truncated, true);
  assert.deepEqual(
    earliestDepth2.structuredContent.matches.map((m) => m.path),
    ["root-oldest.pdf", "sub1/mid.pdf"]
  );
  const firstMatch = earliestDepth2.structuredContent.matches[0];
  assert.equal(firstMatch.isDirectory, false);
  assert.equal(firstMatch.size, 10);
  assert.ok(typeof firstMatch.mtime === "string" && !Number.isNaN(Date.parse(firstMatch.mtime)));
  assert.ok(typeof firstMatch.birthtime === "string" && !Number.isNaN(Date.parse(firstMatch.birthtime)));

  // Extension filter with mixed case and leading dots
  const extRes = await callSearch({ path: dir, extensions: [".PDF", "png"], sortBy: "size", sortOrder: "desc" });
  assert.equal(extRes.isError, undefined);
  assert.deepEqual(
    extRes.structuredContent.matches.map((m) => m.path),
    ["root-new.png", "sub1/mid.pdf", "root-oldest.pdf", "sub1/deep/very-old.pdf"]
  );

  // Relative time filter: modifiedAfter / modifiedBefore
  const recentRes = await callSearch({ path: dir, modifiedAfter: "5d", sortBy: "mtime", sortOrder: "desc" });
  assert.equal(recentRes.isError, undefined);
  const recentPaths = recentRes.structuredContent.matches.map((m) => m.path);
  assert.ok(recentPaths.includes("sub1/deep/deep.txt"));
  assert.ok(recentPaths.includes("root-new.png"));
  assert.ok(!recentPaths.includes("root-oldest.pdf"));
  assert.ok(!recentPaths.includes("sub1/deep/very-old.pdf"));

  const olderRes = await callSearch({ path: dir, modifiedBefore: "5d", sortBy: "mtime", sortOrder: "asc" });
  assert.equal(olderRes.isError, undefined);
  assert.deepEqual(
    olderRes.structuredContent.matches.map((m) => m.path),
    ["sub1/deep/very-old.pdf", "root-oldest.pdf"]
  );

  // Created time filter (allow 2h window: macOS APFS clamps birthtime to utimes mtime of nowSec - 3600)
  const createdHit = await callSearch({ path: dir, extensions: ["png"], createdAfter: "2h" });
  assert.equal(createdHit.isError, undefined);
  assert.deepEqual(createdHit.structuredContent.matches.map((m) => m.path), ["root-new.png"]);
  const createdMiss = await callSearch({ path: dir, extensions: ["png"], createdBefore: "1d" });
  assert.equal(createdMiss.isError, undefined);
  assert.equal(createdMiss.structuredContent.count, 0);

  // fileType: dir and any with maxDepth
  const dirOnly = await callSearch({ path: dir, fileType: "dir", maxDepth: 1, sortBy: "name", sortOrder: "asc" });
  assert.equal(dirOnly.isError, undefined);
  assert.deepEqual(dirOnly.structuredContent.matches.map((m) => m.path), ["sub1", "sub2"]);
  assert.ok(dirOnly.structuredContent.matches.every((m) => m.isDirectory === true && m.size === 0));

  const anyDepth1 = await callSearch({ path: dir, fileType: "any", maxDepth: 1, sortBy: "name", sortOrder: "desc" });
  assert.equal(anyDepth1.isError, undefined);
  assert.deepEqual(
    anyDepth1.structuredContent.matches.map((m) => m.path),
    ["sub2", "sub1", "root-oldest.pdf", "root-new.png"]
  );

  // Relevance sort
  const relSort = await callSearch({ path: dir, pattern: "mid", sortBy: "relevance" });
  assert.equal(relSort.isError, undefined);
  assert.ok(relSort.structuredContent.matches.length === 2);
  assert.ok(relSort.structuredContent.matches.every((m) => m.path.startsWith("sub1/mid.")));

  // Content search combined with extensions + maxDepth + metadata
  const contentDepth2 = await callSearch({
    path: dir,
    query: "target-needle",
    extensions: ["txt"],
    maxDepth: 2,
  });
  assert.equal(contentDepth2.isError, undefined);
  assert.equal(contentDepth2.structuredContent.count, 1);
  assert.equal(contentDepth2.structuredContent.matches[0].path, "sub1/mid.txt");
  assert.equal(contentDepth2.structuredContent.matches[0].line, 2);
  assert.equal(contentDepth2.structuredContent.matches[0].isDirectory, false);
  assert.ok(contentDepth2.structuredContent.matches[0].size > 0);
  assert.ok(typeof contentDepth2.structuredContent.matches[0].mtime === "string");

  // Error handling for invalid filter inputs
  const badDate = await callSearch({ path: dir, modifiedAfter: "yesterday-ish" });
  assert.equal(badDate.isError, true);
  const badDirQuery = await callSearch({ path: dir, fileType: "dir", query: "target-needle" });
  assert.equal(badDirQuery.isError, true);
});

test("Everything HTTP index reuses FILETIME metadata, pushes sort/ext/folder, and falls back safely on truncated maxDepth", async t => {
  if (process.platform !== "win32") return;

  const dir = await realpath(await temporary(t));
  const sub = path.join(dir, "reports");
  const deep = path.join(sub, "archive");
  await mkdir(deep, { recursive: true });
  const f1 = path.join(dir, "alpha.pdf");
  const f2 = path.join(sub, "beta.pdf");
  const f3 = path.join(deep, "gamma.pdf");
  await writeFile(f1, "a".repeat(50));
  await writeFile(f2, "b".repeat(200));
  await writeFile(f3, "c".repeat(10));

  const toFt = (iso) => String(BigInt(Date.parse(iso)) * 10000n + 116444736000000000n);
  const seenUrls = [];
  let mockTotal = 4;
  let mockResults = [
    {
      type: "file",
      path: dir,
      name: "alpha.pdf",
      size: "50",
      date_modified: toFt("2026-12-02T10:00:00.000Z"),
      date_created: toFt("2026-12-01T08:00:00.000Z"),
    },
    {
      type: "file",
      path: sub,
      name: "beta.pdf",
      size: "200",
      date_modified: toFt("2026-12-05T10:00:00.000Z"),
      date_created: toFt("2026-12-04T08:00:00.000Z"),
    },
    {
      type: "file",
      path: deep,
      name: "gamma.pdf",
      size: "10",
      date_modified: toFt("2026-11-01T10:00:00.000Z"),
      date_created: toFt("2026-11-01T08:00:00.000Z"),
    },
    {
      type: "folder",
      path: dir,
      name: "reports",
      date_modified: toFt("2026-12-06T10:00:00.000Z"),
      date_created: toFt("2026-12-01T07:00:00.000Z"),
    },
  ];

  const srv = createHttpServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const s = u.searchParams.get("search") || "";
    res.writeHead(200, { "content-type": "application/json" });
    if (!s) {
      res.end(JSON.stringify({ totalResults: 1200, results: [] }));
      return;
    }
    seenUrls.push(u);
    res.end(JSON.stringify({ totalResults: mockTotal, results: mockResults }));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });

  const prevHttp = process.env.EVERYTHING_HTTP_URL;
  const prevForce = process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
  process.env.EVERYTHING_HTTP_URL = ["http", "://127.0.0.1:", String(srv.address().port)].join("");
  process.env.LOCAL_MCP_FORCE_FAST_SEARCH = "1";
  t.after(() => {
    if (prevHttp === undefined) delete process.env.EVERYTHING_HTTP_URL;
    else process.env.EVERYTHING_HTTP_URL = prevHttp;
    if (prevForce === undefined) delete process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
    else process.env.LOCAL_MCP_FORCE_FAST_SEARCH = prevForce;
  });

  const stateDir = await realpath(await temporary(t));
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: createAgentHub({ baseDir: path.join(stateDir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const evRes = await registry.callTool(
    {
      params: {
        name: "search_files",
        arguments: {
          path: dir,
          extensions: ["pdf"],
          maxDepth: 2,
          sortBy: "mtime",
          sortOrder: "asc",
        },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(evRes.isError, undefined);
  assert.equal(evRes.structuredContent.engine, "everything");
  assert.deepEqual(
    evRes.structuredContent.matches.map((m) => m.path),
    ["alpha.pdf", "reports/beta.pdf"]
  );
  assert.equal(evRes.structuredContent.matches[0].mtime, "2026-12-02T10:00:00.000Z");
  assert.equal(evRes.structuredContent.matches[0].birthtime, "2026-12-01T08:00:00.000Z");
  assert.equal(evRes.structuredContent.matches[0].size, 50);
  assert.equal(evRes.structuredContent.matches[0].isDirectory, false);

  const lastQuery = seenUrls[seenUrls.length - 1];
  assert.equal(lastQuery.searchParams.get("sort"), "date_modified");
  assert.equal(lastQuery.searchParams.get("ascending"), "1");
  assert.equal(lastQuery.searchParams.get("date_modified_column"), "1");
  assert.equal(lastQuery.searchParams.get("date_created_column"), "1");
  assert.ok(lastQuery.searchParams.get("search").includes("ext:pdf"));

  // Directory search through Everything HTTP
  const evDirRes = await registry.callTool(
    { params: { name: "search_files", arguments: { path: dir, fileType: "dir" } } },
    { kind: "secret-key" }
  );
  assert.equal(evDirRes.isError, undefined);
  assert.equal(evDirRes.structuredContent.engine, "everything");
  assert.deepEqual(evDirRes.structuredContent.matches.map((m) => m.path), ["reports"]);
  assert.equal(evDirRes.structuredContent.matches[0].isDirectory, true);
  assert.equal(evDirRes.structuredContent.matches[0].size, 0);

  // Truncated rawTotal with maxDepth must fall back to walk so shallow files are never lost
  mockTotal = 9999;
  mockResults = [
    {
      type: "file",
      path: deep,
      name: "gamma.pdf",
      size: "10",
      date_modified: toFt("2026-11-01T10:00:00.000Z"),
      date_created: toFt("2026-11-01T08:00:00.000Z"),
    },
  ];
  const fallbackOnTruncated = await registry.callTool(
    {
      params: {
        name: "search_files",
        arguments: { path: dir, extensions: ["pdf"], maxDepth: 2, sortBy: "name", sortOrder: "asc" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(fallbackOnTruncated.isError, undefined);
  assert.equal(fallbackOnTruncated.structuredContent.engine, "walk");
  assert.deepEqual(
    fallbackOnTruncated.structuredContent.matches.map((m) => m.path),
    ["alpha.pdf", "reports/beta.pdf"]
  );
});

test("tunnel subdomain naming prioritizes short hardware tags and falls back cleanly on noisy/default hostnames", () => {
  const validDnsLabelRe = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
  assert.equal(MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH, 32);

  // 1. Hardware tag extraction: Apple Silicon / Intel Mac / discrete GPUs / CPUs
  assert.equal(extractCpuTag([{ model: "Apple M1 Pro" }], "darwin"), "m1");
  assert.equal(extractCpuTag([{ model: "Apple M2" }], "darwin"), "m2");
  assert.equal(extractCpuTag([{ model: "Apple M3 Max" }], "darwin"), "m3");
  assert.equal(extractCpuTag([{ model: "Apple M4" }], "darwin"), "m4");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz" }], "darwin"), "intel");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) i7-13700H" }], "win32"), "i7");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) Ultra 7 155H" }], "win32"), "ultra7");
  assert.equal(extractCpuTag([{ model: "AMD Ryzen 9 7950X 16-Core Processor" }], "linux"), "ryzen");

  assert.equal(
    extractGpuTag([
      "Intel(R) UHD Graphics",
      "OrayIddDriver Device",
      "GameViewer Virtual Display Adapter",
      "NVIDIA GeForce RTX 4060 Laptop GPU",
    ]),
    "4060"
  );
  assert.equal(extractGpuTag(["NVIDIA GeForce RTX 3090 Ti"]), "3090");
  assert.equal(extractGpuTag(["AMD Radeon RX 7900 XTX"]), "rx7900");
  assert.equal(extractGpuTag(["Intel(R) Arc(TM) A770 Graphics"]), "a770");
  assert.equal(extractGpuTag(["NVIDIA A100-SXM4-80GB"]), "a100");
  assert.equal(extractGpuTag(["Microsoft Basic Display Adapter", "Intel(R) Iris(R) Xe Graphics"]), "");

  // Preferred short hardware-based prefixes
  const macM1 = generateTunnelSubdomainPrefix({
    hostname: "tonglideMacBook-Air.local",
    platform: "darwin",
    cpus: [{ model: "Apple M1" }],
    gpuNames: [],
    randomSuffix: "a3f2",
  });
  assert.equal(macM1, "mcp-m1-a3f2");
  assert.match(macM1, validDnsLabelRe);

  const win4060 = generateTunnelSubdomainPrefix({
    hostname: "DESKTOP-9F8A7B6C",
    platform: "win32",
    cpus: [{ model: "Intel(R) Core(TM) i7-13700H" }],
    gpuNames: ["Intel(R) UHD Graphics", "NVIDIA GeForce RTX 4060 Laptop GPU"],
    randomSuffix: "k9c1",
  });
  assert.equal(win4060, "mcp-4060-k9c1");
  assert.match(win4060, validDnsLabelRe);

  const winCpuFallback = generateTunnelSubdomainPrefix({
    hostname: "DESKTOP-9F8A7B6C",
    platform: "win32",
    cpus: [{ model: "Intel(R) Core(TM) i7-13700H" }],
    gpuNames: ["Intel(R) UHD Graphics"],
    randomSuffix: "8b2d",
  });
  assert.equal(winCpuFallback, "mcp-i7-8b2d");

  const linuxRyzen = generateTunnelSubdomainPrefix({
    hostname: "ubuntu",
    platform: "linux",
    cpus: [{ model: "AMD Ryzen 7 7840HS" }],
    gpuNames: [],
    randomSuffix: "4d8e",
  });
  assert.equal(linuxRyzen, "mcp-ryzen-4d8e");

  assert.equal(
    extractHardwareTag({
      platform: "linux",
      cpus: [{ model: "QEMU Virtual CPU version 2.5+" }],
      gpuNames: [],
      detectGpu: false,
    }),
    ""
  );
  assert.deepEqual(detectLocalGpuNames({ platform: "freebsd", useCache: false }), []);
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "DESKTOP-9F8A7B6C",
      platform: "win32",
      cpus: [{ model: "Unknown Virtual CPU" }],
      detectGpu: false,
      randomSuffix: "q7m2",
    }),
    "mcp-win-q7m2"
  );

  // 2. Noisy/default/Chinese/symbol hostnames reject cleanly and fall back to platform when hardware unavailable
  for (const noisyHost of [
    "",
    "   ",
    "localhost",
    "localhost.localdomain",
    "mcp",
    "DESKTOP-9F8A7B6C",
    "LAPTOP-AB12CD34",
    "tonglideMacBook-Air.local",
    "MacBook-Pro.local",
    "同力的主力电脑",
    "张三的电脑1",
    "我的主力机a2",
    "___---!!!@@@$$$",
    "🔥🔥🔥",
    "ubuntu",
    "ip-172-31-10-5",
    "iZ2ze8a9b0cZ",
    "9f8a7b6c5d4e",
  ]) {
    assert.equal(extractCleanHostnameSlug(noisyHost), "", `expected noisy hostname to be rejected: ${noisyHost}`);
  }

  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "tonglideMacBook-Air.local",
      platform: "darwin",
      cpus: [],
      gpuNames: [],
      randomSuffix: "7b2e",
    }),
    "mcp-mac-7b2e"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "DESKTOP-9F8A7B6C",
      platform: "win32",
      cpus: [],
      gpuNames: [],
      randomSuffix: "9x4q",
    }),
    "mcp-win-9x4q"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "同力的主力电脑",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "3p9x",
    }),
    "mcp-linux-3p9x"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "",
      platform: "",
      cpus: [],
      gpuNames: [],
      randomSuffix: "9j0k",
    }),
    "mcp-9j0k"
  );

  // 3. Meaningful custom hostnames are cleaned (accents, symbols, leading mcp- dedupe) and truncated <=32 cleanly
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "mcp-office-box",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "4d8e",
    }),
    "mcp-office-box-4d8e"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "---Café---München___Lab---",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "ab12",
    }),
    "mcp-cafe-munchen-lab-ab12"
  );

  const overlong = generateTunnelSubdomainPrefix({
    hostname: "engineering-workstation-0123456789-shenzhen-office.local",
    platform: "linux",
    cpus: [],
    gpuNames: [],
    randomSuffix: "a7f2",
  });
  assert.ok(overlong.length <= 32, `expected <=32 chars, got ${overlong.length}: ${overlong}`);
  assert.match(overlong, validDnsLabelRe);
  assert.ok(!overlong.includes("--"), `unexpected double hyphen: ${overlong}`);
  assert.ok(overlong.endsWith("-a7f2"), `random suffix must be preserved: ${overlong}`);

  // Truncation boundary landing right on a hyphen must strip the trailing hyphen cleanly
  const hyphenBoundary = generateTunnelSubdomainPrefix({
    hostname: "abcdefghijklmnopqrstuv-wxyz-0123456",
    platform: "win32",
    cpus: [],
    gpuNames: [],
    randomSuffix: "a7f2",
  });
  assert.equal(hyphenBoundary, "mcp-abcdefghijklmnopqrstuv-a7f2");
  assert.ok(hyphenBoundary.length <= 32);
  assert.ok(!hyphenBoundary.includes("--"));
  assert.ok(!hyphenBoundary.endsWith("-"));

  // 4. Manual prefix sanitization enforces <=32 chars, lowercase, [a-z0-9-], collapsed/trimmed hyphens
  assert.equal(sanitizeDnsLabel(`${"a".repeat(31)}-tail`, 32), "a".repeat(31));
  assert.equal(sanitizeTunnelSubdomainPrefix(""), "");
  assert.equal(sanitizeTunnelSubdomainPrefix("  ---My_Dev..Box---2026!!!  "), "my-dev-box-2026");
  assert.equal(sanitizeTunnelSubdomainPrefix("我的电脑🔥"), "");
  const manualLong = sanitizeCfAuthPrefixInput(`Dev_Team--${"x".repeat(30)}-end`);
  assert.ok(manualLong.length <= 32);
  assert.match(manualLong, validDnsLabelRe);
  assert.ok(!manualLong.endsWith("-"));
  assert.ok(!manualLong.includes("--"));

  // 5. Multi-device collision avoidance: repeated calls on identical hardware/hostname generate distinct suffixes
  const samples = new Set();
  for (let i = 0; i < 20; i += 1) {
    const p = generateTunnelSubdomainPrefix({
      hostname: "MacBook-Pro.local",
      platform: "darwin",
      cpus: [{ model: "Apple M3" }],
      gpuNames: [],
    });
    assert.ok(p.length <= 32);
    assert.match(p, validDnsLabelRe);
    assert.ok(p.startsWith("mcp-m3-"));
    assert.ok(!p.includes("--"));
    samples.add(p);
  }
  assert.ok(samples.size >= 18, `expected mostly unique prefixes, got ${samples.size}/20`);
});

test("RuntimeManager uses conflict-safe default CF prefix, validates manual input <=32, and preserves saved custom domains", async (t) => {
  const dir = await temporary(t);
  const freshDataDir = path.join(dir, "fresh");
  const legacyDataDir = path.join(dir, "legacy");
  await mkdir(freshDataDir, { recursive: true });
  await mkdir(legacyDataDir, { recursive: true });

  const validDnsLabelRe = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

  // 1. Fresh instance generates a stable, non-bare-mcp default prefix <=32 chars
  const freshMgr = new RuntimeManager(root, { dataDir: freshDataDir });
  t.after(() => freshMgr.dispose());
  const snap1 = freshMgr.getSnapshot();
  const snap2 = freshMgr.getSnapshot();
  assert.notEqual(snap1.settings.cfAuthPrefix, "mcp");
  assert.ok(snap1.settings.cfAuthPrefix.startsWith("mcp-"));
  assert.ok(snap1.settings.cfAuthPrefix.length <= 32);
  assert.match(snap1.settings.cfAuthPrefix, validDnsLabelRe);
  assert.equal(snap1.settings.cfAuthPrefix, snap2.settings.cfAuthPrefix);
  assert.equal(snap1.settings.defaultCfAuthPrefix, snap2.settings.defaultCfAuthPrefix);
  assert.equal(snap1.settings.cfAuthPrefixMaxLength, 32);

  // 2. First Cloudflare zone resolution binds <generated-prefix>.<zone>, not bare mcp.<zone>
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let mockZone = { id: "zone-1", name: "example.com" };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ result: { name: mockZone.name } }),
  });
  freshMgr.readCloudflareCertMeta = () => ({
    zoneID: mockZone.id,
    accountID: "acct-1",
    apiToken: "tok-1",
  });

  const resolved = await freshMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(resolved.zoneName, "example.com");
  assert.equal(resolved.hostname, `${snap1.settings.cfAuthPrefix}.example.com`);
  assert.notEqual(resolved.hostname, "mcp.example.com");

  // 3. Manual custom prefix input is sanitized, truncated <=32 without trailing hyphen, and rejects all-invalid input
  freshMgr.saveSettings({ cfAuthPrefix: "  My_Office--Node!!  " });
  assert.equal(freshMgr.settings.cfAuthPrefix, "my-office-node");
  assert.equal(freshMgr.settings.cfAuthHostname, "my-office-node.example.com");

  freshMgr.saveSettings({ cfAuthPrefix: `${"a".repeat(31)}-overflow-suffix` });
  assert.equal(freshMgr.settings.cfAuthPrefix, "a".repeat(31));
  assert.equal(freshMgr.settings.cfAuthHostname, `${"a".repeat(31)}.example.com`);

  assert.throws(
    () => freshMgr.saveSettings({ cfAuthPrefix: "我的中文电脑!!!" }),
    /32/
  );
  // Explicit empty string still allows binding root zone domain
  freshMgr.saveSettings({ cfAuthPrefix: "" });
  assert.equal(freshMgr.settings.cfAuthPrefix, "");
  assert.equal(freshMgr.settings.cfAuthHostname, "example.com");

  // 4. Randomizing prefix updates cfAuthPrefix and synced cfAuthHostname cleanly
  const beforeRand = freshMgr.settings.cfAuthPrefix;
  freshMgr.saveSettings({ randomizeCfAuthPrefix: true });
  const afterRand = freshMgr.settings.cfAuthPrefix;
  assert.notEqual(afterRand, beforeRand);
  assert.ok(afterRand.length <= 32);
  assert.match(afterRand, validDnsLabelRe);
  assert.equal(freshMgr.settings.cfAuthHostname, `${afterRand}.example.com`);

  // 5. Resetting settings generates a fresh conflict-safe default prefix (never bare "mcp")
  const resetSnap = freshMgr.resetSettingsToDefaults();
  assert.notEqual(resetSnap.settings.cfAuthPrefix, "mcp");
  assert.ok(resetSnap.settings.cfAuthPrefix.startsWith("mcp-"));
  assert.ok(resetSnap.settings.cfAuthPrefix.length <= 32);
  assert.match(resetSnap.settings.cfAuthPrefix, validDnsLabelRe);

  // 6. Backward compatibility: pre-existing saved custom hostname/prefix (including legacy mcp.<zone>) is never overwritten
  const legacyArtifactDir = path.join(legacyDataDir, ".mcp-artifacts");
  await mkdir(legacyArtifactDir, { recursive: true });
  await writeFile(
    path.join(legacyArtifactDir, "desktop-settings.json"),
    JSON.stringify(
      {
        cfAuthHostname: "my-custom.example.com",
        cfAuthZoneName: "example.com",
        cfAuthZoneId: "zone-1",
        cfAuthPrefix: "my-custom",
      },
      null,
      2
    ),
    "utf8"
  );

  const legacyMgr = new RuntimeManager(root, { dataDir: legacyDataDir });
  t.after(() => legacyMgr.dispose());
  assert.equal(legacyMgr.settings.cfAuthHostname, "my-custom.example.com");
  assert.equal(legacyMgr.settings.cfAuthPrefix, "my-custom");
  assert.equal(legacyMgr.getSnapshot().settings.cfAuthPrefix, "my-custom");

  // Re-authorizing the same zone must keep user's saved custom hostname intact
  legacyMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-1",
    accountID: "acct-1",
    apiToken: "tok-1",
  });
  const sameZoneRes = await legacyMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(sameZoneRes.hostname, "my-custom.example.com");
  assert.equal(legacyMgr.settings.cfAuthHostname, "my-custom.example.com");

  // Switching to a brand-new zone composes with the user's saved prefix
  mockZone = { id: "zone-2", name: "other-zone.org" };
  legacyMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-2",
    accountID: "acct-1",
    apiToken: "tok-2",
  });
  const newZoneRes = await legacyMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(newZoneRes.hostname, "my-custom.other-zone.org");

  // Legacy bare mcp.<zone> saved by an existing user is also preserved without forced overwrite
  const legacyMcpDir = path.join(dir, "legacy-mcp");
  const legacyMcpArtifactDir = path.join(legacyMcpDir, ".mcp-artifacts");
  await mkdir(legacyMcpArtifactDir, { recursive: true });
  await writeFile(
    path.join(legacyMcpArtifactDir, "desktop-settings.json"),
    JSON.stringify(
      {
        cfAuthHostname: "mcp.example.com",
        cfAuthZoneName: "example.com",
        cfAuthZoneId: "zone-1",
        cfAuthPrefix: "mcp",
      },
      null,
      2
    ),
    "utf8"
  );
  const legacyMcpMgr = new RuntimeManager(root, { dataDir: legacyMcpDir });
  t.after(() => legacyMcpMgr.dispose());
  assert.equal(legacyMcpMgr.settings.cfAuthHostname, "mcp.example.com");
  assert.equal(legacyMcpMgr.settings.cfAuthPrefix, "mcp");
  mockZone = { id: "zone-1", name: "example.com" };
  legacyMcpMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-1",
    accountID: "acct-1",
    apiToken: "tok-1",
  });
  const legacyMcpRes = await legacyMcpMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(legacyMcpRes.hostname, "mcp.example.com");
  assert.equal(legacyMcpMgr.settings.cfAuthHostname, "mcp.example.com");
});

test("buildAgentApiEnv strips inherited ANTIGRAVITY_* vars and injects target hub credentials", t => {
  const prev = {
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    antigravity_extra: process.env.antigravity_extra,
  };
  process.env.ANTIGRAVITY_CONVERSATION_ID = "stale-session-id";
  process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:9999";
  process.env.ANTIGRAVITY_CSRF_TOKEN = "stale-csrf";
  process.env.antigravity_extra = "should-be-removed";
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const env = buildAgentApiEnv({ httpPort: 41234, csrfToken: "fresh-csrf-token" });
  assert.equal(env.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:41234");
  assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, "fresh-csrf-token");
  assert.equal(env.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(env.antigravity_extra, undefined);
  assert.equal(process.env.ANTIGRAVITY_CONVERSATION_ID, "stale-session-id");
});

test("Antigravity existing-session push prefers agentapi, redacts CSRF, and falls back to agy CLI with pid tracking", async t => {
  const dir = await temporary(t);
  const brainDir = path.join(dir, "brain");
  const sessionId = randomUUID();
  const prevParentSession = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.ANTIGRAVITY_CONVERSATION_ID = "caller-session-should-not-leak";
  t.after(() => {
    if (prevParentSession === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevParentSession;
  });

  const agentApiCalls = [];
  const spawnCalls = [];
  let failAgentApi = false;

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "agy_mock",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54321, csrfToken: "secret-csrf-xyz" }),
    brainDir,
    execAgentApi: async (file, args, opts) => {
      agentApiCalls.push({ file, args, env: opts.env });
      if (failAgentApi) throw new Error("daemon rejected request");
      return { stdout: "Delivered ok token=secret-csrf-xyz", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      if (opts.taskId && opts.store) {
        opts.store.updateTask(opts.taskId, { pid: process.pid, status: "working" });
      }
      return { pid: process.pid };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  const first = await hub.dispatchTask({
    target: sessionId,
    prompt: "check existing session push",
    title: "Cross-session check",
  });
  assert.equal(first.delivery, "push");
  assert.equal(first.transport, "agentapi");
  assert.equal(first.foregroundVisible, true);
  assert.equal(first.task.sessionId, sessionId);
  assert.equal(first.task.remoteStopSupported, false);
  assert.equal(agentApiCalls.length, 1);
  assert.equal(spawnCalls.length, 0);
  assert.deepEqual(agentApiCalls[0].args.slice(0, 5), [
    "agentapi",
    "send-message",
    "--title=Cross-session check",
    "--as-user",
    sessionId,
  ]);
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:54321");
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_CSRF_TOKEN, "secret-csrf-xyz");
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_CONVERSATION_ID, undefined);

  const directPush = await adapter.pushMessage({
    targetId: sessionId,
    title: "Direct",
    message: "hello",
  });
  assert.equal(directPush.transport, "agentapi");
  assert.ok(!directPush.output.includes("secret-csrf-xyz"));
  assert.ok(directPush.output.includes("[REDACTED]"));

  failAgentApi = true;
  const fallback = await hub.dispatchTask({
    target: sessionId,
    prompt: "fallback via agy cli",
    model: "gemini-test-model",
  });
  assert.equal(fallback.delivery, "push");
  assert.equal(spawnCalls.length, 1);
  assert.ok(spawnCalls[0].args.includes("--conversation"));
  assert.ok(spawnCalls[0].args.includes(sessionId));
  assert.ok(spawnCalls[0].args.includes("--model"));
  assert.ok(spawnCalls[0].args.includes("gemini-test-model"));
  assert.equal(spawnCalls[0].taskId, fallback.task.taskId);
  assert.equal(fallback.task.remoteStopSupported, true);
  assert.equal(hub.store.getTask(fallback.task.taskId).pid, process.pid);

  const inspectedFallback = await hub.getOrUpdateResult({ task_id: fallback.task.taskId });
  assert.equal(inspectedFallback.task.status, "working");
  assert.match(inspectedFallback.task.statusMessage, /agy CLI is running/i);
});

test("Antigravity existing-session baseline prevents stale old-reply completion and handles same-text & input_required resumes", async t => {
  const dir = await temporary(t);
  const brainDir = path.join(dir, "brain");
  const sessionId = randomUUID();
  const transcriptPath = path.join(brainDir, sessionId, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(transcriptPath), { recursive: true });

  const writeTranscript = async (entries, mtimeMs) => {
    const body = entries.map(e => JSON.stringify(e)).join("\n") + "\n";
    await writeFile(transcriptPath, body, "utf8");
    const ts = new Date(mtimeMs);
    await utimes(transcriptPath, ts, ts);
  };

  const t0 = 1_770_000_000_000;
  let fakeNow = t0;
  let metadataStdout = JSON.stringify({ running: false });

  const entries = [
    { type: "USER_INPUT", content: "previous prompt", timestamp: new Date(t0 - 300_000).toISOString() },
    { type: "PLANNER_RESPONSE", status: "DONE", content: "old completed reply", timestamp: new Date(t0 - 240_000).toISOString() },
  ];
  await writeTranscript(entries, t0 - 240_000);

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54322, csrfToken: "csrf-baseline" }),
    brainDir,
    now: () => fakeNow,
    execAgentApi: async (_file, args) => {
      if (args[1] === "get-conversation-metadata") {
        return { stdout: metadataStdout, stderr: "" };
      }
      return { stdout: "sent", stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  const job1 = await hub.dispatchTask({ target: sessionId, prompt: "turn 2 prompt" });
  const task1Stored = hub.store.getTask(job1.task.taskId);
  assert.equal(task1Stored.baselineLineCount, 2);
  assert.equal(task1Stored.baselineSummary, "old completed reply");

  // 1. Transcript untouched (> 180s old): must NOT misclassify stale reply as completed.
  fakeNow = t0 + 10_000;
  let poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");
  assert.match(poll1.task.statusMessage, /Waiting for Antigravity session/i);

  // 2. Only USER_INPUT appended and > 180s elapsed: must STILL wait, not fall back to old PLANNER_RESPONSE.
  entries.push({ type: "USER_INPUT", content: "turn 2 prompt", timestamp: new Date(t0 + 15_000).toISOString() });
  await writeTranscript(entries, t0 + 15_000);
  fakeNow = t0 + 250_000;
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");

  // 3. New PLANNER_RESPONSE written while metadata still says running: keep working until idle.
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "fresh turn 2 reply", timestamp: new Date(t0 + 255_000).toISOString() });
  await writeTranscript(entries, t0 + 255_000);
  fakeNow = t0 + 256_000;
  metadataStdout = JSON.stringify({ running: true });
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");

  metadataStdout = JSON.stringify({ running: false });
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "completed");
  assert.equal(poll1.task.result.summary, "fresh turn 2 reply");

  // 4. Same-text reply on a brand-new turn (new plannerLineIndex >= baselineLineCount) must complete.
  fakeNow = t0 + 300_000;
  const job2 = await hub.dispatchTask({ target: sessionId, prompt: "repeat previous answer" });
  entries.push({ type: "USER_INPUT", content: "repeat previous answer", timestamp: new Date(t0 + 301_000).toISOString() });
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "fresh turn 2 reply", timestamp: new Date(t0 + 302_000).toISOString() });
  await writeTranscript(entries, t0 + 302_000);
  fakeNow = t0 + 303_000;
  const poll2 = await hub.getOrUpdateResult({ task_id: job2.task.taskId });
  assert.equal(poll2.task.status, "completed");
  assert.equal(poll2.task.result.summary, "fresh turn 2 reply");

  // 5. input_required (ask_question) -> agent_notify via raw UUID refreshes baseline and waits for next turn.
  fakeNow = t0 + 400_000;
  const job3 = await hub.dispatchTask({ target: sessionId, prompt: "ask before deploy" });
  entries.push({ type: "USER_INPUT", content: "ask before deploy", timestamp: new Date(t0 + 401_000).toISOString() });
  entries.push({
    type: "PLANNER_RESPONSE",
    status: "DONE",
    content: "Confirm production deploy?",
    tool_calls: [{ id: "tc_1", name: "ask_question" }],
    timestamp: new Date(t0 + 402_000).toISOString(),
  });
  await writeTranscript(entries, t0 + 402_000);
  fakeNow = t0 + 403_000;
  let poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "input_required");

  fakeNow = t0 + 410_000;
  const resumed = await hub.notifyOrInbox({
    task_id: job3.task.taskId,
    to_agent: sessionId,
    message: "yes, proceed",
    from_agent: "reviewer",
  });
  assert.equal(resumed.delivery, "push");
  assert.equal(resumed.task.status, "working");
  assert.equal(hub.store.getTask(job3.task.taskId).baselineLineCount, entries.length);

  // Polling before new planner response must NOT bounce back to stale input_required.
  fakeNow = t0 + 415_000;
  poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "working");

  entries.push({ type: "USER_INPUT", content: "yes, proceed", timestamp: new Date(t0 + 416_000).toISOString() });
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "Deployed cleanly.", timestamp: new Date(t0 + 418_000).toISOString() });
  await writeTranscript(entries, t0 + 418_000);
  fakeNow = t0 + 419_000;
  poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "completed");
  assert.equal(poll3.task.result.summary, "Deployed cleanly.");
});

test("Antigravity dispatch prefers foreground agentapi, supports --as-user downgrade and explicit headless agy CLI", async t => {
  const dir = await temporary(t);
  const newSessionId = randomUUID();
  const existingSessionId = randomUUID();
  const apiCalls = [];
  const spawnCalls = [];
  let rejectAsUser = false;

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "agy_mock",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54329, csrfToken: "csrf-fg" }),
    brainDir: path.join(dir, "brain"),
    execAgentApi: async (_file, args) => {
      apiCalls.push(args);
      if (rejectAsUser && args.includes("--as-user")) {
        throw new Error("unknown flag: --as-user");
      }
      if (args[1] === "new-conversation") {
        return { stdout: `Created conversation ${newSessionId}`, stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  const probed = adapter.probe();
  assert.equal(probed.transport, "agentapi");
  assert.equal(probed.foregroundPush, true);
  assert.equal(probed.queueSupported, true);
  assert.ok(probed.foregroundHint.includes("agentapi"));

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  // 1. Default new dispatch uses foreground agentapi new-conversation instead of agy CLI.
  const fgCreated = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "build feature in foreground",
    title: "Foreground Build",
  });
  assert.equal(fgCreated.transport, "agentapi");
  assert.equal(fgCreated.foregroundVisible, true);
  assert.equal(fgCreated.task.sessionId, newSessionId);
  assert.equal(spawnCalls.length, 0);
  assert.equal(apiCalls[0][1], "new-conversation");

  // 2. Explicit headless: true routes to agy CLI with foregroundVisible: false.
  const headlessCreated = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "background batch check",
    headless: true,
  });
  assert.equal(headlessCreated.transport, "agy_cli");
  assert.equal(headlessCreated.foregroundVisible, false);
  assert.equal(spawnCalls.length, 1);

  // 3. Old language_server rejecting --as-user degrades gracefully to plain send-message.
  rejectAsUser = true;
  const downgraded = await hub.notifyOrInbox({
    action: "send",
    to_agent: existingSessionId,
    message: "follow-up with fallback",
    title: "Follow-up",
  });
  assert.equal(downgraded.delivery, "push");
  assert.equal(downgraded.transport, "agentapi");
  assert.equal(downgraded.foregroundVisible, true);
  const lastTwo = apiCalls.slice(-2);
  assert.ok(lastTwo[0].includes("--as-user"));
  assert.ok(!lastTwo[1].includes("--as-user"));

  // 4. Explicit as_user: false skips --as-user immediately.
  rejectAsUser = false;
  const cardOnly = await hub.notifyOrInbox({
    action: "send",
    to_agent: existingSessionId,
    message: "plain notification card",
    as_user: false,
  });
  assert.equal(cardOnly.delivery, "push");
  assert.ok(!apiCalls[apiCalls.length - 1].includes("--as-user"));
});

test("Codex adapter prefers native codex queue --resume and degrades to codex exec resume with --skip-git-repo-check", async t => {
  const dir = await temporary(t);
  const execCalls = [];
  const spawnCalls = [];
  let failQueue = false;

  const codex = createCodexAdapter({
    findBin: () => "codex.exe",
    probeQueue: () => true,
    execCli: async (bin, args, opts) => {
      execCalls.push({ bin, args, opts });
      if (failQueue) throw new Error("queue daemon unavailable");
      return { stdout: "queued ok", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  const probe = codex.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.foregroundPush, true);
  assert.equal(probe.queueSupported, true);
  assert.equal(probe.transport, "codex_queue");

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["codex", codex]]),
  });

  // 1. Dispatch includes --skip-git-repo-check for non-git Windows directories.
  const created = await hub.dispatchTask({ engine: "codex", prompt: "inspect dir", cwd: dir });
  assert.equal(created.transport, "codex_exec");
  assert.equal(created.foregroundVisible, false);
  assert.ok(spawnCalls[0].args.includes("--skip-git-repo-check"));

  // 2. Follow-up push uses codex queue --thread <id> --message <msg> --resume first.
  const queued = await hub.notifyOrInbox({
    action: "send",
    to_agent: "codex:019c0000-1111-2222-3333-444455556666",
    message: "continue step 2",
  });
  assert.equal(queued.delivery, "push");
  assert.equal(queued.transport, "codex_queue");
  assert.equal(queued.foregroundVisible, true);
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].args.slice(0, 6), [
    "queue",
    "--thread",
    "019c0000-1111-2222-3333-444455556666",
    "--message",
    "continue step 2",
    "--resume",
  ]);

  // 3. When codex queue fails, gracefully degrade to codex exec resume --skip-git-repo-check.
  failQueue = true;
  const fallback = await hub.notifyOrInbox({
    action: "send",
    to_agent: "codex:019c0000-1111-2222-3333-444455556666",
    message: "fallback step 3",
  });
  assert.equal(fallback.delivery, "push");
  assert.equal(fallback.transport, "codex_exec_resume");
  assert.equal(fallback.foregroundVisible, false);
  assert.equal(spawnCalls.length, 2);
  assert.deepEqual(spawnCalls[1].args.slice(0, 5), [
    "exec",
    "resume",
    "--skip-git-repo-check",
    "019c0000-1111-2222-3333-444455556666",
    "--json",
  ]);
});

test("OpenCode, DSH, WorkBuddy/CodeBuddy, Gemini CLI and closed-IDE adapters report accurate capabilities and push commands", async t => {
  const dir = await temporary(t);
  const fetchCalls = [];
  const spawnCalls = [];
  let opencodeOnline = true;

  const opencode = createOpenCodeAdapter({
    findBin: () => "opencode",
    probeServer: async () => (opencodeOnline ? "http://127.0.0.1:4096" : ""),
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
      if (url.endsWith("/session") && init?.method === "POST") {
        return { ok: true, json: async () => ({ id: "ses_live_01" }), text: async () => "" };
      }
      return { ok: true, json: async () => ({ ok: true }), text: async () => "{\"ok\":true}" };
    },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "opencode", ...opts });
      return { pid: process.pid };
    },
  });

  await opencode.refreshProbe();
  const ocOnlineProbe = opencode.probe();
  assert.equal(ocOnlineProbe.foregroundPush, true);
  assert.equal(ocOnlineProbe.queueSupported, true);
  assert.equal(ocOnlineProbe.transport, "opencode_http");

  const ocPushLive = await opencode.pushMessage({ targetId: "ses_live_01", message: "hello live opencode", cwd: dir });
  assert.equal(ocPushLive.transport, "opencode_http");
  assert.equal(ocPushLive.foregroundVisible, true);
  assert.equal(fetchCalls[0].url, "http://127.0.0.1:4096/session/ses_live_01/message");

  opencodeOnline = false;
  await opencode.refreshProbe();
  assert.equal(opencode.probe().foregroundPush, false);
  assert.equal(opencode.probe().transport, "opencode_cli");
  const ocPushCli = await opencode.pushMessage({ targetId: "ses_live_01", message: "fallback cli", cwd: dir });
  assert.equal(ocPushCli.transport, "opencode_cli");
  assert.equal(ocPushCli.foregroundVisible, false);
  assert.deepEqual(spawnCalls[0].args, ["run", "--session", "ses_live_01", "--format", "json", "fallback cli"]);

  const dsh = createDshAdapter({
    findBin: () => "dsh.cmd",
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "dsh", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(dsh.probe().supportsPush, true);
  assert.equal(dsh.probe().foregroundPush, false);
  const dshPush = await dsh.pushMessage({ targetId: "dsh-sess-1", message: "continue dsh", cwd: dir });
  assert.equal(dshPush.transport, "dsh_cli");
  assert.equal(dshPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[1].args, ["--profile", "headless", "--session-id", "dsh-sess-1", "--json", "continue dsh"]);

  const workbuddy = createWorkBuddyAdapter({
    findBin: () => "codebuddy.exe",
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "workbuddy", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(workbuddy.probe().supportsPush, true);
  assert.equal(workbuddy.probe().foregroundPush, false);
  const wbPush = await workbuddy.pushMessage({ targetId: "cb-sess-9", message: "resume buddy", cwd: dir });
  assert.equal(wbPush.transport, "codebuddy_cli");
  assert.equal(wbPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[2].args, ["-p", "--resume", "cb-sess-9", "--output-format", "stream-json", "resume buddy"]);

  const gemini = createGeminiCliAdapter({
    findBin: () => "gemini",
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "gemini", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(gemini.supportsPush, true);
  assert.equal(gemini.probe().supportsPush, true);
  const gemPush = await gemini.pushMessage({ targetId: "gem-sess-7", message: "continue gemini", cwd: dir });
  assert.equal(gemPush.transport, "gemini_cli");
  assert.equal(gemPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[3].args, ["--resume", "gem-sess-7", "-p", "continue gemini", "--output-format", "json"]);

  const noCuaClient = { async callTool() { return { content: [{ type: "text", text: JSON.stringify({ windows: [] }) }] }; } };
  const isolatedAdapters = [
    createDesktopIdeAdapter({ engine: "cursor", label: "Cursor", dataDir: path.join(dir, ".cursor"), findCli: () => "", findBundled: () => "", cuaClient: noCuaClient }),
    createDesktopIdeAdapter({ engine: "windsurf", label: "Windsurf", dataDir: path.join(dir, ".windsurf"), findCli: () => "", findBundled: () => "", cuaClient: noCuaClient }),
    createZCodeAdapter({ findBin: () => "", cuaClient: noCuaClient }),
  ];
  for (const adapter of isolatedAdapters) {
    const p = adapter.probe();
    assert.equal(p.foregroundPush, false);
    assert.equal(p.supportsPush, false);
    assert.equal(p.windowDetected, false);
    assert.equal(p.transport, "inbox");
  }
});

test("AgentHub lists multi-engine sessions, routes <engine>:<sessionId> follow-ups, and emits live UI SSE change events", async t => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const codexSessionId = "019c9999-aaaa-bbbb-cccc-ddddeeeeffff";
  const codexFile = path.join(homeDir, ".codex", "sessions", "2026", "12", "09", `rollout-2026-12-09-${codexSessionId}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  await writeFile(
    codexFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexSessionId, cwd: dir } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check multi-engine session" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ready for follow-up" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const pushed = [];
  const codex = createCodexAdapter({
    findBin: () => "codex.exe",
    probeQueue: () => true,
    execCli: async (_bin, args) => {
      pushed.push(args);
      return { stdout: "queued", stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([["codex", codex]]),
  });

  const config = createRuntimeConfig({
    env: {
      LOCAL_MCP_ARTIFACT_DIR: path.join(dir, "artifacts"),
      ALLOWED_ROOTS: dir,
      ALLOW_AGENTS: "true",
    },
  });
  const sessionCtl = createSessionController({ config, agentHub: hub, homeDir });
  t.after(() => sessionCtl.close());

  const uiEvents = [];
  sessionCtl.events.on("change", (ev) => uiEvents.push(ev));

  const listed = await hub.listAgents({ include_sessions: true, limit: 10 });
  assert.ok(listed.discoveredSessions.some((s) => s.engine === "codex" && s.sessionId === codexSessionId && s.foregroundPush === true));

  const dispatched = await hub.dispatchTask({
    target: `codex:${codexSessionId}`,
    prompt: "next instruction via engine:sessionId",
  });
  assert.equal(dispatched.delivery, "push");
  assert.equal(dispatched.transport, "codex_queue");
  assert.equal(dispatched.foregroundVisible, true);
  assert.equal(pushed.length, 1);

  const notified = await hub.notifyOrInbox({
    action: "send",
    engine: "codex",
    to_agent: codexSessionId,
    message: "explicit engine + sessionId notify",
  });
  assert.equal(notified.delivery, "push");
  assert.equal(notified.transport, "codex_queue");
  assert.equal(pushed.length, 2);

  assert.ok(uiEvents.some((ev) => ev.type === "session_dispatched" && ev.engine === "codex"));
  assert.ok(uiEvents.some((ev) => ev.type === "session_notified" && ev.engine === "codex"));
});

test("Dynamic localmcp-mesh skill avoids hardcoded tool lists, embeds absolute path, supports all 8 subcommands, and redacts secret-key", async t => {
  const home = await temporary(t);
  const { autoSyncMesh, buildMeshSkillFiles, MESH_MANAGED_MARKER } = await import("../src/core/mesh.js");

  const syncRes = autoSyncMesh("", home, new Set(["codex"]), "zh");
  assert.equal(syncRes.ok, true);
  const skillDir = path.join(home, ".agents", "skills", "localmcp-mesh");
  const skillMd = await readFile(path.join(skillDir, "SKILL.md"), "utf8");
  const meshScriptPath = path.join(skillDir, "mesh.mjs");
  const meshScript = await readFile(meshScriptPath, "utf8");

  assert.ok(skillMd.includes(MESH_MANAGED_MARKER));
  assert.ok(skillMd.includes("foregroundPush"));
  assert.ok(skillMd.includes("queueSupported"));
  assert.ok(skillMd.includes(path.join(syncRes.primarySkillPath, "mesh.mjs")));
  assert.ok(!/Codex、Claude Code、Antigravity/.test(skillMd));
  assert.ok(!meshScript.includes("2026-07-28"));

  const enFiles = buildMeshSkillFiles("en", { skillDir: syncRes.primarySkillPath });
  const jaFiles = buildMeshSkillFiles("ja", { skillDir: syncRes.primarySkillPath });
  assert.ok(enFiles["SKILL.md"].includes("Introspect First"));
  assert.ok(jaFiles["SKILL.md"].includes("動的検出"));

  // Start a local mock MCP endpoint to verify all 8 mesh.mjs CLI subcommands and secret redaction.
  const secretKey = "super-secret-mesh-token-999";
  const recordedCalls = [];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const headerKey = req.headers["x-secret-key"] || "";
      recordedCalls.push({
        url: req.url,
        headerKey,
        method: body.method,
        name: body.params?.name,
        args: body.params?.arguments,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              ok: true,
              echoedTool: body.params?.name,
              echoedArgs: body.params?.arguments,
              leakedCandidate: `url=http://127.0.0.1/?secret-key=${secretKey}`,
            },
          },
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const runMesh = async (...cliArgs) => {
    const { stdout } = await execFileAsync(process.execPath, [meshScriptPath, ...cliArgs], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: {
        ...process.env,
        LOCALMCP_URL: `http://127.0.0.1:${port}/mcp?secret-key=${secretKey}`,
      },
    });
    assert.ok(!stdout.includes(secretKey), "mesh.mjs stdout must never leak secret-key");
    return JSON.parse(stdout);
  };

  await runMesh("list", "--engine", "codex", "--limit", "5");
  await runMesh("send", "codex:sid-1", "hello", "--title", "Ping", "--cwd", home, "--from", "lead", "--no-as-user");
  await runMesh("dispatch", "antigravity", "run task", "--engine", "antigravity", "--cwd", home, "--title", "Build", "--wait", "3", "--from", "lead");
  await runMesh("result", "task-123", "--cursor", "40");
  await runMesh("cancel", "task-123", "user cancelled");
  await runMesh("register", "worker-1", "--engine", "codex", "--target-id", "sid-1", "--mode", "push", "--workspace", home, "--role", "dev");
  await runMesh("notify", "worker-1", "sync now", "--from", "lead", "--title", "Sync", "--task-id", "task-123");
  await runMesh("inbox", "worker-1", "--all");

  assert.equal(recordedCalls.length, 8);
  assert.ok(recordedCalls.every((c) => c.headerKey === secretKey && !c.url.includes("secret-key")));
  assert.deepEqual(recordedCalls[0].args, { include_sessions: true, engine: "codex", limit: 5 });
  assert.deepEqual(recordedCalls[1].args, {
    action: "send",
    to_agent: "codex:sid-1",
    message: "hello",
    as_user: false,
    title: "Ping",
    cwd: home,
    from_agent: "lead",
  });
  assert.deepEqual(recordedCalls[2].args, {
    target: "antigravity",
    prompt: "run task",
    engine: "antigravity",
    cwd: home,
    title: "Build",
    wait_seconds: 3,
    from_agent: "lead",
  });
  assert.deepEqual(recordedCalls[3].args, { task_id: "task-123", action: "get", output_cursor: 40 });
  assert.deepEqual(recordedCalls[4].args, { task_id: "task-123", action: "cancel", message: "user cancelled" });
  assert.deepEqual(recordedCalls[5].args, {
    agent_id: "worker-1",
    engine: "codex",
    target_id: "sid-1",
    delivery_mode: "push",
    workspace: home,
    role: "dev",
  });
  assert.deepEqual(recordedCalls[6].args, {
    action: "send",
    to_agent: "worker-1",
    message: "sync now",
    from_agent: "lead",
    title: "Sync",
    task_id: "task-123",
  });
  assert.deepEqual(recordedCalls[7].args, { action: "inbox", from_agent: "worker-1", include_read: true });

  // Auto-discover desktop quick-session.env without LOCALMCP_URL
  const fakeDataRoot =
    process.platform === "win32"
      ? path.join(home, "AppData", "Roaming", "local-mcp", ".mcp-artifacts")
      : process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "local-mcp", ".mcp-artifacts")
      : path.join(home, ".config", "local-mcp", ".mcp-artifacts");
  await mkdir(fakeDataRoot, { recursive: true });
  await writeFile(
    path.join(fakeDataRoot, "quick-session.env"),
    `PORT=${port}\nHOST=127.0.0.1\nMCP_PATH=/mcp\nCONNECTION_MODE=tunnel\nSECRET_KEY="${secretKey}"\n`,
    "utf8"
  );
  const { stdout: autoDiscoveredStdout } = await execFileAsync(process.execPath, [meshScriptPath, "list", "--limit", "1"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      LOCALMCP_URL: "",
      LOCALMCP_SECRET_KEY: "",
    },
  });
  assert.ok(!autoDiscoveredStdout.includes(secretKey));
  assert.equal(JSON.parse(autoDiscoveredStdout).echoedTool, "agent_list");
});

test("L2 bundled desktop runtime discovery and ZCode .cjs execution work without standalone PATH CLIs", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const localAppData = path.join(home, "AppData", "Local");
  const appData = path.join(home, "AppData", "Roaming");
  const progFiles = path.join(dir, "ProgramFiles");

  const winCodex = path.join(progFiles, "WindowsApps", "OpenAI.Codex_26.1201.5006.0_x64__test", "app", "resources", "codex.exe");
  const winClaude = path.join(appData, "Claude", "claude-code", "2.1.0", "claude.exe");
  const zcodeShim = path.join(home, ".zcode", "cli-shim", "entry.cjs");
  const winDsh = path.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd");
  for (const f of [winCodex, winClaude, winDsh]) {
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, "stub");
  }
  const zcodeLog = path.join(dir, "zcode-calls.jsonl");
  await mkdir(path.dirname(zcodeShim), { recursive: true });
  await writeFile(zcodeShim, [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(zcodeLog)}, JSON.stringify(args) + '\\n');`,
    "if (args.includes('--resume')) { console.log(JSON.stringify({ sessionId: 'sess_z2', result: 'zcode resumed: ' + args[args.length - 1] })); }",
    "else { console.log(JSON.stringify({ sessionId: 'sess_z1', result: 'zcode ok: ' + args[args.length - 1] })); }",
  ].join("\n"));

  const fakeEnv = { LOCALAPPDATA: localAppData, APPDATA: appData, ProgramFiles: progFiles };
  assert.ok(findBundledCodexCandidates({ platform: "win32", home, env: fakeEnv }).includes(winCodex));
  assert.ok(findBundledClaudeCandidates({ platform: "win32", home, env: fakeEnv }).includes(winClaude));
  assert.ok(findBundledZCodeCandidates({ platform: "win32", home, env: fakeEnv }).includes(zcodeShim));
  assert.ok(findBundledDshCandidates({ platform: "win32", home, env: fakeEnv }).includes(winDsh));

  const zcode = createZCodeAdapter({ findBin: () => zcodeShim });
  const probed = zcode.probe();
  assert.equal(probed.bundledBin, true);
  assert.equal(probed.available, true);
  assert.equal(probed.supportsPush, true);
  assert.equal(probed.transport, "zcode_cli");

  const hub = createAgentHub({ baseDir: path.join(dir, "hub"), defaultCwd: dir, providers: new Map([["zcode", zcode]]) });
  const dispatched = await hub.dispatchTask({ engine: "zcode", prompt: "inspect project", wait_seconds: 5 });
  assert.equal(dispatched.transport, "zcode_cli");
  assert.equal(dispatched.task.status, "completed");
  assert.equal(dispatched.task.sessionId, "sess_z1");
  assert.equal(dispatched.task.result.summary, "zcode ok: inspect project");

  const pushed = await hub.notifyOrInbox({ action: "send", to_agent: "zcode:sess_z1", message: "step 2" });
  assert.equal(pushed.delivery, "push");
  assert.equal(pushed.transport, "zcode_cli");

  let callLines = [];
  for (let i = 0; i < 40; i += 1) {
    try {
      const raw = await readFile(zcodeLog, "utf8");
      callLines = raw.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      if (callLines.length >= 2) break;
    } catch {}
    await delay(50);
  }
  assert.equal(callLines.length, 2);
  assert.ok(callLines[1].includes("--resume"));
  assert.ok(callLines[1].includes("sess_z1"));
  assert.ok(callLines[1].includes("step 2"));
  await delay(150);
});

test("L3 CUA foreground injection locates chat input, escalates background_unavailable, and routes closed desktop windows", async t => {
  const dir = await temporary(t);
  const calls = [];
  let clipboardText = "old-clip";

  const mockCuaClient = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 101, pid: 4001, app_name: "Cursor", title: "Cursor - repo", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 202, pid: 4002, app_name: "WorkBuddy", title: "WorkBuddy Chat", bounds: { x: 0, y: 0, width: 1000, height: 750 }, is_on_screen: true, minimized: false, z_index: 3 },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ui_tree_revision: 7,
            elements: [
              { element_token: "s00000001:1", role: "Edit", name: "Search files", frame: { x: 100, y: 40, width: 300, height: 28 } },
              { element_token: "s00000001:2", role: "TextArea", name: "Ask anything", frame: { x: 750, y: 690, width: 380, height: 64 } },
              { element_token: "s00000001:3", role: "Button", name: "Send", frame: { x: 1140, y: 710, width: 40, height: 32 } },
            ],
          },
        };
      }
      if (name === "clipboard_read") return { structuredContent: { text: clipboardText } };
      if (name === "clipboard_write") {
        clipboardText = args.text;
        return { structuredContent: { ok: true } };
      }
      if ((name === "click" || name === "hotkey" || name === "type_text" || name === "press_key") && args.delivery_mode === "background") {
        return { isError: true, content: [{ type: "text", text: "background_unavailable: Electron target drops background events" }] };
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
    cuaClient: mockCuaClient,
  });
  const workbuddy = createWorkBuddyAdapter({
    findBin: () => "",
    cuaClient: mockCuaClient,
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["cursor", cursor], ["workbuddy", workbuddy]]),
  });

  const listed = await hub.listAgents({ include_sessions: false });
  const cursorMeta = listed.engines.find((e) => e.engine === "cursor");
  const wbMeta = listed.engines.find((e) => e.engine === "workbuddy");
  assert.equal(cursorMeta.windowDetected, true);
  assert.equal(cursorMeta.foregroundPush, true);
  assert.equal(cursorMeta.transport, "cua_ui");
  assert.equal(wbMeta.windowDetected, true);
  assert.equal(wbMeta.foregroundPush, true);

  const pushedCursor = await hub.notifyOrInbox({
    action: "send",
    to_agent: "cursor",
    message: "请检查当前报错并修复",
    title: "UI Check",
  });
  assert.equal(pushedCursor.delivery, "push");
  assert.equal(pushedCursor.transport, "cua_ui");
  assert.equal(pushedCursor.foregroundVisible, true);
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:2" && c.args.delivery_mode === "background"));
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:2" && c.args.delivery_mode === "foreground"));
  assert.ok(calls.some((c) => c.name === "clipboard_write" && c.args.text === "请检查当前报错并修复"));
  assert.ok(calls.some((c) => c.name === "hotkey" && c.args.delivery_mode === "foreground"));
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:3" && c.args.delivery_mode === "foreground"));

  const wbDispatched = await hub.dispatchTask({ engine: "workbuddy", prompt: "hello workbuddy" });
  assert.equal(wbDispatched.transport, "cua_ui");
  assert.equal(wbDispatched.foregroundVisible, true);
  assert.equal(wbDispatched.task.status, "completed");
  assert.ok(calls.some((c) => c.name === "type_text" && c.args.text === "hello workbuddy" && c.args.delivery_mode === "foreground"));

  await assert.rejects(() => pushViaCua({ engine: "windsurf", message: "ping", cuaClient: mockCuaClient }), /No running desktop window/);
});

test("skills exposure toggles isolate MCP instructions and computer_status without modifying disk files", async t => {
  const fakeHome = await temporary(t);
  const codexDir = path.join(fakeHome, ".codex", "skills");
  const alphaDir = path.join(codexDir, "alpha-skill");
  const betaDir = path.join(codexDir, "beta-skill");
  const gammaDir = path.join(fakeHome, ".claude", "skills", "gamma-skill");
  await mkdir(alphaDir, { recursive: true });
  await mkdir(betaDir, { recursive: true });
  await mkdir(gammaDir, { recursive: true });

  const alphaMd = '---\nname: alpha-skill\ndescription: "Quoted double description"\n---\nAlpha body\n';
  const betaMd = "---\nname: beta-skill\ndescription: 'Quoted single description'\n---\nBeta body\n";
  const gammaMd = "---\nname: gamma-skill\ndescription: Plain description\n---\nGamma body\n";
  await writeFile(path.join(alphaDir, "SKILL.md"), alphaMd, "utf8");
  await delay(20);
  await writeFile(path.join(betaDir, "SKILL.md"), betaMd, "utf8");
  await delay(20);
  await writeFile(path.join(gammaDir, "SKILL.md"), gammaMd, "utf8");

  const fullDiscovered = discoverLocalSkills({
    homedir: fakeHome,
    primarySkillDir: codexDir,
    disabledSkills: ["gamma-skill"],
    includeDisabled: true,
  });
  assert.equal(fullDiscovered.skills.length, 3);
  const alphaEntry = fullDiscovered.skills.find((s) => s.name === "alpha-skill");
  const betaEntry = fullDiscovered.skills.find((s) => s.name === "beta-skill");
  const gammaEntry = fullDiscovered.skills.find((s) => s.name === "gamma-skill");
  assert.equal(alphaEntry.description, "Quoted double description");
  assert.equal(alphaEntry.dirPath, alphaDir);
  assert.equal(alphaEntry.exposed, true);
  assert.equal(betaEntry.description, "Quoted single description");
  assert.equal(betaEntry.dirPath, betaDir);
  assert.equal(gammaEntry.exposed, false);
  assert.equal(fullDiscovered.mostRecentSkill.name, "beta-skill");
  assert.equal(fullDiscovered.mostRecentSkill.dirPath, betaDir);

  const filteredDiscovered = discoverLocalSkills({
    homedir: fakeHome,
    primarySkillDir: codexDir,
    disabledSkills: ["beta-skill", "gamma-skill"],
  });
  assert.deepEqual(filteredDiscovered.skills.map((s) => s.name), ["alpha-skill"]);
  assert.deepEqual(filteredDiscovered.activeDirectory.skills, ["alpha-skill"]);
  assert.equal(filteredDiscovered.activeDirectory.skillCount, 1);
  assert.equal(filteredDiscovered.mostRecentSkill.name, "alpha-skill");

  const sandboxDir = await temporary(t);
  const primaryCustomDir = path.join(sandboxDir, "skills-primary");
  const uid = randomUUID().slice(0, 8);
  const exposedName = `test-exposed-${uid}`;
  const hiddenName = `test-hidden-${uid}`;
  await mkdir(path.join(primaryCustomDir, exposedName), { recursive: true });
  await mkdir(path.join(primaryCustomDir, hiddenName), { recursive: true });
  const exposedMd = `---\nname: ${exposedName}\ndescription: "Exposed skill"\n---\n`;
  const hiddenMd = `---\nname: ${hiddenName}\ndescription: "Hidden skill"\n---\n`;
  await writeFile(path.join(primaryCustomDir, exposedName, "SKILL.md"), exposedMd, "utf8");
  await writeFile(path.join(primaryCustomDir, hiddenName, "SKILL.md"), hiddenMd, "utf8");

  const envPath = path.join(sandboxDir, ".env");
  await writeFile(
    envPath,
    [
      `SECRET_KEY=test-secret-key-${uid}`,
      `PRIMARY_SKILL_DIR=${JSON.stringify(primaryCustomDir)}`,
      "DISABLED_SKILLS=",
    ].join("\n"),
    "utf8"
  );

  const config = createRuntimeConfig({
    cwd: sandboxDir,
    env: { DOTENV_CONFIG_PATH: envPath, PRIMARY_SKILL_DIR: undefined, DISABLED_SKILLS: undefined },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(sandboxDir, "tasks"), defaultCwd: sandboxDir, providers: new Map() }),
  });

  const authCtx = { kind: "secret-key" };
  const initialInstructions = registry.getInstructions();
  assert.ok(initialInstructions.includes(exposedName));
  assert.ok(initialInstructions.includes(hiddenName));

  const initialStatus = (
    await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)
  ).structuredContent;
  assert.ok(initialStatus.localSkills.skills.includes(exposedName));
  assert.ok(initialStatus.localSkills.skills.includes(hiddenName));
  assert.ok(initialStatus.localSkills.activeDirectory.skills.includes(hiddenName));

  await writeFile(
    envPath,
    [
      `SECRET_KEY=test-secret-key-${uid}`,
      `PRIMARY_SKILL_DIR=${JSON.stringify(primaryCustomDir)}`,
      `DISABLED_SKILLS=${JSON.stringify(hiddenName)}`,
    ].join("\n"),
    "utf8"
  );
  assert.equal(config.reload({ force: true }), true);
  invalidateDiscoveryCache();

  const reloadedInstructions = registry.getInstructions();
  assert.ok(reloadedInstructions.includes(exposedName));
  assert.ok(!reloadedInstructions.includes(hiddenName));

  const reloadedStatus = (
    await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)
  ).structuredContent;
  assert.ok(reloadedStatus.localSkills.skills.includes(exposedName));
  assert.ok(!reloadedStatus.localSkills.skills.includes(hiddenName));
  assert.ok(!reloadedStatus.localSkills.activeDirectory.skills.includes(hiddenName));
  assert.equal(reloadedStatus.localSkills.totalCount, initialStatus.localSkills.totalCount - 1);

  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  manager.saveSettings({ primarySkillDir: primaryCustomDir });
  const afterHide = await manager.setSkillExposed(hiddenName, false, { homedir: fakeHome });
  assert.equal(afterHide.skills.find((s) => s.name === hiddenName)?.exposed, false);
  assert.equal(afterHide.skills.find((s) => s.name === exposedName)?.exposed, true);
  const previewAfterHide = await manager.buildInstructionPreview("");
  assert.ok(!previewAfterHide.instructions.includes(hiddenName));
  assert.ok(previewAfterHide.instructions.includes(exposedName));

  const afterBatchOff = await manager.setSkillsExposedBatch([exposedName, hiddenName], false, { homedir: fakeHome });
  assert.equal(afterBatchOff.skills.find((s) => s.name === exposedName)?.exposed, false);
  assert.equal(afterBatchOff.skills.find((s) => s.name === hiddenName)?.exposed, false);
  const previewAllOff = await manager.buildInstructionPreview("");
  assert.ok(!previewAllOff.instructions.includes(exposedName));
  assert.ok(!previewAllOff.instructions.includes(hiddenName));

  const afterBatchOn = await manager.setSkillsExposedBatch([exposedName, hiddenName], true, { homedir: fakeHome });
  assert.equal(afterBatchOn.skills.find((s) => s.name === exposedName)?.exposed, true);
  assert.equal(afterBatchOn.skills.find((s) => s.name === hiddenName)?.exposed, true);

  assert.equal(await readFile(path.join(primaryCustomDir, exposedName, "SKILL.md"), "utf8"), exposedMd);
  assert.equal(await readFile(path.join(primaryCustomDir, hiddenName, "SKILL.md"), "utf8"), hiddenMd);
  assert.equal(buildServerInstructions({ config }).includes(hiddenName), false);
});

test("Ubuntu 24.04 Linux desktop migration: platform routing, binary discovery, installers, and release notes", async t => {
  const dir = await temporary(t);
  const { existsSync } = await import("node:fs");
  const { platformLabel } = await import("../src/core/config.js");
  const {
    findBundledCodexCandidates,
    findBundledDshCandidates,
    findBundledAppExecutable,
  } = await import("../src/agents/providers.js");
  const { buildReleaseNotesMarkdown } = await import("./format-release-notes.mjs");
  const hu = hotUpdater;

  // 1. platformLabel maps linux -> Linux
  assert.equal(platformLabel("linux"), "Linux");
  assert.equal(platformLabel("darwin"), "macOS");
  assert.equal(platformLabel("win32"), "Windows");

  // 2. Linux agent binary & AppImage discovery
  const fakeHome = path.join(dir, "home");
  await mkdir(path.join(fakeHome, "Applications"), { recursive: true });
  await mkdir(path.join(fakeHome, ".local", "bin"), { recursive: true });
  const fakeCursorAppImage = path.join(fakeHome, "Applications", "Cursor-1.2.3.AppImage");
  await writeFile(fakeCursorAppImage, "#!/bin/sh\n", "utf8");
  const linuxCodex = findBundledCodexCandidates({ platform: "linux", home: fakeHome });
  assert.ok(linuxCodex.includes("/usr/local/bin/codex"));
  assert.ok(linuxCodex.includes(path.join(fakeHome, ".local", "bin", "codex")));
  const linuxDsh = findBundledDshCandidates({ platform: "linux", home: fakeHome });
  assert.ok(linuxDsh.includes("/usr/local/bin/dsh"));
  assert.equal(findBundledAppExecutable("cursor", { platform: "linux", home: fakeHome }), fakeCursorAppImage);

  // 3. RuntimeManager Linux update URL routing (.deb vs .AppImage) & pruning
  const dataDir = path.join(dir, "data");
  const manager = new RuntimeManager(dir, { dataDir });
  const downloads = {
    winSetup: "https://github.com/dlaq/local-mcp/releases/download/v0.2.0/LocalMCP-0.2.0-win-x64.msi",
    macDmg: "https://github.com/dlaq/local-mcp/releases/download/v0.2.0/LocalMCP-0.2.0-mac-arm64.dmg",
    linuxDeb: "https://github.com/dlaq/local-mcp/releases/download/v0.2.0/LocalMCP-0.2.0-linux-amd64.deb",
    linuxAppImage: "https://github.com/dlaq/local-mcp/releases/download/v0.2.0/LocalMCP-0.2.0-linux-x64.AppImage",
  };
  assert.equal(
    manager.pickPlatformDownloadUrl(downloads, "https://example.com", { platform: "linux", env: {} }),
    downloads.linuxDeb
  );
  assert.equal(
    manager.pickPlatformDownloadUrl(downloads, "https://example.com", {
      platform: "linux",
      env: { APPIMAGE: "/home/user/.local/bin/LocalMCP.AppImage" },
    }),
    downloads.linuxAppImage
  );

  const dlDir = manager.downloadsDir;
  await mkdir(dlDir, { recursive: true });
  const oldDeb = path.join(dlDir, "LocalMCP-0.0.1-linux-amd64.deb");
  const oldAppImage = path.join(dlDir, "LocalMCP-0.0.1-linux-x64.AppImage");
  const newerAppImage = path.join(dlDir, "LocalMCP-99.0.0-linux-x64.AppImage");
  await writeFile(oldDeb, "deb", "utf8");
  await writeFile(oldAppImage, "appimage", "utf8");
  await writeFile(newerAppImage, "appimage", "utf8");
  const pruned = manager.pruneDownloadedUpdates({ scanDirs: [dlDir] });
  assert.ok(pruned.removed.includes(oldDeb));
  assert.ok(pruned.removed.includes(oldAppImage));
  assert.ok(!pruned.removed.includes(newerAppImage));

  // 4. Linux silent installer & uninstall script builders
  const spawnCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    return { unref() {} };
  };
  const appImgRes = hu.launchLinuxSilentInstaller({
    installerPath: path.join(dir, "LocalMCP-99.0.0-linux-x64.AppImage"),
    currentPid: 999999,
    appImagePath: "/home/user/.local/bin/LocalMCP.AppImage",
    relaunchArgs: ["--silent", "--reconnect-once"],
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(appImgRes.mode, "appimage");
  assert.ok(existsSync(appImgRes.scriptPath));
  assert.equal(spawnCalls[0].cmd, "/bin/sh");
  assert.equal(spawnCalls[0].opts.env.__MCP_UPD_SILENT, "1");
  assert.equal(spawnCalls[0].opts.env.__MCP_UPD_RECONNECT, "1");

  const debRes = hu.launchLinuxSilentInstaller({
    installerPath: path.join(dir, "LocalMCP-99.0.0-linux-amd64.deb"),
    currentPid: 999999,
    appImagePath: "",
    relaunchArgs: [],
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(debRes.mode, "deb");
  assert.ok(existsSync(debRes.scriptPath));

  const uninstRes = hu.launchLinuxUninstallScript({
    currentPid: 999999,
    appImagePath: "/home/user/.local/bin/LocalMCP.AppImage",
    dataDir: "/home/user/.config/local-mcp",
    purgeAllData: true,
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(uninstRes.purgeAllData, true);
  assert.ok(existsSync(uninstRes.scriptPath));
  const uninstBody = await readFile(uninstRes.scriptPath, "utf8");
  assert.ok(uninstBody.includes("autostart/local-mcp.desktop"));
  assert.ok(uninstBody.includes("dpkg -s local-mcp"));

  // 5. Release notes include Linux .deb and .AppImage links under dlaq/local-mcp
  const md = buildReleaseNotesMarkdown({
    tagName: "v98.2.0",
    versionMeta: { version: "98.2.0", notesI18n: { zh: ["测试"], en: ["Test"], ja: ["テスト"] } },
  });
  assert.ok(md.includes("LocalMCP-98.2.0-linux-amd64.deb"));
  assert.ok(md.includes("LocalMCP-98.2.0-linux-x64.AppImage"));
  assert.ok(md.includes("https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh"));
});
