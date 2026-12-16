import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect as netConnect } from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAntigravityAdapter } from "../../src/agents/providers.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { childEnvironment, createRuntimeConfig } from "../../src/core/config.js";
import { computeWebSocketAccept } from "../../src/core/ws-server.js";
import {
  buildPeerDeviceDescription,
  classifyToolPermission,
  createHttpPeerTransportAdapter,
  createPeerMcpGateway,
  isUiRequestAllowedInReadonly,
  parseAgentTargetDevicePrefix,
} from "../../src/peers/mcp-gateway.js";
import {
  collectLocalNetworkCandidates as collectStoreNetworkCandidates,
  createPeerStore,
  generatePeerToken,
} from "../../src/peers/store.js";
import {
  collectLocalNetworkCandidates as collectTransportNetworkCandidates,
  createPeerTransportManager,
} from "../../src/peers/transport.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createUiRouter } from "../../src/ui/api.js";
import { root, temporary } from "./backend-test-helpers.mjs";

function spawnNodeServer(entryPath, envOverrides = {}, cwd = root) {
  const child = spawn(process.execPath, [entryPath], {
    cwd,
    env: { ...childEnvironment(), ...envOverrides },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout?.on("data", (d) => { logs += d.toString("utf8"); });
  child.stderr?.on("data", (d) => { logs += d.toString("utf8"); });
  return {
    child,
    getLogs: () => logs,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          resolve();
        }, 4000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try { child.kill("SIGTERM"); } catch {}
      });
    },
  };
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
        try { socket.destroy(); } catch {}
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
          try { socket.destroy(); } catch {}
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
          try { socket.destroy(); } catch {}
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
          nextJson(timeoutMs = 5000) {
            if (messages.length > 0) return Promise.resolve(JSON.parse(messages.shift()));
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
          close() {
            if (closed) return;
            closed = true;
            try { socket.destroy(); } catch {}
          },
        });
        return;
      }
      parseFrames();
    });
  });
}

async function waitForHealth(origin, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/health`);
      if (res.ok) return await res.json();
    } catch {}
    await delay(120);
  }
  throw new Error(`Timed out waiting for server health at ${origin}`);
}

async function pickFreePort() {
  const srv = createHttpServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return addr.port;
}

test("single-machine mode keeps tools/list 100% identical with zero token bloat, while multi-device injects valid device schema", async (t) => {
  const dir = await temporary(t);
  const cfg = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: "test-gateway-key-1", ALLOW_WRITES: "1", ALLOW_SHELL: "1", ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config: cfg });
  const audit = createAuditLogger({ auditDir: cfg.state.auditDir });
  const hub = createAgentHub({ baseDir: path.join(dir, "hub"), defaultCwd: dir, providers: new Map() });

  const baselineRegistry = createToolRegistry({ config: cfg, auth, audit, agentHub: hub });
  const baselineSecret = baselineRegistry.descriptorsFor({ kind: "secret-key" });
  const baselineOAuth = baselineRegistry.descriptorsFor({ kind: "oauth" });

  const peers = [];
  const storeEvents = new EventEmitter();
  const mockStore = {
    listPeers: () => peers,
    onChange: (cb) => {
      storeEvents.on("change", cb);
      return () => storeEvents.off("change", cb);
    },
  };
  const gateway = createPeerMcpGateway({ config: cfg, auth, audit, peerStore: mockStore });
  let listChangedCount = 0;
  const gatewayRegistry = createToolRegistry({
    config: cfg,
    auth,
    audit,
    agentHub: hub,
    peerGateway: gateway,
    onToolsChanged: () => { listChangedCount += 1; },
  });

  // 1. 0 paired devices -> byte-for-byte identical tools/list and instructions
  assert.deepEqual(gatewayRegistry.descriptorsFor({ kind: "secret-key" }), baselineSecret);
  assert.deepEqual(gatewayRegistry.descriptorsFor({ kind: "oauth" }), baselineOAuth);
  assert.equal(gatewayRegistry.getInstructions(), baselineRegistry.getInstructions());
  assert.equal(
    gatewayRegistry.descriptorsFor({ kind: "secret-key" }).every((d) => d.inputSchema.properties.device === undefined),
    true
  );

  // Unknown 'device' rejected in 0-peer mode
  const rejectInSingle = await gatewayRegistry.callTool(
    { params: { name: "computer_status", arguments: { device: "mac" } } },
    { kind: "secret-key" }
  );
  assert.equal(rejectInSingle.isError, true);

  // 2. Add 2 paired devices (including dots in alias to verify schema internal-dot sanitization)
  peers.push(
    {
      deviceId: "mac_23456789abcd",
      alias: "Mac.Studio",
      hostname: "MacStudio.local",
      platform: "darwin",
      online: true,
      transportMode: "direct",
      permission: "readwrite",
    },
    {
      deviceId: "lnx_9876543210ab",
      alias: "BuildBox",
      hostname: "build-01",
      platform: "linux",
      online: false,
      reconnecting: true,
      lastOnlineAt: "2026-12-13T05:00:00.000Z",
      permission: "readonly",
    }
  );
  storeEvents.emit("change");
  assert.ok(listChangedCount >= 1);

  const multiTools = gatewayRegistry.descriptorsFor({ kind: "secret-key" });
  assert.equal(multiTools.length, baselineSecret.length);
  for (const tool of multiTools) {
    const devProp = tool.inputSchema.properties.device;
    assert.ok(devProp, `Expected 'device' property injected on ${tool.name}`);
    assert.equal(devProp.type, "string");
    assert.ok(devProp.description.length <= 140, `device desc too long (${devProp.description.length})`);
    assert.equal(devProp.description.endsWith("."), true);
    assert.equal(devProp.description.slice(0, -1).includes("."), false, `Unexpected internal dot in: ${devProp.description}`);
    assert.ok(devProp.description.includes("mac_23456789abcd"));
    assert.ok(devProp.description.includes("online"));
    assert.ok(devProp.description.includes("reconnecting"));
  }

  // 3. localmcp_info includes devices list & supports device="list"
  const infoRes = (
    await gatewayRegistry.callTool({ params: { name: "localmcp_info", arguments: {} } }, { kind: "secret-key" })
  ).structuredContent;
  assert.equal(infoRes.devices.length, 2);
  assert.equal(infoRes.devices[0].deviceId, "mac_23456789abcd");
  assert.equal(infoRes.devices[0].transportMode, "direct");
  assert.equal(infoRes.devices[1].status, "reconnecting");

  const listOnlyRes = (
    await gatewayRegistry.callTool({ params: { name: "localmcp_info", arguments: { device: "list" } } }, { kind: "secret-key" })
  ).structuredContent;
  assert.equal(listOnlyRes.action, "devices");
  assert.equal(listOnlyRes.count, 2);
  assert.ok(listOnlyRes.self.deviceId);

  // 4. Schema description helper caps cleanly for large device fleets
  const manyPeers = Array.from({ length: 10 }, (_, idx) => ({
    deviceId: `lnx_23456789abc${idx}`,
    alias: `Node.${idx}`,
    online: idx % 2 === 0,
    status: idx % 2 === 0 ? "online" : "offline",
  }));
  const longDesc = buildPeerDeviceDescription(manyPeers);
  assert.ok(longDesc.length <= 140);
  assert.equal(longDesc.endsWith("."), true);
  assert.equal(longDesc.slice(0, -1).includes("."), false);
  assert.ok(longDesc.includes("more."));

  // 5. @device/target parser and permission classifier sanity checks
  assert.deepEqual(parseAgentTargetDevicePrefix("@mac/antigravity"), {
    hasPrefix: true,
    deviceQuery: "mac",
    remainingTarget: "antigravity",
  });
  assert.equal(classifyToolPermission("read_file", { path: "a.txt" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("agent_list", {}).allowedInReadonly, true);
  assert.equal(classifyToolPermission("agent_result", { task_id: "t1" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("agent_result", { task_id: "t1", action: "cancel" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("write_file", { path: "a.txt", content: "x" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("run_command", { command: ["node", "-v"] }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("mouse_click", { x: 1, y: 1 }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("agent_dispatch", { prompt: "do work" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("transfer_file", { action: "stat", path: "a" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("transfer_file", { action: "delete", path: "a" }).allowedInReadonly, false);
  assert.equal(isUiRequestAllowedInReadonly("GET", "/api/ui/sessions").allowed, true);
  assert.equal(isUiRequestAllowedInReadonly("POST", "/api/ui/stream/subscribe").allowed, true);
  assert.equal(isUiRequestAllowedInReadonly("POST", "/api/ui/workspace/file").allowed, false);
  assert.equal(isUiRequestAllowedInReadonly("POST", "/api/ui/sessions/create").allowed, false);
  assert.equal(isUiRequestAllowedInReadonly("POST", "/api/ui/shell/input").allowed, false);

  gateway.close();
  await hub.close();
});

test("dual real server instances route MCP tools, enforce target readonly & allowedRoots locally, handle offline fast, and proxy Web UI HTTP/Range/SSE/WS", async (t) => {
  const dirA = await temporary(t);
  const dirB = await temporary(t);
  const outsideB = await temporary(t);
  await writeFile(path.join(dirA, "local-a.txt"), "from-device-A", "utf8");
  await writeFile(path.join(dirB, "remote-b.txt"), "hello-from-device-B", "utf8");
  await writeFile(path.join(outsideB, "secret-outside.txt"), "forbidden", "utf8");

  const portA = await pickFreePort();
  const portB = await pickFreePort();
  const secretA = `sec-a-${randomUUID()}`;
  const secretB = `sec-b-${randomUUID()}`;

  const envA = {
    PORT: String(portA),
    HOST: "127.0.0.1",
    SECRET_KEY: secretA,
    CONNECTION_MODE: "tunnel",
    PUBLIC_MCP_URL: `http://127.0.0.1:${portA}/mcp`,
    LOCALMCP_INSTANCE_ID: "gateway-test-a",
    LOCALMCP_RUNTIME_DIR: dirA,
    LOCALMCP_UI_DB_PATH: path.join(dirA, "ui-cache.sqlite"),
    HOME: dirA,
    USERPROFILE: dirA,
    APPDATA: dirA,
    LOCAL_CONTROL_ROOTS: dirA,
    ALLOW_WRITES: "1",
    ALLOW_SHELL: "1",
    ALLOW_UNSAFE_SHELL: "1",
    ALLOW_AGENTS: "1",
    MCP_SERVER_NAME: "HostA",
  };
  const envB = {
    PORT: String(portB),
    HOST: "127.0.0.1",
    SECRET_KEY: secretB,
    CONNECTION_MODE: "tunnel",
    PUBLIC_MCP_URL: `http://127.0.0.1:${portB}/mcp`,
    LOCALMCP_INSTANCE_ID: "gateway-test-b",
    LOCALMCP_RUNTIME_DIR: dirB,
    LOCALMCP_UI_DB_PATH: path.join(dirB, "ui-cache.sqlite"),
    HOME: dirB,
    USERPROFILE: dirB,
    APPDATA: dirB,
    LOCAL_CONTROL_ROOTS: dirB,
    ALLOW_WRITES: "1",
    ALLOW_SHELL: "1",
    ALLOW_UNSAFE_SHELL: "1",
    ALLOW_AGENTS: "1",
    MCP_SERVER_NAME: "MacPeerB",
  };

  const srvA = spawnNodeServer(path.join(root, "src", "server.js"), envA, dirA);
  const srvB = spawnNodeServer(path.join(root, "src", "server.js"), envB, dirB);
  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://127.0.0.1:${portB}`;

  t.after(async () => {
    await srvA.stop();
    await srvB.stop();
  });

  const healthA = await waitForHealth(originA);
  const healthB = await waitForHealth(originB);
  const deviceIdA = healthA.deviceId;
  const deviceIdB = healthB.deviceId;
  assert.ok(deviceIdA && deviceIdB && deviceIdA !== deviceIdB);

  // Real Subagent-2 pairing flow: B creates a readonly invite, A joins B via POST /api/peers/join
  const invRes = await fetch(`${originB}/api/peers/invite`, {
    method: "POST",
    headers: { "x-secret-key": secretB, "content-type": "application/json" },
    body: JSON.stringify({ permission: "readonly" }),
  });
  assert.equal(invRes.status, 200);
  const invJson = await invRes.json();
  assert.ok(invJson.uri);

  const joinRes = await fetch(`${originA}/api/peers/join`, {
    method: "POST",
    headers: { "x-secret-key": secretA, "content-type": "application/json" },
    body: JSON.stringify({ uri: invJson.uri, targetOrigin: originB, alias: "mac-b", permission: "full" }),
  });
  assert.equal(joinRes.status, 200);
  const joinJson = await joinRes.json();
  assert.equal(joinJson.ok, true);
  assert.equal(joinJson.remotePermission, "readonly");

  // Also register an unreachable offline device 'router-down' into A's store for offline fail-fast verification
  const offlinePort = await pickFreePort();
  const offlineStoreA = createPeerStore({
    artifactDir: path.join(dirA, ".mcp-artifacts"),
    hubId: deviceIdA,
  });
  offlineStoreA.upsertPeer({
    deviceId: "lnx_off1ine23456",
    alias: "router-down",
    hostname: "nas-box",
    platform: "linux",
    permission: "full",
    outboundToken: generatePeerToken(),
    endpoints: { publicHttpUrl: `http://127.0.0.1:${offlinePort}` },
  });

  // Verify GET /api/peers remains on peersRouter (owner-only pairing API) while GET /api/ui/peers serves UI device selector
  const barePeersRes = await fetch(`${originA}/api/peers`, { headers: { "x-secret-key": secretA } });
  assert.equal(barePeersRes.status, 200);
  let barePeersJson = await barePeersRes.json();
  assert.equal(barePeersJson.self.hubId, deviceIdA);
  assert.equal(Array.isArray(barePeersJson.peers), true);
  const unauthBarePeers = await fetch(`${originA}/api/peers`);
  assert.equal(unauthBarePeers.status, 401);
  let pairedPeer = barePeersJson.peers.find((peer) => peer.alias === "mac-b");
  for (let attempt = 0; attempt < 50 && !pairedPeer?.online; attempt += 1) {
    await delay(100);
    const peersRes = await fetch(`${originA}/api/peers`, { headers: { "x-secret-key": secretA } });
    barePeersJson = await peersRes.json();
    pairedPeer = barePeersJson.peers.find((peer) => peer.alias === "mac-b");
  }
  assert.equal(pairedPeer?.online, true, "Remote peer should be online before exercising tool relay");

  const callMcpA = async (method, params = {}) => {
    const res = await fetch(`${originA}/mcp`, {
      method: "POST",
      headers: {
        "x-secret-key": secretA,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
    });
    assert.equal(res.status, 200);
    return await res.json();
  };

  // 1. tools/list on A now injects 'device'
  const toolsList = (await callMcpA("tools/list")).result.tools;
  const readTool = toolsList.find((item) => item.name === "read_file");
  assert.ok(readTool.inputSchema.properties.device);
  assert.ok(readTool.inputSchema.properties.device.description.includes("mac-b"));

  // 2. Local call still runs on A
  const localRead = (
    await callMcpA("tools/call", { name: "read_file", arguments: { path: "local-a.txt" } })
  ).result;
  assert.equal(localRead.isError, undefined);
  assert.equal(localRead.structuredContent.content, "from-device-A");

  // 3. Remote read_file on B (by alias 'mac-b' and by deviceId) succeeds
  const remoteRead = (
    await callMcpA("tools/call", { name: "read_file", arguments: { device: "mac-b", path: "remote-b.txt" } })
  ).result;
  assert.equal(remoteRead.isError, undefined);
  assert.equal(remoteRead.structuredContent.content, "hello-from-device-B");
  assert.equal(remoteRead.structuredContent.remoteDevice.deviceId, deviceIdB);

  const remoteList = (
    await callMcpA("tools/call", { name: "list_directory", arguments: { device: deviceIdB, path: "." } })
  ).result;
  assert.equal(remoteList.isError, undefined);
  assert.ok(remoteList.structuredContent.entries.some((e) => e.name === "remote-b.txt"));

  const remoteInfo = (
    await callMcpA("tools/call", { name: "localmcp_info", arguments: { device: "mac-b" } })
  ).result;
  assert.equal(remoteInfo.isError, undefined);
  assert.equal(remoteInfo.structuredContent.deviceId, deviceIdB);

  // 4. Target B strictly enforces its OWN allowedRoots
  const outsideRead = (
    await callMcpA("tools/call", {
      name: "read_file",
      arguments: { device: "mac-b", path: path.join(outsideB, "secret-outside.txt") },
    })
  ).result;
  assert.equal(outsideRead.isError, true);
  assert.match(outsideRead.content[0].text, /outside LOCAL_CONTROL_ROOTS/i);

  // 5. Target B enforces local 'readonly' permission even though A's config says 'readwrite'
  for (const [toolName, args] of [
    ["write_file", { device: "mac-b", path: "pwn.txt", content: "nope" }],
    ["run_command", { device: "mac-b", command: [process.execPath, "-e", "console.log(1)"] }],
    ["desktop_act", { device: "mac-b", tool: "click", arguments: {} }],
    ["agent_dispatch", { target: "@mac-b/antigravity", prompt: "write code" }],
  ]) {
    const blocked = (await callMcpA("tools/call", { name: toolName, arguments: args })).result;
    assert.equal(blocked.isError, true, `Expected ${toolName} to be blocked on readonly peer`);
    assert.equal(blocked.structuredContent.code, "PEER_PERMISSION_DENIED");
  }

  // 6. Offline/unreachable device fails fast with structured explanation and never hangs
  const t0 = Date.now();
  const offlineRes = (
    await callMcpA("tools/call", { name: "read_file", arguments: { device: "router-down", path: "x.txt" } })
  ).result;
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(offlineRes.isError, true);
  assert.ok(["PEER_OFFLINE", "PEER_RECONNECTING"].includes(offlineRes.structuredContent.code));
  assert.match(offlineRes.content[0].text, /offline|reconnect/i);

  // 7. Web UI proxy while B is 'readonly': list peers, bootstrap, workspace file + Range, SSE, WS, and block mutating POST
  const uiPeersRes = await fetch(`${originA}/api/ui/peers`, { headers: { "x-secret-key": secretA } });
  assert.equal(uiPeersRes.status, 200);
  const uiPeersJson = await uiPeersRes.json();
  assert.equal(uiPeersJson.self.deviceId, deviceIdA);
  assert.equal(uiPeersJson.count, 2);

  const bootProxyRes = await fetch(`${originA}/api/peers/${deviceIdB}/ui/bootstrap`, {
    headers: { "x-secret-key": secretA },
  });
  assert.equal(bootProxyRes.status, 200);
  assert.equal(bootProxyRes.headers.get("x-localmcp-peer-device"), deviceIdB);
  const bootProxyJson = await bootProxyRes.json();
  assert.equal(bootProxyJson.deviceId, deviceIdB);
  assert.equal(bootProxyJson.peerPermission, "readonly");
  assert.equal(bootProxyJson.capabilities.writes, false);

  // Query param ?device= and header x-localmcp-device also route transparently
  const viaHeaderRes = await fetch(`${originA}/api/ui/workspace/files?cwd=${encodeURIComponent(dirB)}`, {
    headers: { "x-secret-key": secretA, "x-localmcp-device": "mac-b" },
  });
  assert.equal(viaHeaderRes.status, 200);
  const viaHeaderJson = await viaHeaderRes.json();
  assert.equal(viaHeaderJson.writable, false);
  assert.ok(viaHeaderJson.entries.some((e) => e.name === "remote-b.txt"));

  const rangeRes = await fetch(
    `${originA}/api/ui/workspace/file-raw?device=${encodeURIComponent(deviceIdB)}&path=${encodeURIComponent(path.join(dirB, "remote-b.txt"))}`,
    { headers: { "x-secret-key": secretA, Range: "bytes=0-4" } }
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(await rangeRes.text(), "hello");

  const deniedWriteUi = await fetch(`${originA}/api/peers/${deviceIdB}/ui/workspace/file`, {
    method: "POST",
    headers: { "x-secret-key": secretA, "content-type": "application/json" },
    body: JSON.stringify({ path: path.join(dirB, "blocked.txt"), content: "x" }),
  });
  assert.equal(deniedWriteUi.status, 403);
  assert.equal((await deniedWriteUi.json()).code, "PEER_PERMISSION_DENIED");

  // Unreachable peer returns 503 cleanly on Web UI proxy
  const offlineUiRes = await fetch(`${originA}/api/peers/router-down/ui/bootstrap`, {
    headers: { "x-secret-key": secretA },
  });
  assert.equal(offlineUiRes.status, 503);
  assert.ok(["PEER_OFFLINE", "PEER_RECONNECTING"].includes((await offlineUiRes.json()).code));

  // Live SSE stream via /api/peers/:deviceId/ui/stream
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${originA}/api/peers/${deviceIdB}/ui/stream`, {
    headers: { "x-secret-key": secretA },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(String(sseRes.headers.get("content-type") || ""), /text\/event-stream/);
  const sseReader = sseRes.body.getReader();
  const firstChunk = await sseReader.read();
  const sseText = Buffer.from(firstChunk.value).toString("utf8");
  assert.match(sseText, /"type":"connected"/);
  sseAbort.abort();

  // Live WebSocket proxy via /api/peers/:deviceId/ui/ws
  const wsClient = await createTestWsClient(`ws://127.0.0.1:${portA}/api/peers/${deviceIdB}/ui/ws`, {
    "x-secret-key": secretA,
  });
  try {
    const connMsg = await wsClient.nextJson();
    assert.equal(connMsg.type, "connected");
    wsClient.sendJson({ type: "ping", ts: 12345 });
    const pongMsg = await wsClient.nextJson();
    assert.equal(pongMsg.type, "pong");
    assert.equal(pongMsg.ts, 12345);
    wsClient.sendJson({ type: "subscribe", sessionId: "" });
    const subMsg = await wsClient.nextJson();
    assert.equal(subMsg.type, "subscribed");
  } finally {
    wsClient.close();
  }

  // 8. Upgrade B's permission for A to 'full' via PATCH /api/peers/:deviceId, then verify write_file, run_command, and Web UI shell work on B
  const upgradeRes = await fetch(`${originB}/api/peers/${encodeURIComponent(deviceIdA)}`, {
    method: "PATCH",
    headers: { "x-secret-key": secretB, "content-type": "application/json" },
    body: JSON.stringify({ permission: "full" }),
  });
  assert.equal(upgradeRes.status, 200);
  assert.equal((await upgradeRes.json()).peer.permission, "full");

  const remoteWrite = (
    await callMcpA("tools/call", {
      name: "write_file",
      arguments: { device: "mac-b", path: "created-from-a.txt", content: "ok-rw", mode: "create" },
    })
  ).result;
  assert.equal(remoteWrite.isError, undefined);
  assert.equal(await readFile(path.join(dirB, "created-from-a.txt"), "utf8"), "ok-rw");

  const remoteCmd = (
    await callMcpA("tools/call", {
      name: "run_command",
      arguments: { device: "mac-b", command: [process.execPath, "-e", "process.stdout.write('cmd-on-B')"] },
    })
  ).result;
  assert.equal(remoteCmd.isError, undefined);
  assert.equal(remoteCmd.structuredContent.stdout.text, "cmd-on-B");

  // 9. Official @modelcontextprotocol/sdk Client over StreamableHTTPClientTransport works end-to-end
  const mcpClient = new Client({ name: "gateway-sdk-test", version: "1.0.0" });
  try {
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL(`${originA}/mcp`), {
        requestInit: { headers: { "x-secret-key": secretA } },
      })
    );
    const listedSdk = await mcpClient.listTools();
    assert.ok(listedSdk.tools.some((item) => item.name === "read_file" && item.inputSchema.properties.device));
    const sdkRead = await mcpClient.callTool({
      name: "read_file",
      arguments: { device: "mac-b", path: "created-from-a.txt" },
    });
    assert.equal(sdkRead.isError, undefined);
    assert.equal(sdkRead.structuredContent.content, "ok-rw");
  } finally {
    await mcpClient.close();
  }

  // 10. Web UI remote shell lifecycle over /api/peers/:deviceId/ui/shell/* in readwrite mode
  const shellOpenRes = await fetch(`${originA}/api/peers/${deviceIdB}/ui/shell/open`, {
    method: "POST",
    headers: { "x-secret-key": secretA, "content-type": "application/json" },
    body: JSON.stringify({ cwd: dirB, title: "Remote Shell B" }),
  });
  assert.equal(shellOpenRes.status, 200);
  const shellId = (await shellOpenRes.json()).shell.id;
  assert.ok(shellId);
  const shellInputRes = await fetch(`${originA}/api/peers/${deviceIdB}/ui/shell/input`, {
    method: "POST",
    headers: { "x-secret-key": secretA, "content-type": "application/json" },
    body: JSON.stringify({ id: shellId, data: "echo remote_shell_ok\n" }),
  });
  assert.equal(shellInputRes.status, 200);
  let shellOut = "";
  for (let i = 0; i < 20; i += 1) {
    await delay(150);
    const outRes = await fetch(`${originA}/api/peers/${deviceIdB}/ui/shell/output?id=${encodeURIComponent(shellId)}&since=0`, {
      headers: { "x-secret-key": secretA },
    });
    const outJson = await outRes.json();
    shellOut = (outJson.chunks || []).map((c) => c.data || "").join("");
    if (shellOut.includes("remote_shell_ok")) break;
  }
  assert.match(shellOut, /remote_shell_ok/);
  await fetch(`${originA}/api/peers/${deviceIdB}/ui/shell/close`, {
    method: "POST",
    headers: { "x-secret-key": secretA, "content-type": "application/json" },
    body: JSON.stringify({ id: shellId }),
  });

  // 11. When B shuts down, MCP read fails fast with PEER_OFFLINE and keeps local A healthy
  await srvB.stop();
  const droppedRes = (
    await callMcpA("tools/call", { name: "read_file", arguments: { device: "mac-b", path: "remote-b.txt" } })
  ).result;
  assert.equal(droppedRes.isError, true);
  assert.ok(["PEER_OFFLINE", "PEER_RECONNECTING"].includes(droppedRes.structuredContent.code));
  // Local MCP connection stays healthy right after remote failure
  const localAfterDrop = (
    await callMcpA("tools/call", { name: "read_file", arguments: { path: "local-a.txt" } })
  ).result;
  assert.equal(localAfterDrop.isError, undefined);
  assert.equal(localAfterDrop.structuredContent.content, "from-device-A");
});

test("PeerTransportManager adapter routes @device/agent dispatch & agent_result across peers and enforces target local readonly", async (t) => {
  const dirA = await temporary(t);
  const dirB = await temporary(t);
  const convIdB = "22222222-3333-4444-5555-666666666666";

  const cfgA = createRuntimeConfig({
    cwd: dirA,
    env: { SECRET_KEY: "key-a", ALLOW_WRITES: "1", ALLOW_SHELL: "1", ALLOW_AGENTS: "1", LOCALMCP_INSTANCE_ID: "instA" },
  });
  const cfgB = createRuntimeConfig({
    cwd: dirB,
    env: { SECRET_KEY: "key-b", ALLOW_WRITES: "1", ALLOW_SHELL: "1", ALLOW_AGENTS: "1", LOCALMCP_INSTANCE_ID: "instB" },
  });
  const authA = createAuthService({ config: cfgA });
  const authB = createAuthService({ config: cfgB });
  const auditA = createAuditLogger({ auditDir: cfgA.state.auditDir });
  const auditB = createAuditLogger({ auditDir: cfgB.state.auditDir });

  const agAdapterB = createAntigravityAdapter({
    findLsExe: () => "mock_ls",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54998, csrfToken: "csrf-b" }),
    brainDir: path.join(dirB, "brain"),
    execAgentApi: async (_file, args) => {
      if (args[1] === "new-conversation") {
        return { stdout: JSON.stringify({ response: { newConversation: { conversationId: convIdB } } }), stderr: "" };
      }
      return { stdout: "dispatched-on-B", stderr: "" };
    },
  });
  const hubA = createAgentHub({ baseDir: path.join(dirA, "hub"), defaultCwd: dirA, providers: new Map() });
  const hubB = createAgentHub({
    baseDir: path.join(dirB, "hub"),
    defaultCwd: dirB,
    providers: new Map([["antigravity", agAdapterB]]),
  });

  // Simulated PeerTransportManager connecting A and B
  let peerBPermissionForA = "readwrite";
  const storeA = {
    listPeers: () => [
      {
        deviceId: cfgB.state.deviceId,
        alias: "mac",
        hostname: "MacMini",
        platform: "darwin",
        online: true,
        transportMode: "relay",
      },
    ],
  };
  const storeB = {
    listPeers: () => [
      {
        deviceId: cfgA.state.deviceId,
        alias: "win",
        online: true,
        get permission() {
          return peerBPermissionForA;
        },
      },
    ],
  };

  let bRpcHandler = null;
  const mockTransportA = {
    async sendRpc(targetId, rpcPayload) {
      assert.equal(targetId, cfgB.state.deviceId);
      return bRpcHandler(rpcPayload, { peerDeviceId: cfgA.state.deviceId });
    },
  };
  const mockTransportB = {
    setRpcHandler(fn) {
      bRpcHandler = fn;
    },
  };

  const gwA = createPeerMcpGateway({ config: cfgA, auth: authA, audit: auditA, peerStore: storeA, transportAdapter: mockTransportA });
  const gwB = createPeerMcpGateway({ config: cfgB, auth: authB, audit: auditB, peerStore: storeB, transportAdapter: mockTransportB });

  const regA = createToolRegistry({ config: cfgA, auth: authA, audit: auditA, agentHub: hubA, peerGateway: gwA });
  const regB = createToolRegistry({ config: cfgB, auth: authB, audit: auditB, agentHub: hubB, peerGateway: gwB });
  const uiB = createUiRouter({
    config: cfgB,
    auth: authB,
    audit: auditB,
    agentHub: hubB,
    peerGateway: gwB,
    homeDir: dirB,
    dbPath: path.join(dirB, "ui-cache.sqlite"),
  });
  gwA.attach({ registry: regA });
  gwB.attach({ registry: regB, uiRouter: uiB });

  // 1. @mac/antigravity dispatch routes cleanly through PeerTransportManager
  const disp = await regA.callTool(
    { params: { name: "agent_dispatch", arguments: { target: "@mac/antigravity", prompt: "Inspect build" } } },
    { kind: "secret-key", caller: { id: "codex:local-a" } }
  );
  assert.equal(disp.isError, undefined);
  assert.equal(disp.structuredContent.task.engine, "antigravity");
  assert.equal(disp.structuredContent.task.sessionId, convIdB);
  assert.equal(disp.structuredContent.remoteDevice.deviceId, cfgB.state.deviceId);
  assert.equal(disp.structuredContent.remoteDevice.transportMode, "relay");

  // 2. agent_list & agent_result route to B
  const listB = await regA.callTool(
    { params: { name: "agent_list", arguments: { device: "mac" } } },
    { kind: "secret-key" }
  );
  assert.equal(listB.isError, undefined);
  assert.ok(listB.structuredContent.engines.some((e) => e.engine === "antigravity"));

  const taskId = disp.structuredContent.task.taskId;
  const pollB = await regA.callTool(
    { params: { name: "agent_result", arguments: { device: "mac", task_id: taskId } } },
    { kind: "secret-key" }
  );
  assert.equal(pollB.isError, undefined);
  assert.equal(pollB.structuredContent.task.taskId, taskId);

  // 3. Flip B's local permission for A to 'readonly' -> agent_dispatch is blocked on B, while agent_result(get) still works!
  peerBPermissionForA = "readonly";
  const blockedDispatch = await regA.callTool(
    { params: { name: "agent_dispatch", arguments: { target: "@mac/antigravity", prompt: "Modify repo" } } },
    { kind: "secret-key" }
  );
  assert.equal(blockedDispatch.isError, true);
  assert.equal(blockedDispatch.structuredContent.code, "PEER_PERMISSION_DENIED");

  const stillAllowedList = await regA.callTool(
    { params: { name: "agent_list", arguments: { device: "mac" } } },
    { kind: "secret-key" }
  );
  assert.equal(stillAllowedList.isError, undefined);

  const stillAllowedResult = await regA.callTool(
    { params: { name: "agent_result", arguments: { device: "mac", task_id: taskId } } },
    { kind: "secret-key" }
  );
  assert.equal(stillAllowedResult.isError, undefined);

  // 4. Tunnel-only PeerTransportManager (no direct URL) proxies UI HTTP over ui/http RPC & respects readonly
  const fakeReqPing = Object.assign(new EventEmitter(), {
    method: "GET",
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  });
  let pingResp = null;
  await gwA.handleUiProxyRequest(fakeReqPing, {
    writeHead(code, hdrs) { pingResp = { code, hdrs, chunks: [] }; },
    end(buf) { pingResp.body = JSON.parse(Buffer.from(buf).toString("utf8")); },
  }, new URL("http://localhost/api/peers/mac/ui/ping"), {
    checkSameOriginPost: () => true,
    isUiAuthenticated: () => true,
  });
  assert.equal(pingResp.code, 200);
  assert.equal(pingResp.body.ok, true);

  const fakeReqPost = Object.assign(new EventEmitter(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from(JSON.stringify({ path: path.join(dirB, "blocked.txt"), content: "x" }));
    },
  });
  let postResp = null;
  await gwA.handleUiProxyRequest(fakeReqPost, {
    writeHead(code, hdrs) { postResp = { code, hdrs }; },
    end(buf) { postResp.body = JSON.parse(Buffer.from(buf).toString("utf8")); },
  }, new URL("http://localhost/api/peers/mac/ui/workspace/file"), {
    checkSameOriginPost: () => true,
    isUiAuthenticated: () => true,
  });
  assert.equal(postResp.code, 403);
  assert.equal(postResp.body.code, "PEER_PERMISSION_DENIED");

  gwA.close();
  gwB.close();
  uiB.close();
  await hubA.close();
  await hubB.close();
});

test("real createPeerStore + PeerTransportManager live tunnel routes MCP RPC, Range 206, PeerStream SSE & WS, and fails fast with PEER_RECONNECTING", async (t) => {
  const dirA = await temporary(t);
  const dirB = await temporary(t);
  await writeFile(path.join(dirB, "p2p-secret.txt"), "p2p-hello-world", "utf8");

  const cfgA = createRuntimeConfig({
    cwd: dirA,
    env: {
      SECRET_KEY: "p2p-sec-a",
      CONNECTION_MODE: "tunnel",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_AGENTS: "1",
      LOCALMCP_INSTANCE_ID: "p2p-inst-a",
    },
  });
  const cfgB = createRuntimeConfig({
    cwd: dirB,
    env: {
      SECRET_KEY: "p2p-sec-b",
      CONNECTION_MODE: "tunnel",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_AGENTS: "1",
      LOCALMCP_INSTANCE_ID: "p2p-inst-b",
    },
  });

  const storeA = createPeerStore({ config: cfgA, artifactDir: path.join(dirA, ".mcp-artifacts") });
  const storeB = createPeerStore({ config: cfgB, artifactDir: path.join(dirB, ".mcp-artifacts") });
  const authA = createAuthService({ config: cfgA, peerStore: storeA });
  const authB = createAuthService({ config: cfgB, peerStore: storeB });
  const auditA = createAuditLogger({ auditDir: cfgA.state.auditDir });
  const auditB = createAuditLogger({ auditDir: cfgB.state.auditDir });
  const hubA = createAgentHub({ baseDir: path.join(dirA, "hub"), defaultCwd: dirA, providers: new Map() });
  const hubB = createAgentHub({ baseDir: path.join(dirB, "hub"), defaultCwd: dirB, providers: new Map() });

  const sharedToken = generatePeerToken();
  const idA = cfgA.state.deviceId;
  const idB = cfgB.state.deviceId;

  // Store records deliberately have NO HTTP/WS URLs so gateway MUST route exclusively over PeerTransportManager!
  storeA.upsertPeer({
    deviceId: idB,
    alias: "mac-p2p",
    hostname: "MacBook-P2P",
    platform: "darwin",
    permission: "full",
    peerToken: sharedToken,
    outboundToken: sharedToken,
  });
  storeB.upsertPeer({
    deviceId: idA,
    alias: "win-p2p",
    hostname: "Win-P2P",
    platform: "win32",
    permission: "readonly",
    peerToken: sharedToken,
    outboundToken: sharedToken,
  });

  const transportB = createPeerTransportManager({
    localDeviceId: idB,
    hubId: idB,
    directHost: "127.0.0.1",
    directPort: 0,
    enableLanDiscovery: false,
    enableIpv6: false,
    enableUdpPunch: false,
    lanDiscoveryPort: 0,
    nicPollIntervalMs: 60_000,
    networkInterfacesFn: () => ({}),
  });
  const transportA = createPeerTransportManager({
    localDeviceId: idA,
    hubId: idA,
    directHost: "127.0.0.1",
    directPort: 0,
    enableLanDiscovery: false,
    enableIpv6: false,
    enableUdpPunch: false,
    lanDiscoveryPort: 0,
    nicPollIntervalMs: 60_000,
    networkInterfacesFn: () => ({}),
  });

  const gwA = createPeerMcpGateway({ config: cfgA, auth: authA, audit: auditA, peerStore: storeA, transportAdapter: transportA });
  const gwB = createPeerMcpGateway({ config: cfgB, auth: authB, audit: auditB, peerStore: storeB, transportAdapter: transportB });
  const regA = createToolRegistry({ config: cfgA, auth: authA, audit: auditA, agentHub: hubA, peerGateway: gwA });
  const regB = createToolRegistry({ config: cfgB, auth: authB, audit: auditB, agentHub: hubB, peerGateway: gwB });
  const uiA = createUiRouter({ config: cfgA, auth: authA, audit: auditA, agentHub: hubA, peerStore: storeA, peerGateway: gwA, homeDir: dirA, dbPath: path.join(dirA, "ui.sqlite") });
  const uiB = createUiRouter({ config: cfgB, auth: authB, audit: auditB, agentHub: hubB, peerStore: storeB, peerGateway: gwB, homeDir: dirB, dbPath: path.join(dirB, "ui.sqlite") });
  gwA.attach({ registry: regA, uiRouter: uiA, transportAdapter: transportA });
  gwB.attach({ registry: regB, uiRouter: uiB, transportAdapter: transportB });

  const httpSrvA = createHttpServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void uiA.handle(req, res, u).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404).end();
      }
    });
  });
  httpSrvA.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (!uiA.handleUpgrade(req, socket, head, u)) socket.destroy();
  });

  t.after(async () => {
    httpSrvA.closeAllConnections?.();
    await new Promise((r) => httpSrvA.close(r));
    gwA.close();
    gwB.close();
    uiA.close();
    uiB.close();
    await transportA.close();
    await transportB.close();
    await hubA.close();
    await hubB.close();
  });

  await new Promise((r) => httpSrvA.listen(0, "127.0.0.1", r));
  const portHttpA = httpSrvA.address().port;
  const originHttpA = `http://127.0.0.1:${portHttpA}`;

  await transportB.start();
  await transportA.start();
  transportB.upsertPeer({ deviceId: idA, peerToken: sharedToken }, { autoConnect: false });
  transportA.upsertPeer({
    deviceId: idB,
    peerToken: sharedToken,
    lanCandidates: [{ ip: "127.0.0.1", port: transportB.directPort }],
  });

  const waitUntil = async (fn, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return;
      await delay(30);
    }
    throw new Error("Timed out waiting for PeerTransportManager condition");
  };
  await waitUntil(() => transportA.getPeerLinkState(idB).connected);

  // 1. Live gateway state reflects P2P direct LAN tier
  const peersList = gwA.listPeers();
  assert.equal(peersList.length, 1);
  assert.equal(peersList[0].online, true);
  assert.equal(peersList[0].status, "online");
  assert.equal(peersList[0].transportMode, "direct");
  assert.equal(peersList[0].tier, "lan");

  // 2. MCP read_file tunnels over live PeerTransportManager.sendRpc
  const readRes = await regA.callTool(
    { params: { name: "read_file", arguments: { device: "mac-p2p", path: "p2p-secret.txt" } } },
    { kind: "secret-key" }
  );
  assert.equal(readRes.isError, undefined);
  assert.equal(readRes.structuredContent.content, "p2p-hello-world");

  // 3. Target B locally blocks write_file in readonly, then allows after storeB.updatePeer('full')
  const deniedWrite = await regA.callTool(
    { params: { name: "write_file", arguments: { device: "mac-p2p", path: "blocked.txt", content: "no", mode: "create" } } },
    { kind: "secret-key" }
  );
  assert.equal(deniedWrite.isError, true);
  assert.equal(deniedWrite.structuredContent.code, "PEER_PERMISSION_DENIED");

  storeB.updatePeer(idA, { permission: "full" });
  const allowedWrite = await regA.callTool(
    { params: { name: "write_file", arguments: { device: "mac-p2p", path: "ok-p2p.txt", content: "written-p2p", mode: "create" } } },
    { kind: "secret-key" }
  );
  assert.equal(allowedWrite.isError, undefined);
  assert.equal(await readFile(path.join(dirB, "ok-p2p.txt"), "utf8"), "written-p2p");

  // 4. Web UI Range 206 over ui/http RPC + PeerStream SSE + PeerStream WebSocket with zero HTTP endpoint on B
  const rangeRes = await fetch(
    `${originHttpA}/api/peers/mac-p2p/ui/workspace/file-raw?path=${encodeURIComponent(path.join(dirB, "p2p-secret.txt"))}`,
    { headers: { "x-secret-key": "p2p-sec-a", Range: "bytes=0-8" } }
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(await rangeRes.text(), "p2p-hello");

  const sseAbort = new AbortController();
  const sseRes = await fetch(`${originHttpA}/api/peers/mac-p2p/ui/stream`, {
    headers: { "x-secret-key": "p2p-sec-a" },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body.getReader();
  const sseChunk = await sseReader.read();
  assert.match(Buffer.from(sseChunk.value).toString("utf8"), /"type":"connected"/);
  sseAbort.abort();
  try { await sseReader.cancel(); } catch {}

  const wsClient = await createTestWsClient(`ws://127.0.0.1:${portHttpA}/api/peers/mac-p2p/ui/ws`, {
    "x-secret-key": "p2p-sec-a",
  });
  try {
    const conn = await wsClient.nextJson();
    assert.equal(conn.type, "connected");
    wsClient.sendJson({ type: "ping", ts: 777 });
    const pong = await wsClient.nextJson();
    assert.equal(pong.type, "pong");
    assert.equal(pong.ts, 777);
  } finally {
    wsClient.close();
  }

  // 5. Disconnect B -> link becomes reconnecting -> gateway fails fast with PEER_RECONNECTING without hanging
  await transportB.close();
  await waitUntil(() => !transportA.getPeerLinkState(idB).connected);
  assert.equal(gwA.listPeers()[0].status, "reconnecting");

  const tFail = Date.now();
  const reconnectingRes = await regA.callTool(
    { params: { name: "read_file", arguments: { device: "mac-p2p", path: "p2p-secret.txt" } } },
    { kind: "secret-key" }
  );
  assert.ok(Date.now() - tFail < 1500);
  assert.equal(reconnectingRes.isError, true);
  assert.equal(reconnectingRes.structuredContent.code, "PEER_RECONNECTING");

  const uiReconnectRes = await fetch(`${originHttpA}/api/peers/mac-p2p/ui/bootstrap`, {
    headers: { "x-secret-key": "p2p-sec-a" },
  });
  assert.equal(uiReconnectRes.status, 503);
  assert.equal((await uiReconnectRes.json()).code, "PEER_RECONNECTING");
});

test("dual isolated real server.js instances auto-connect via directional direct LAN WS, stay online with discovery closed, filter TUN IPs, and survive abrupt WS proxy disconnects", async (t) => {
  // 1. TUN fake-IP (198.18.0.0/15) & link-local filtering + physical NIC priority
  const fakeIfaces = () => ({
    "Meta TUN": [{ address: "198.18.0.1", netmask: "255.254.0.0", family: "IPv4", internal: false }],
    "vEthernet (WSL)": [{ address: "172.23.96.1", netmask: "255.255.240.0", family: "IPv4", internal: false }],
    "Wi-Fi": [{ address: "192.168.18.6", netmask: "255.255.255.0", family: "IPv4", internal: false }],
    "LinkLocal": [{ address: "169.254.10.2", netmask: "255.255.0.0", family: "IPv4", internal: false }],
  });
  const storeNet = collectStoreNetworkCandidates({ port: 24892, interfacesFn: fakeIfaces });
  assert.deepEqual(storeNet.lanAddresses, ["192.168.18.6:24892", "172.23.96.1:24892"]);
  const trNet = collectTransportNetworkCandidates({ directPort: 45123, networkInterfacesFn: fakeIfaces });
  assert.deepEqual(trNet.lanIps, ["192.168.18.6", "172.23.96.1"]);
  if (collectStoreNetworkCandidates({ port: 1 }).lanAddresses.length === 0) {
    t.skip("No routable LAN interface is available for the direct-peer integration test");
    return;
  }

  // 2. Public HTTPS HTTP-only fallback reports transportMode='relay' honestly (never 'direct')
  const tmpCfgDir = await temporary(t);
  const cfgHonest = createRuntimeConfig({
    cwd: tmpCfgDir,
    env: { SECRET_KEY: "honest-sec", CONNECTION_MODE: "tunnel", LOCALMCP_INSTANCE_ID: "honest-inst" },
  });
  const storeHonest = createPeerStore({ config: cfgHonest, artifactDir: path.join(tmpCfgDir, ".mcp-artifacts") });
  storeHonest.upsertPeer({
    deviceId: "mac_relayonly01",
    alias: "RemoteMac",
    hostname: "remote-mac.local",
    platform: "darwin",
    permission: "full",
    peerToken: generatePeerToken(),
    outboundToken: generatePeerToken(),
    endpoints: { publicHttpUrl: "https://mcp-remote.example.com", publicWsUrl: "wss://mcp-remote.example.com" },
  });
  const gwHonest = createPeerMcpGateway({
    config: cfgHonest,
    auth: createAuthService({ config: cfgHonest, peerStore: storeHonest }),
    peerStore: storeHonest,
  });
  assert.equal(gwHonest.listPeers()[0].transportMode, "relay");
  gwHonest.close();

  // 3. Two fresh isolated real src/server.js instances with asymmetric invite/join pairing
  const dirA = await temporary(t);
  const dirB = await temporary(t);
  await writeFile(path.join(dirA, "from-a.txt"), "alpha-payload", "utf8");
  await writeFile(path.join(dirB, "from-b.txt"), "beta-payload", "utf8");

  const portA = await pickFreePort();
  const portB = await pickFreePort();
  const secretA = `iso-sec-a-${randomUUID()}`;
  const secretB = `iso-sec-b-${randomUUID()}`;

  const mkEnv = (port, secret, dir, id, name) => ({
    PORT: String(port),
    HOST: "127.0.0.1",
    SECRET_KEY: secret,
    CONNECTION_MODE: "tunnel",
    PUBLIC_MCP_URL: `http://127.0.0.1:${port}/mcp`,
    LOCALMCP_INSTANCE_ID: id,
    LOCALMCP_RUNTIME_DIR: dir,
    LOCALMCP_UI_DB_PATH: path.join(dir, "ui.sqlite"),
    LOCAL_MCP_PEER_DIRECT_PORT: "0",
    LOCAL_MCP_PEER_UDP_PORT: "0",
    LOCAL_MCP_PEER_LAN_DISCOVERY_PORT: "0",
    LOCAL_MCP_PEER_DISABLE_UDP_PUNCH: "1",
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCAL_CONTROL_ROOTS: dir,
    ALLOW_WRITES: "1",
    ALLOW_SHELL: "1",
    ALLOW_AGENTS: "1",
    MCP_SERVER_NAME: name,
  });

  const srvA = spawnNodeServer(path.join(root, "src", "server.js"), mkEnv(portA, secretA, dirA, "iso-a", "IsoWinA"), dirA);
  const srvB = spawnNodeServer(path.join(root, "src", "server.js"), mkEnv(portB, secretB, dirB, "iso-b", "IsoMacB"), dirB);
  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://127.0.0.1:${portB}`;

  t.after(async () => {
    await srvA.stop();
    await srvB.stop();
  });

  const waitHealth = async (origin, srv) => {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${origin}/health`);
        if (r.ok) return await r.json();
      } catch {}
      await delay(80);
    }
    throw new Error(`Server ${origin} did not become ready. Logs:\n${srv.getLogs()}`);
  };
  const [healthA, healthB] = await Promise.all([waitHealth(originA, srvA), waitHealth(originB, srvB)]);

  // Wait briefly for peerTransport.start() to bind directPort on both servers
  const waitDirectPort = async (origin, secret) => {
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      const r = await fetch(`${origin}/api/peers`, { headers: { "x-secret-key": secret } });
      const j = await r.json();
      if (j.self?.endpoints?.directPort > 0) return j.self.endpoints;
      await delay(60);
    }
    throw new Error(`directPort did not start on ${origin}`);
  };
  const [epA, epB] = await Promise.all([waitDirectPort(originA, secretA), waitDirectPort(originB, secretB)]);
  assert.ok(epA.directPort > 0);
  assert.ok(epB.directPort > 0);

  // Pair A -> B using real asymmetric invite/join flow (tokens on A and B are distinct)
  const invRes = await fetch(`${originB}/api/peers/invite`, {
    method: "POST",
    headers: { "x-secret-key": secretB, "content-type": "application/json" },
    body: JSON.stringify({ permission: "full" }),
  });
  assert.equal(invRes.status, 200);
  const invJson = await invRes.json();

  const joinRes = await fetch(`${originA}/api/peers/join`, {
    method: "POST",
    headers: { "x-secret-key": secretA, "content-type": "application/json" },
    body: JSON.stringify({ uri: invJson.uri, targetOrigin: originB, permission: "full" }),
  });
  assert.equal(joinRes.status, 200);

  // Wait for BOTH servers to auto-connect live peerTransport with discovery CLOSED
  const waitLivePeer = async (origin, secret, targetId) => {
    const deadline = Date.now() + 8_000;
    let last = null;
    while (Date.now() < deadline) {
      const r = await fetch(`${origin}/api/peers`, { headers: { "x-secret-key": secret } });
      const j = await r.json();
      const p = (j.peers || []).find((item) => item.deviceId === targetId);
      last = { discoveryActive: j.discovery?.active, peer: p };
      if (p?.online && p?.transportMode === "direct") return last;
      await delay(80);
    }
    throw new Error(`Peer ${targetId} did not become live direct on ${origin}: ${JSON.stringify(last)}`);
  };

  const [liveOnA, liveOnB] = await Promise.all([
    waitLivePeer(originA, secretA, healthB.deviceId),
    waitLivePeer(originB, secretB, healthA.deviceId),
  ]);
  assert.equal(liveOnA.discoveryActive, false);
  assert.equal(liveOnA.peer.online, true);
  assert.equal(liveOnA.peer.directLan, true);
  assert.equal(liveOnA.peer.transportMode, "direct");
  assert.equal(liveOnB.discoveryActive, false);
  assert.equal(liveOnB.peer.online, true);
  assert.equal(liveOnB.peer.directLan, true);
  assert.equal(liveOnB.peer.transportMode, "direct");

  const callMcp = async (origin, secret, name, args) => {
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-secret-key": secret,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    return body.result;
  };

  // Bidirectional MCP calls + metadata version/capabilities propagation
  const infoA = (await callMcp(originA, secretA, "localmcp_info", { device: "list" })).structuredContent;
  assert.equal(infoA.devices[0].online, true);
  assert.equal(infoA.devices[0].transportMode, "direct");
  assert.equal(infoA.devices[0].tier, "lan");
  assert.ok(infoA.devices[0].version, "remote version should be populated from hello handshake");
  assert.ok(infoA.devices[0].capabilities, "remote capabilities should be populated from hello handshake");

  const [readAB, readBA] = await Promise.all([
    callMcp(originA, secretA, "read_file", { device: healthB.deviceId, path: "from-b.txt" }),
    callMcp(originB, secretB, "read_file", { device: healthA.deviceId, path: "from-a.txt" }),
  ]);
  assert.equal(readAB.structuredContent.content, "beta-payload");
  assert.equal(readBA.structuredContent.content, "alpha-payload");

  // 4-way concurrent MCP calls succeed fast over live LAN direct link
  const tConc = Date.now();
  const concResults = await Promise.all([1, 2, 3, 4].map(() =>
    callMcp(originA, secretA, "computer_status", { device: healthB.deviceId })
  ));
  for (const r of concResults) {
    assert.equal(r.isError, undefined);
    assert.equal(r.structuredContent.deviceId, healthB.deviceId);
  }
  assert.ok(Date.now() - tConc < 5000, "4-way LAN direct concurrency should finish well under 5s");

  // Abrupt WS proxy disconnect does NOT crash either server
  const ws = await createTestWsClient(`ws://127.0.0.1:${portA}/api/peers/${healthB.deviceId}/ui/ws`, {
    "x-secret-key": secretA,
  });
  const firstMsg = await ws.nextJson();
  assert.equal(firstMsg.type, "connected");
  ws.close();
  await delay(250);

  const afterWsA = await callMcp(originA, secretA, "computer_status", { device: healthB.deviceId });
  assert.equal(afterWsA.structuredContent.deviceId, healthB.deviceId);

  // Active UU-Remote-style telemetry probe: POST /api/peers/:deviceId/ping returns live RTT, IPs, uptime, version, OS
  const pingRes = await fetch(`${originA}/api/peers/${encodeURIComponent(healthB.deviceId)}/ping`, {
    method: "POST",
    headers: { "x-secret-key": secretA },
  });
  assert.equal(pingRes.status, 200);
  const pingJson = await pingRes.json();
  assert.equal(pingJson.ok, true);
  assert.equal(pingJson.connected, true);
  assert.equal(typeof pingJson.rttMs, "number");
  assert.ok(pingJson.rttMs >= 1 && pingJson.rttMs < 2000);
  assert.equal(pingJson.peer.tier, "lan");
  assert.equal(pingJson.peer.transportMode, "direct");
  assert.ok(pingJson.peer.remoteAddress);
  assert.ok(pingJson.peer.localAddress);
  assert.ok(pingJson.peer.connectedAt > 0);
  assert.equal(pingJson.peer.packetLossPct, 0);
  assert.ok(pingJson.peer.version);
  assert.ok(pingJson.peer.osLabel);

  // Android cross-origin WebView container over peer proxy: OPTIONS preflight, WS subprotocol auth+echo, SSE ticket+CORS
  const androidOrigin = "https://appassets.androidplatform.net";
  const mobileLoginRes = await fetch(`${originA}/api/ui/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: androidOrigin,
      "x-localmcp-client": "android",
    },
    body: JSON.stringify({ key: secretA }),
  });
  assert.equal(mobileLoginRes.status, 200);
  const mobileLoginJson = await mobileLoginRes.json();
  const mobileToken = String(mobileLoginJson.token || mobileLoginRes.headers.get("x-localmcp-token") || "").trim();
  assert.ok(mobileToken, "Android login should return bearer UI token");

  const preflightRes = await fetch(`${originA}/api/peers/${encodeURIComponent(healthB.deviceId)}/ui/sessions`, {
    method: "OPTIONS",
    headers: {
      origin: androidOrigin,
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization, x-localmcp-client",
    },
  });
  assert.equal(preflightRes.status, 204);
  assert.equal(preflightRes.headers.get("access-control-allow-origin"), androidOrigin);

  const mobileWs = await createTestWsClient(`ws://127.0.0.1:${portA}/api/peers/${healthB.deviceId}/ui/ws`, {
    Origin: androidOrigin,
    "Sec-WebSocket-Protocol": `lmcp-ui-v1, lmcp-bearer.${mobileToken}`,
  });
  assert.match(mobileWs.responseHeaders, /Sec-WebSocket-Protocol:\s*lmcp-ui-v1\r\n/i);
  const mobileWsHello = await mobileWs.nextJson();
  assert.equal(mobileWsHello.type, "connected");
  mobileWs.close();

  const ticketRes = await fetch(`${originA}/api/ui/ws-ticket`, {
    method: "POST",
    headers: {
      origin: androidOrigin,
      authorization: `Bearer ${mobileToken}`,
      "x-localmcp-client": "android",
    },
  });
  assert.equal(ticketRes.status, 200);
  const ticketJson = await ticketRes.json();
  assert.ok(ticketJson.ticket, "host should issue ws-ticket for Android SSE fallback");

  const sseCtrl = new AbortController();
  const sseRes = await fetch(
    `${originA}/api/peers/${encodeURIComponent(healthB.deviceId)}/ui/stream?clientId=android_peer_sse&ticket=${encodeURIComponent(ticketJson.ticket)}`,
    {
      headers: { origin: androidOrigin },
      signal: sseCtrl.signal,
    }
  );
  assert.equal(sseRes.status, 200);
  assert.equal(sseRes.headers.get("access-control-allow-origin"), androidOrigin);
  assert.match(String(sseRes.headers.get("content-type") || ""), /text\/event-stream/i);
  const sseReader = sseRes.body.getReader();
  const firstChunk = await sseReader.read();
  const firstText = new TextDecoder().decode(firstChunk.value || new Uint8Array());
  assert.match(firstText, /"type":"connected"/);
  sseCtrl.abort();

  await assert.rejects(
    createTestWsClient(`ws://127.0.0.1:${portA}/api/peers/${healthB.deviceId}/ui/ws`, {
      Origin: "https://evil.example",
    }),
    /WS upgrade failed: HTTP\/1\.1 (401|403)/
  );
});

test("HTTP peer transport adapter fails over idempotent readonly calls from dead primary endpoint to healthy fallback endpoint", async (t) => {
  const deadSrv = createHttpServer();
  await new Promise((r) => deadSrv.listen(0, "127.0.0.1", r));
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  let fallbackHits = 0;
  const fallbackSrv = createHttpServer(async (req, res) => {
    if (req.url === "/api/peers/inbound/mcp" && req.method === "POST") {
      fallbackHits += 1;
      let raw = "";
      for await (const chunk of req) raw += chunk.toString("utf8");
      const parsed = JSON.parse(raw || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { ok: true, fallback: true, tool: parsed?.params?.name },
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => fallbackSrv.listen(0, "127.0.0.1", r));
  const fallbackPort = fallbackSrv.address().port;
  t.after(async () => {
    await new Promise((r) => fallbackSrv.close(r));
  });

  const adapter = createHttpPeerTransportAdapter({ selfDeviceId: "win_self", defaultTimeoutMs: 2000 });
  const peer = {
    deviceId: "mac_fallback",
    outboundToken: "lmcp_pt_test_fallback",
    endpoints: {
      publicHttpUrl: `http://127.0.0.1:${deadPort}`,
      lanAddresses: [{ ip: "127.0.0.1", port: fallbackPort }],
    },
  };

  const readRes = await adapter.callTool(peer, { name: "computer_status", arguments: {} });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.fallback, true);
  assert.equal(readRes.tool, "computer_status");
  assert.equal(fallbackHits, 1);

  await assert.rejects(
    adapter.callTool(peer, { name: "run_command", arguments: { command: "echo hi" } }),
    (err) => err && (err.code === "PEER_OFFLINE" || /fetch failed|ECONNREFUSED/i.test(err.message))
  );
  assert.equal(fallbackHits, 1, "Mutating tool must not blindly retry on alternate endpoint");
});
