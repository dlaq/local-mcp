import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { connect as netConnect } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { computeWebSocketAccept } from "../../src/core/ws-server.js";
import { createPeerMcpGateway } from "../../src/peers/mcp-gateway.js";
import { createPeerStore } from "../../src/peers/store.js";
import { createUiRouter } from "../../src/ui/api.js";
import { syncAndroidAssets } from "../sync-android-assets.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ANDROID_SHELL_ORIGIN = "https://appassets.androidplatform.net";

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      return bin;
    }
  }
  return "";
}

function runPythonAsync(bin, args, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const finalArgs = bin === "py" ? ["-3", ...args] : args;
    const child = spawn(bin, finalArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout: "", stderr: String(e?.message || e) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: killed ? 124 : Number(code ?? 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

function createTestWsClient(wsUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = computeWebSocketAccept(wsKey);
    const socket = netConnect({ host: parsed.hostname, port: Number(parsed.port) });
    let buf = Buffer.alloc(0);
    let handshaked = false;
    const messages = [];
    const waiters = [];
    let closed = false;

    const timer = setTimeout(() => {
      if (!handshaked) {
        try {
          socket.destroy();
        } catch {}
        reject(new Error("WS client connect timeout"));
      }
    }, 8000);

    const flushWaiter = () => {
      while (messages.length > 0 && waiters.length > 0) {
        const w = waiters.shift();
        w.resolve(messages.shift());
      }
    };

    const parseFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) return;
        const payload = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        if (opcode === 0x8) {
          closed = true;
          try {
            socket.destroy();
          } catch {}
          return;
        }
        if (opcode === 0x9) {
          const mask = randomBytes(4);
          const hdr = Buffer.from([0x8a, 0x80 | payload.length]);
          const masked = Buffer.allocUnsafe(payload.length);
          for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
          socket.write(Buffer.concat([hdr, mask, masked]));
          continue;
        }
        if (opcode === 0x1) {
          messages.push(payload.toString("utf8"));
          flushWaiter();
        }
      }
    };

    socket.on("error", (err) => {
      clearTimeout(timer);
      if (!handshaked) reject(err);
    });

    socket.on("connect", () => {
      const lines = [
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
        `Host: ${parsed.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    });

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaked) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const rawHdr = buf.subarray(0, idx).toString("latin1");
        buf = buf.subarray(idx + 4);
        const statusLine = rawHdr.split("\r\n")[0] || "";
        if (!statusLine.includes("101") || !rawHdr.includes(expectedAccept)) {
          clearTimeout(timer);
          try {
            socket.destroy();
          } catch {}
          reject(new Error(`WS upgrade failed: ${statusLine}`));
          return;
        }
        handshaked = true;
        clearTimeout(timer);
        parseFrames();
        resolve({
          responseHeaders: rawHdr,
          sendJson(obj) {
            const payload = Buffer.from(JSON.stringify(obj), "utf8");
            const mask = randomBytes(4);
            let hdr;
            if (payload.length < 126) {
              hdr = Buffer.from([0x81, 0x80 | payload.length]);
            } else {
              hdr = Buffer.allocUnsafe(4);
              hdr[0] = 0x81;
              hdr[1] = 0x80 | 126;
              hdr.writeUInt16BE(payload.length, 2);
            }
            const masked = Buffer.allocUnsafe(payload.length);
            for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
            socket.write(Buffer.concat([hdr, mask, masked]));
          },
          async nextJson(timeoutMs = 6000) {
            if (messages.length > 0) return JSON.parse(messages.shift());
            return new Promise((resMsg, rejMsg) => {
              const t = setTimeout(() => rejMsg(new Error("Timed out waiting for WS message")), timeoutMs);
              waiters.push({
                resolve(raw) {
                  clearTimeout(t);
                  resMsg(JSON.parse(raw));
                },
              });
            });
          },
          async waitForMatch(predicate, timeoutMs = 8000) {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              const left = Math.max(100, deadline - Date.now());
              const msg = await this.nextJson(left);
              if (predicate(msg)) return msg;
            }
            throw new Error("Timed out waiting for matching WS message");
          },
          close() {
            if (closed) return;
            closed = true;
            try {
              socket.destroy();
            } catch {}
          },
        });
        return;
      }
      parseFrames();
    });
  });
}

function writeMockCodexSession(homeDir, { sessionId, cwd, userText, assistantText }) {
  const sessDir = path.join(homeDir, ".codex", "sessions", "2026", "12", "15");
  mkdirSync(sessDir, { recursive: true });
  const filePath = path.join(sessDir, `rollout-2026-12-15T21-00-00-${sessionId}.jsonl`);
  const ts1 = "2026-12-15T13:00:00.000Z";
  const ts2 = "2026-12-15T13:00:02.000Z";
  const lines = [
    JSON.stringify({ timestamp: ts1, type: "session_meta", payload: { id: sessionId, timestamp: ts1, cwd } }),
    JSON.stringify({ timestamp: ts1, type: "event_msg", payload: { type: "user_message", message: userText } }),
    JSON.stringify({
      timestamp: ts1,
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: userText }] },
    }),
    JSON.stringify({
      timestamp: ts2,
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: assistantText }] },
    }),
    JSON.stringify({ timestamp: ts2, type: "event_msg", payload: { type: "task_complete", last_agent_message: assistantText } }),
  ];
  writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

async function startNodeInstance(t, { name, deviceId, secret, sessionId, initialUserText, initialAssistantText }) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), `lmcp-hub-fwd-${name}-`)));
  const home = path.join(dir, "home");
  const workspace = path.join(dir, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(workspace, `${name}.txt`), `hello-from-${name}`, "utf8");

  const sessionFile = writeMockCodexSession(home, {
    sessionId,
    cwd: workspace,
    userText: initialUserText,
    assistantText: initialAssistantText,
  });

  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      MCP_SERVER_NAME: name,
      LOCAL_CONTROL_ROOTS: workspace,
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_AGENTS: "1",
    },
  });
  config.state.deviceId = deviceId;

  const peerStore = createPeerStore({
    config,
    artifactDir: config.state.artifactDir,
    allowMemoryFallback: true,
  });
  const auth = createAuthService({ config, peerStore });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });

  const pushedMessages = [];
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspace, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map([
      [
        "codex",
        {
          probe: () => ({
            engine: "codex",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: false,
            transport: "codex_cli",
          }),
          async getModelCatalog() {
            return {
              defaultModel: "gpt-5.4",
              defaultEffort: "medium",
              models: [{ id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "medium", "high"] }],
            };
          },
          async pushMessage({ sessionId: targetSid, message, taskId, store }) {
            pushedMessages.push({ sessionId: targetSid, message, taskId });
            const tsUser = new Date().toISOString();
            const tsReply = new Date(Date.now() + 20).toISOString();
            const replyText = `${name}_REPLY: ${message}`;
            const existing = readFileSync(sessionFile, "utf8");
            const appended = [
              JSON.stringify({ timestamp: tsUser, type: "event_msg", payload: { type: "user_message", message } }),
              JSON.stringify({
                timestamp: tsUser,
                type: "response_item",
                payload: { type: "message", role: "user", content: [{ type: "input_text", text: message }] },
              }),
              JSON.stringify({
                timestamp: tsReply,
                type: "response_item",
                payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] },
              }),
              JSON.stringify({ timestamp: tsReply, type: "event_msg", payload: { type: "task_complete", last_agent_message: replyText } }),
            ].join("\n");
            writeFileSync(sessionFile, existing + appended + "\n", "utf8");
            setTimeout(() => {
              store.updateTask(taskId, {
                status: "completed",
                statusMessage: "Completed",
                result: { summary: replyText, sessionId: targetSid },
                pid: null,
              });
            }, 30);
            return { delivered: true, transport: "codex_cli", sessionId: targetSid };
          },
        },
      ],
    ]),
  });

  const peerGateway = createPeerMcpGateway({
    config,
    auth,
    audit,
    peerStore,
  });

  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    peerStore,
    peerGateway,
    homeDir: home,
    dbPath: path.join(dir, "ui.db"),
    imgCacheDir: path.join(dir, "img-cache"),
    attachmentsDir: path.join(dir, "attachments"),
  });
  peerGateway.attach({ uiRouter });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (peerGateway.handleInboundHttpRequest && (await peerGateway.handleInboundHttpRequest(req, res, url))) {
      return;
    }
    if (await uiRouter.handle(req, res, url)) {
      return;
    }
    res.writeHead(404).end("Not Found");
  });

  srv.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (peerGateway.handleInboundUpgrade && peerGateway.handleInboundUpgrade(req, socket, head, url)) {
      return;
    }
    if (!uiRouter.handleUpgrade(req, socket, head, url)) {
      socket.destroy();
    }
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  const origin = `http://127.0.0.1:${port}`;
  config.state.port = port;
  config.state.publicMcpUrl = `${origin}/mcp`;

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      uiRouter.close();
    } catch {}
    try {
      await hub.close();
    } catch {}
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
  };

  t.after(async () => {
    await stop();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    } catch {}
  });

  return {
    name,
    deviceId,
    secret,
    port,
    origin,
    workspace,
    peerStore,
    pushedMessages,
    stop,
  };
}

test("Mobile Hub-and-Spoke transitive forwarding: single hub Bearer token lists, switches, reads/writes, streams WS/SSE, and handles offline/auth isolation", async (t) => {
  const sidA = "11111111-1111-4111-8111-111111111111";
  const sidB = "22222222-2222-4222-8222-222222222222";
  const nodeA = await startNodeInstance(t, {
    name: "HubWinA",
    deviceId: "dev_hub_win_a",
    secret: "secret-hub-a-2026",
    sessionId: sidA,
    initialUserText: "Hub A init prompt",
    initialAssistantText: "Hub A init reply",
  });
  const nodeB = await startNodeInstance(t, {
    name: "RemoteMacB",
    deviceId: "dev_remote_mac_b",
    secret: "secret-remote-b-2026",
    sessionId: sidB,
    initialUserText: "Remote B init prompt",
    initialAssistantText: "Remote B init reply",
  });

  // 1. Pair Hub A -> Remote B with full permission (desktop-side pairing only)
  const invRes = await fetch(`${nodeB.origin}/api/peers/invite`, {
    method: "POST",
    headers: { "x-secret-key": nodeB.secret, "content-type": "application/json" },
    body: JSON.stringify({ permission: "full" }),
  });
  assert.equal(invRes.status, 200);
  const invJson = await invRes.json();
  assert.ok(invJson.uri);

  const joinRes = await fetch(`${nodeA.origin}/api/peers/join`, {
    method: "POST",
    headers: { "x-secret-key": nodeA.secret, "content-type": "application/json" },
    body: JSON.stringify({
      uri: invJson.uri,
      targetOrigin: nodeB.origin,
      alias: "Studio-Mac-B",
      permission: "full",
    }),
  });
  assert.equal(joinRes.status, 200);
  assert.equal((await joinRes.json()).ok, true);

  // 2. Mobile client logs in ONLY to Hub A from Android appassets origin (holds zero credentials for B)
  const mobileLoginRes = await fetch(`${nodeA.origin}/api/ui/login`, {
    method: "POST",
    headers: {
      origin: ANDROID_SHELL_ORIGIN,
      "x-localmcp-client": "mobile-app",
      "content-type": "application/json",
    },
    body: JSON.stringify({ key: nodeA.secret }),
  });
  assert.equal(mobileLoginRes.status, 200);
  const mobileLoginJson = await mobileLoginRes.json();
  const hubBearer = String(mobileLoginJson.token || "");
  assert.match(hubBearer, /^lmcp_ui_v3\./);
  assert.equal(mobileLoginRes.headers.get("access-control-allow-origin"), ANDROID_SHELL_ORIGIN);

  const mobileHeaders = {
    origin: ANDROID_SHELL_ORIGIN,
    "x-localmcp-client": "mobile-app",
    authorization: `Bearer ${hubBearer}`,
  };

  // 3. CORS preflight & GET /api/ui/peers discovers both Hub A and Remote B
  const peersPreflight = await fetch(`${nodeA.origin}/api/ui/peers`, {
    method: "OPTIONS",
    headers: {
      origin: ANDROID_SHELL_ORIGIN,
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization,x-localmcp-client",
    },
  });
  assert.equal(peersPreflight.status, 204);
  assert.equal(peersPreflight.headers.get("access-control-allow-origin"), ANDROID_SHELL_ORIGIN);

  const peersRes = await fetch(`${nodeA.origin}/api/ui/peers`, { headers: mobileHeaders });
  assert.equal(peersRes.status, 200);
  assert.equal(peersRes.headers.get("access-control-allow-origin"), ANDROID_SHELL_ORIGIN);
  const peersJson = await peersRes.json();
  assert.equal(peersJson.self.deviceId, nodeA.deviceId);
  assert.equal(peersJson.devices.some((d) => d.deviceId === nodeB.deviceId && d.online), true);

  // Also verify /api/peers management route allows Android Bearer + X-LocalMCP-Client
  const peersMgmtPreflight = await fetch(`${nodeA.origin}/api/peers/discovery/lease`, {
    method: "OPTIONS",
    headers: {
      origin: ANDROID_SHELL_ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,content-type,x-localmcp-client",
    },
  });
  assert.equal(peersMgmtPreflight.status, 204);
  assert.match(String(peersMgmtPreflight.headers.get("access-control-allow-headers") || ""), /X-LocalMCP-Client/i);

  const mgmtGetRes = await fetch(`${nodeA.origin}/api/peers`, { headers: mobileHeaders });
  assert.equal(mgmtGetRes.status, 200);

  // 4. Transparently bootstrap Remote B via Hub A proxy using ONLY Hub A's Bearer token
  const bootPreflight = await fetch(`${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/bootstrap`, {
    method: "OPTIONS",
    headers: {
      origin: ANDROID_SHELL_ORIGIN,
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization,x-localmcp-client",
    },
  });
  assert.equal(bootPreflight.status, 204);
  assert.equal(bootPreflight.headers.get("access-control-allow-origin"), ANDROID_SHELL_ORIGIN);

  const bootBRes = await fetch(`${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/bootstrap`, {
    headers: mobileHeaders,
  });
  assert.equal(bootBRes.status, 200);
  assert.equal(bootBRes.headers.get("access-control-allow-origin"), ANDROID_SHELL_ORIGIN);
  assert.equal(bootBRes.headers.get("x-localmcp-peer-device"), nodeB.deviceId);
  const bootBJson = await bootBRes.json();
  assert.equal(bootBJson.deviceId, nodeB.deviceId);
  assert.equal(bootBJson.peerPermission, "readwrite");
  assert.equal(bootBJson.capabilities.agents, true);
  assert.equal(bootBJson.sessions.some((s) => s.id === `codex:${sidB}`), true);

  // Verify sliding renewal header flows through peer proxy when Hub token is aging
  const agingExp = Date.now() + 18 * 24 * 3600 * 1000;
  const agingSig = createHmac("sha256", `lmcp-ui-session-v2:${nodeA.secret}`).update(String(agingExp)).digest("base64url");
  const agingToken = `${agingExp}.${agingSig}`;
  const renewedProxyRes = await fetch(`${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/bootstrap`, {
    headers: {
      origin: ANDROID_SHELL_ORIGIN,
      "x-localmcp-client": "mobile-app",
      authorization: `Bearer ${agingToken}`,
    },
  });
  assert.equal(renewedProxyRes.status, 200);
  assert.match(String(renewedProxyRes.headers.get("x-localmcp-renewed-token") || ""), /^lmcp_ui_v3\./);

  // 5. Read Remote B session detail & workspace file, and write workspace file via Hub A proxy
  const detailBRes = await fetch(
    `${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/sessions?detail=${encodeURIComponent(`codex:${sidB}`)}`,
    { headers: mobileHeaders }
  );
  assert.equal(detailBRes.status, 200);
  const detailBJson = await detailBRes.json();
  assert.equal(detailBJson.session.id, `codex:${sidB}`);
  assert.equal(detailBJson.session.timeline.some((tItem) => tItem.text.includes("Remote B init reply")), true);

  const writeFileRes = await fetch(`${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/workspace/file`, {
    method: "POST",
    headers: { ...mobileHeaders, "content-type": "application/json" },
    body: JSON.stringify({ path: path.join(nodeB.workspace, "from-mobile.txt"), content: "mobile-hub-write-ok" }),
  });
  assert.equal(writeFileRes.status, 200);
  assert.equal(readFileSync(path.join(nodeB.workspace, "from-mobile.txt"), "utf8"), "mobile-hub-write-ok");

  // 6. Establish proxied WebSocket /api/peers/<nodeB>/ui/ws with lmcp-bearer.<hubToken>, send reply, and receive session_delta
  const wsClient = await createTestWsClient(`ws://127.0.0.1:${nodeA.port}/api/peers/${nodeB.deviceId}/ui/ws?sessionId=${encodeURIComponent(`codex:${sidB}`)}`, {
    Origin: ANDROID_SHELL_ORIGIN,
    "Sec-WebSocket-Protocol": `lmcp-ui-v1, lmcp-bearer.${hubBearer}`,
  });
  try {
    const connMsg = await wsClient.nextJson();
    assert.equal(connMsg.type, "connected");
    wsClient.sendJson({ type: "subscribe", sessionId: `codex:${sidB}` });
    const subMsg = await wsClient.waitForMatch((m) => m?.type === "subscribed", 5000);
    assert.equal(subMsg.type, "subscribed");

    const replyRes = await fetch(`${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/sessions/send`, {
      method: "POST",
      headers: { ...mobileHeaders, "content-type": "application/json" },
      body: JSON.stringify({ id: `codex:${sidB}`, prompt: "Ping remote B via Hub A" }),
    });
    assert.equal(replyRes.status, 200);
    const replyJson = await replyRes.json();
    assert.equal(replyJson.ok, true);

    await delay(120);
    assert.equal(nodeB.pushedMessages.length, 1);
    assert.equal(nodeB.pushedMessages[0].message, "Ping remote B via Hub A");

    const deltaMsg = await wsClient.waitForMatch(
      (m) => m?.type === "session_delta" && m?.sessionId === `codex:${sidB}`,
      8000
    );
    assert.equal(deltaMsg.type, "session_delta");
  } finally {
    wsClient.close();
  }

  // 7. SSE stream via Hub A ws-ticket + /api/peers/<nodeB>/ui/stream
  const ticketRes = await fetch(`${nodeA.origin}/api/ui/ws-ticket`, {
    method: "POST",
    headers: { ...mobileHeaders, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(ticketRes.status, 200);
  const { ticket } = await ticketRes.json();
  assert.ok(ticket);
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/stream?ticket=${encodeURIComponent(ticket)}`, {
    headers: { origin: ANDROID_SHELL_ORIGIN },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.equal(sseRes.headers.get("access-control-allow-origin"), ANDROID_SHELL_ORIGIN);
  const sseChunk = await sseRes.body.getReader().read();
  assert.match(Buffer.from(sseChunk.value).toString("utf8"), /"type":"connected"/);
  sseAbort.abort();

  // 8. When Remote B rejects Hub A's peer credentials, Hub A isolates it as 502 PEER_AUTH_FAILED (NOT 401!)
  nodeB.peerStore.updatePeer(nodeA.deviceId, { peerTokenHash: "broken-hash-mismatch" });
  // Wait: updatePeer keeps old peerTokenHash unless peerToken passed; remove A on B to simulate revoked peer pairing
  nodeB.peerStore.removePeer(nodeA.deviceId);
  const rejectedRes = await fetch(`${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/bootstrap`, {
    headers: mobileHeaders,
  });
  assert.equal(rejectedRes.status, 502);
  assert.equal(rejectedRes.headers.get("access-control-allow-origin"), ANDROID_SHELL_ORIGIN);
  assert.equal(rejectedRes.headers.get("x-localmcp-peer-device"), nodeB.deviceId);
  const rejectedJson = await rejectedRes.json();
  assert.equal(rejectedJson.code, "PEER_AUTH_FAILED");

  // 9. When Remote B goes offline, Hub A returns 503 PEER_OFFLINE with CORS headers while keeping Hub A session alive
  await nodeB.stop();
  const offlineRes = await fetch(`${nodeA.origin}/api/peers/${nodeB.deviceId}/ui/bootstrap`, {
    headers: mobileHeaders,
  });
  assert.equal(offlineRes.status, 503);
  assert.equal(offlineRes.headers.get("access-control-allow-origin"), ANDROID_SHELL_ORIGIN);
  const offlineJson = await offlineRes.json();
  assert.ok(["PEER_OFFLINE", "PEER_RECONNECTING", "PEER_NO_ENDPOINT"].includes(offlineJson.code));

  const hubStillAlive = await fetch(`${nodeA.origin}/api/ui/session-check`, { headers: mobileHeaders });
  assert.equal(hubStillAlive.status, 200);
  assert.equal((await hubStillAlive.json()).authenticated, true);
});

test("Android embedded shell Playwright E2E: single-hub login discovers remote peer, switches via Contacts without secondary pairing, sends message, and survives peer offline", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  await syncAndroidAssets({ rootDir: REPO_ROOT, autoBuild: true, silent: true });
  const webRoot = path.join(REPO_ROOT, "android", "app", "src", "main", "assets", "web");

  const sidA = "33333333-3333-4333-8333-333333333333";
  const sidB = "44444444-4444-4444-8444-444444444444";
  const nodeA = await startNodeInstance(t, {
    name: "Desktop-Hub-A",
    deviceId: "dev_e2e_hub_a",
    secret: "e2e-hub-a-secret-2026",
    sessionId: sidA,
    initialUserText: "Local Hub A task",
    initialAssistantText: "Hub A ready",
  });
  const nodeB = await startNodeInstance(t, {
    name: "Remote-Mac-B",
    deviceId: "dev_e2e_remote_b",
    secret: "e2e-remote-b-secret-2026",
    sessionId: sidB,
    initialUserText: "Remote B task",
    initialAssistantText: "Remote B ready",
  });

  const invRes = await fetch(`${nodeB.origin}/api/peers/invite`, {
    method: "POST",
    headers: { "x-secret-key": nodeB.secret, "content-type": "application/json" },
    body: JSON.stringify({ permission: "full" }),
  });
  const invJson = await invRes.json();
  const joinRes = await fetch(`${nodeA.origin}/api/peers/join`, {
    method: "POST",
    headers: { "x-secret-key": nodeA.secret, "content-type": "application/json" },
    body: JSON.stringify({ uri: invJson.uri, targetOrigin: nodeB.origin, alias: "Mac-Worker-B", permission: "full" }),
  });
  assert.equal(joinRes.status, 200);

  const loginRes = await fetch(`${nodeA.origin}/api/ui/login`, {
    method: "POST",
    headers: {
      origin: ANDROID_SHELL_ORIGIN,
      "x-localmcp-client": "mobile-app",
      "content-type": "application/json",
    },
    body: JSON.stringify({ key: nodeA.secret }),
  });
  const { token: hubToken } = await loginRes.json();
  assert.ok(hubToken);

  const pyScript = `
import json
import os
import sys
from playwright.sync_api import sync_playwright

web_root = sys.argv[1]
hub_origin = sys.argv[2]
hub_id = sys.argv[3]
hub_token = sys.argv[4]
remote_id = sys.argv[5]
remote_sid = sys.argv[6]

MIME_MAP = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

with sync_playwright() as p:
    browser = None
    launch_args = ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessPermissionPrompt"]
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True, args=launch_args) if ch else p.chromium.launch(headless=True, args=launch_args)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    ctx = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    try:
        ctx.grant_permissions(["local-network-access"])
    except Exception:
        pass
    hub_record = {
        "deviceId": hub_id,
        "alias": "Desktop-Hub-A",
        "origin": hub_origin,
        "publicUrl": "",
        "lanCandidates": [hub_origin],
        "token": hub_token,
        "peerToken": "",
        "lastActiveAt": 1700000000000,
    }
    ctx.add_init_script(f"""
        (() => {{
            localStorage.setItem('lmcp_ui_lang', 'zh');
            const hubRec = {json.dumps(hub_record)};
            window.__bridgeEvents = {{ connectCalls: [], authExpiredCalls: [], selectCalls: [] }};
            window.mcpMobile = {{
                getPlatform: () => 'android',
                getAppVersion: () => '0.2.10',
                getAppVersionCode: () => 210,
                getApiBaseUrl: () => hubRec.origin,
                getAuthToken: () => hubRec.token,
                listDevicesJson: () => JSON.stringify([hubRec]),
                getActiveDeviceJson: () => JSON.stringify(hubRec),
                selectDevice: (id, orig) => {{ window.__bridgeEvents.selectCalls.push([id, orig]); return false; }},
                openConnectScreen: (reason) => {{ window.__bridgeEvents.connectCalls.push(String(reason || '')); }},
                onAuthExpired: (reason) => {{ window.__bridgeEvents.authExpiredCalls.push(String(reason || '')); }},
                onTokenRenewed: () => true,
                consumePendingRouteJson: () => '',
                syncTheme: () => {{}},
                hapticTick: () => {{}},
                notify: () => {{}},
            }};
        }})();
    """)

    def handle_appassets(route):
        url_path = route.request.url.split("https://appassets.androidplatform.net", 1)[1].split("?", 1)[0]
        if url_path in ("", "/", "/remote/chat") or url_path.startswith("/remote/chat/"):
            rel = "index.html"
        else:
            rel = url_path.lstrip("/")
        full = os.path.normpath(os.path.join(web_root, rel))
        if not full.startswith(os.path.normpath(web_root)) or not os.path.isfile(full):
            route.fulfill(status=404, body="Not Found")
            return
        ext = os.path.splitext(full)[1].lower()
        with open(full, "rb") as f:
            data = f.read()
        route.fulfill(status=200, headers={"content-type": MIME_MAP.get(ext, "application/octet-stream")}, body=data)

    ctx.route("https://appassets.androidplatform.net/**", handle_appassets)

    page = ctx.new_page()
    errors = []
    req_diag = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda m: errors.append(f"console: {m.text}") if m.type == "error" else None)
    page.on("request", lambda r: req_diag.append(f"REQ {r.method} {r.url}") if "/api/" in r.url or "assets" in r.url else None)
    page.on("requestfailed", lambda r: req_diag.append(f"FAIL {r.url}: {r.failure}"))
    page.on("response", lambda r: req_diag.append(f"RESP {r.status} {r.url}") if r.status >= 400 or "/api/" in r.url else None)

    page.goto("https://appassets.androidplatform.net/remote/chat", wait_until="domcontentloaded")
    try:
        page.wait_for_selector("#device-switcher-trigger", timeout=10000)
    except Exception:
        diag = page.evaluate("() => ({ href: location.href, title: document.title, html: (document.getElementById('app')?.innerHTML || '').slice(0, 400), bridge: window.__bridgeEvents })")
        raise AssertionError(f"device-switcher-trigger missing; errors={errors}; req_diag={req_diag}; diag={diag}")

    # 1. Device switcher automatically displays Hub A + Remote B
    switcher_text = page.inner_text("#device-switcher-trigger")
    assert "Desktop-Hub-A" in switcher_text, f"Expected Hub A in switcher: {switcher_text}"

    # 2. Open Contacts tab, see Remote B without secondary pairing, click Remote B
    page.click('#mobile-bottom-nav [data-mobile-tab="contacts"]')
    remote_btn_sel = f'[data-action="select-peer-device"][data-device-id="{remote_id}"]'
    page.wait_for_selector(remote_btn_sel, timeout=5000)
    page.click(remote_btn_sel)

    # 3. Switching from Contacts jumps directly into Remote B's Messages tab & shows Remote B's session
    page.wait_for_selector(f'.session-item[data-session-key="{remote_sid}"]', timeout=10000)
    page.click(f'.session-item[data-session-key="{remote_sid}"]')
    page.wait_for_selector('#timeline-region .turn-assistant', timeout=10000)
    assert "Remote B ready" in page.inner_text("#timeline-region")

    # 4. Send a reply to Remote B transparently through Hub A and observe live reply
    page.fill('#composer-input', 'Hello Mac-Worker-B from Android Hub!')
    page.click('#composer-form .composer-send-btn')
    page.wait_for_function(
        "() => (document.getElementById('timeline-region')?.textContent || '').includes('Remote-Mac-B_REPLY: Hello Mac-Worker-B from Android Hub!')",
        timeout=10000,
    )

    bridge_events = page.evaluate("() => window.__bridgeEvents")
    assert len(bridge_events["connectCalls"]) == 0, f"Unexpected openConnectScreen calls: {bridge_events}"
    assert len(bridge_events["authExpiredCalls"]) == 0, f"Unexpected onAuthExpired calls: {bridge_events}"
    assert not errors, f"Console/page errors during active forwarding: {errors}"
    print("ANDROID_HUB_FORWARDING_STAGE1_OK")
    browser.close()
`;

  const pyRes = await runPythonAsync(pyBin, [
    "-c",
    pyScript,
    webRoot,
    nodeA.origin,
    nodeA.deviceId,
    hubToken,
    nodeB.deviceId,
    `codex:${sidB}`,
  ]);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(pyRes.status, 0, `Android Hub forwarding Playwright E2E failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.match(pyRes.stdout, /ANDROID_HUB_FORWARDING_STAGE1_OK/);
  assert.equal(nodeB.pushedMessages.some((m) => m.message.includes("Hello Mac-Worker-B from Android Hub!")), true);

  // Stage 2: Stop Node B and verify switching to offline Node B shows offline banner cleanly without kicking mobile login
  await nodeB.stop();
  const pyOfflineScript = `
import json
import os
import sys
from playwright.sync_api import sync_playwright

web_root = sys.argv[1]
hub_origin = sys.argv[2]
hub_id = sys.argv[3]
hub_token = sys.argv[4]
remote_id = sys.argv[5]

MIME_MAP = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

with sync_playwright() as p:
    browser = None
    launch_args = ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessPermissionPrompt"]
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True, args=launch_args) if ch else p.chromium.launch(headless=True, args=launch_args)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    ctx = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    try:
        ctx.grant_permissions(["local-network-access"])
    except Exception:
        pass
    hub_record = {
        "deviceId": hub_id,
        "alias": "Desktop-Hub-A",
        "origin": hub_origin,
        "publicUrl": "",
        "lanCandidates": [hub_origin],
        "token": hub_token,
        "peerToken": "",
        "lastActiveAt": 1700000000000,
    }
    ctx.add_init_script(f"""
        (() => {{
            localStorage.setItem('lmcp_ui_lang', 'zh');
            const hubRec = {json.dumps(hub_record)};
            window.__bridgeEvents = {{ connectCalls: [], authExpiredCalls: [] }};
            window.mcpMobile = {{
                getPlatform: () => 'android',
                getAppVersion: () => '0.2.10',
                getAppVersionCode: () => 210,
                getApiBaseUrl: () => hubRec.origin,
                getAuthToken: () => hubRec.token,
                listDevicesJson: () => JSON.stringify([hubRec]),
                getActiveDeviceJson: () => JSON.stringify(hubRec),
                selectDevice: () => false,
                openConnectScreen: (reason) => {{ window.__bridgeEvents.connectCalls.push(String(reason || '')); }},
                onAuthExpired: (reason) => {{ window.__bridgeEvents.authExpiredCalls.push(String(reason || '')); }},
                onTokenRenewed: () => true,
                consumePendingRouteJson: () => '',
                syncTheme: () => {{}},
                hapticTick: () => {{}},
                notify: () => {{}},
            }};
        }})();
    """)

    def handle_appassets(route):
        url_path = route.request.url.split("https://appassets.androidplatform.net", 1)[1].split("?", 1)[0]
        rel = "index.html" if (url_path in ("", "/", "/remote/chat") or url_path.startswith("/remote/chat/")) else url_path.lstrip("/")
        full = os.path.normpath(os.path.join(web_root, rel))
        if not full.startswith(os.path.normpath(web_root)) or not os.path.isfile(full):
            route.fulfill(status=404, body="Not Found")
            return
        ext = os.path.splitext(full)[1].lower()
        with open(full, "rb") as f:
            data = f.read()
        route.fulfill(status=200, headers={"content-type": MIME_MAP.get(ext, "application/octet-stream")}, body=data)

    ctx.route("https://appassets.androidplatform.net/**", handle_appassets)
    page = ctx.new_page()
    page.goto("https://appassets.androidplatform.net/remote/chat", wait_until="domcontentloaded")
    page.wait_for_selector("#device-switcher-trigger", timeout=10000)

    page.click("#device-switcher-trigger")
    page.wait_for_selector(f'#device-switcher-popover [data-device-id="{remote_id}"]', timeout=5000)
    page.click(f'#device-switcher-popover [data-device-id="{remote_id}"]')

    page.wait_for_selector("#peer-status-banner-slot .peer-status-banner", timeout=10000)
    banner_txt = page.inner_text("#peer-status-banner-slot")
    assert "离线" in banner_txt or "重连" in banner_txt, f"Expected offline banner, got: {banner_txt}"

    bridge_events = page.evaluate("() => window.__bridgeEvents")
    assert len(bridge_events["connectCalls"]) == 0, f"Offline peer must not bounce to connect.html: {bridge_events}"
    assert len(bridge_events["authExpiredCalls"]) == 0, f"Offline peer must not expire Hub auth: {bridge_events}"
    print("ANDROID_HUB_FORWARDING_OFFLINE_OK")
    browser.close()
`;

  const pyOffRes = await runPythonAsync(pyBin, [
    "-c",
    pyOfflineScript,
    webRoot,
    nodeA.origin,
    nodeA.deviceId,
    hubToken,
    nodeB.deviceId,
  ]);
  assert.equal(pyOffRes.status, 0, `Android Hub offline Playwright E2E failed:\nSTDOUT:\n${pyOffRes.stdout}\nSTDERR:\n${pyOffRes.stderr}`);
  assert.match(pyOffRes.stdout, /ANDROID_HUB_FORWARDING_OFFLINE_OK/);
});
