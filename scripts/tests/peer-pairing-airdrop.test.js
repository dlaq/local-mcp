import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createLanDiscovery } from "../../src/peers/lan-discovery.js";
import { createPeersRouter } from "../../src/peers/router.js";
import {
  buildPairingUri,
  collectLocalNetworkCandidates,
  createPeerStore,
  detectTunnelInfo,
  parsePairingUri,
} from "../../src/peers/store.js";
import { root, temporary } from "./backend-test-helpers.mjs";

async function pickFreeTcpPort(host = "127.0.0.1") {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, host, resolve);
  });
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(() => resolve()));
  return port;
}

async function pickFreeUdpPort(host = "127.0.0.1") {
  const sock = dgram.createSocket({ type: "udp4" });
  await new Promise((resolve, reject) => {
    sock.once("error", reject);
    sock.once("listening", resolve);
    sock.bind(0, host);
  });
  const port = sock.address().port;
  await new Promise((resolve) => sock.close(() => resolve()));
  return port;
}

async function startIsolatedPeerNode(t, {
  name = "Node",
  platform = process.platform,
  secretKey = randomUUID(),
  connectionMode = "tunnel",
  tunnelMode = "",
  publicMcpUrl = "",
  instanceId = `inst-${randomUUID().slice(0, 8)}`,
  allowWrites = true,
  discoveryOptions = {},
} = {}) {
  const dir = await temporary(t);
  const config = createRuntimeConfig({
    cwd: dir,
    env: {
      SECRET_KEY: secretKey,
      MCP_SERVER_NAME: name,
      CONNECTION_MODE: connectionMode,
      TUNNEL_MODE: tunnelMode,
      PUBLIC_MCP_URL: publicMcpUrl,
      LOCALMCP_RUNTIME_DIR: dir,
      LOCAL_CONTROL_ROOTS: dir,
      ALLOW_WRITES: allowWrites ? "1" : "0",
      ALLOW_SHELL: "0",
      ALLOW_AGENTS: "1",
      ...(instanceId ? { LOCALMCP_INSTANCE_ID: instanceId } : {}),
    },
  });

  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const peerStore = createPeerStore({ config, platform });
  const auth = createAuthService({ config, peerStore });
  const agentHub = createAgentHub({
    baseDir: config.state.artifactDir,
    defaultCwd: dir,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => config.resolveAllowedPath(c || "."),
    config,
  });
  const registry = createToolRegistry({ config, auth, audit, agentHub });

  let uiRouter = null;
  const lanDiscovery = createLanDiscovery({
    config,
    peerStore,
    bindHost: "127.0.0.1",
    controlBindHost: "127.0.0.1",
    enableBroadcast: false,
    enableMulticast: true,
    probeIntervalMs: 200,
    requestCooldownMs: 2000,
    onEvent: (ev) => uiRouter?.broadcastEvent?.(ev),
    ...discoveryOptions,
  });

  const peersRouter = createPeersRouter({
    config,
    auth,
    audit,
    peerStore,
    lanDiscovery,
    broadcastUiEvent: (ev) => uiRouter?.broadcastEvent?.(ev),
  });

  uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub,
    peerStore,
    lanDiscovery,
    peersRouter,
  });

  const httpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/health") {
      const payload = JSON.stringify({
        ok: true,
        name: config.state.serverName,
        deviceId: config.state.deviceId,
        version: config.state.version,
      });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(payload);
      return;
    }
    if (await uiRouter.handle(req, res, url)) return;
    if (
      config.state.quickTunnel &&
      url.pathname !== "/health" &&
      !auth.hasValidSecretKey(req, url) &&
      !auth.hasValidPeerToken(req, url) &&
      (!auth.isTrustedDirectLoopback(req) || Boolean(auth.extractPeerToken(req, url)))
    ) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (url.pathname === "/mcp" && req.method === "POST") {
      const authContext = auth.authenticateRequest(req, url);
      if (authContext.kind === "anonymous") {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Authorization required" }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body.method === "tools/call") {
        const result = await registry.callTool(body, authContext);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: registry.descriptorsFor(authContext) } })
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  config.state.port = port;

  t.after(async () => {
    lanDiscovery.close();
    uiRouter.close();
    await agentHub.close?.().catch(() => {});
    await new Promise((resolve) => httpServer.close(() => resolve()));
  });

  return {
    dir,
    port,
    origin: `http://127.0.0.1:${port}`,
    secretKey,
    config,
    peerStore,
    auth,
    lanDiscovery,
    peersRouter,
    uiRouter,
    httpServer,
  };
}

async function waitForCondition(fn, { timeoutMs = 4000, intervalMs = 40 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(intervalMs);
  }
  return null;
}

test("PeerStore isolates profiles, preserves custom displayName, and zero-leaks root SECRET_KEY", async (t) => {
  const dirA = await temporary(t);
  const dirB = await temporary(t);
  const secretA = `ROOT_SECRET_${randomUUID()}`;

  const cfgA = createRuntimeConfig({
    cwd: dirA,
    env: {
      SECRET_KEY: secretA,
      MCP_SERVER_NAME: "Workstation-A",
      CONNECTION_MODE: "tunnel",
      TUNNEL_MODE: "cloudflare_quick",
      PUBLIC_MCP_URL: `https://swift-fox.trycloudflare.com/mcp?secret-key=${encodeURIComponent(secretA)}`,
      LOCALMCP_RUNTIME_DIR: dirA,
      LOCAL_CONTROL_ROOTS: dirA,
      LOCALMCP_INSTANCE_ID: "cli:profile-alpha",
    },
  });
  cfgA.state.port = 28111;

  const cfgB = createRuntimeConfig({
    cwd: dirB,
    env: {
      SECRET_KEY: `ROOT_SECRET_${randomUUID()}`,
      MCP_SERVER_NAME: "Studio-B",
      CONNECTION_MODE: "tunnel",
      TUNNEL_MODE: "frp_custom",
      PUBLIC_MCP_URL: "https://fixed.example.com/mcp",
      LOCALMCP_RUNTIME_DIR: dirB,
      LOCAL_CONTROL_ROOTS: dirB,
      LOCALMCP_INSTANCE_ID: "cli:profile-beta",
    },
  });
  cfgB.state.port = 28222;

  const storeA = createPeerStore({ config: cfgA, platform: "win32" });
  const storeB = createPeerStore({ config: cfgB, platform: "darwin" });

  assert.notEqual(storeA.storePath, storeB.storePath);
  assert.notEqual(storeA.getSelfInfo().hubId, storeB.getSelfInfo().hubId);
  assert.equal(storeA.getSelfInfo().isTemporaryTunnel, true);
  assert.equal(storeB.getSelfInfo().isTemporaryTunnel, false);

  storeA.setLocalDeviceName("Renamed-Alpha");
  const reloadedA = createPeerStore({ config: cfgA, platform: "win32" });
  assert.equal(reloadedA.getSelfInfo().displayName, "Renamed-Alpha");

  const invite = reloadedA.createPairingInvite({ permission: "readonly" });
  assert.ok(invite.uri.startsWith("localmcp://join?"));
  assert.equal(/[\r\n]/.test(invite.uri), false);
  assert.equal(invite.isTemporaryTunnel, true);
  assert.equal(invite.uri.includes(secretA), false);
  assert.equal(invite.uri.includes("secret-key"), false);
  assert.equal(invite.pairingCode.includes(secretA), false);

  const parsed = parsePairingUri(invite.uri);
  assert.equal(parsed.hubId, reloadedA.getSelfInfo().hubId);
  assert.equal(parsed.name, "Renamed-Alpha");
  assert.equal(parsed.isTemporaryTunnel, true);
  assert.equal(parsed.endpoints.publicWsUrl, "wss://swift-fox.trycloudflare.com");

  const peersFileRaw = await readFile(storeA.storePath, "utf8");
  assert.equal(peersFileRaw.includes(secretA), false);
  assert.equal(peersFileRaw.includes(parsed.token), false);

  const builtCustom = buildPairingUri({
    hubId: "mac_23456789abcd",
    name: "Mac Mini",
    platform: "darwin",
    port: 8787,
    publicWsUrl: "wss://fixed.example.com",
    lanAddresses: ["192.168.10.22:8787"],
    ipv6Addresses: ["[2001:db8::2]:8787"],
    token: "lmcp_inv_testtoken",
    expiresAt: Date.now() + 60_000,
    isTemporaryTunnel: false,
  });
  const parsedCustom = parsePairingUri(builtCustom);
  assert.equal(parsedCustom.hubId, "mac_23456789abcd");
  assert.equal(parsedCustom.isTemporaryTunnel, false);
  assert.deepEqual(parsedCustom.endpoints.lanAddresses, ["192.168.10.22:8787"]);
  assert.deepEqual(parsedCustom.endpoints.ipv6Addresses, ["[2001:db8::2]:8787"]);

  const mockedIfs = () => ({
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    en0: [
      { address: "192.168.1.44", netmask: "255.255.255.0", family: "IPv4", internal: false },
      { address: "fe80::1", family: "IPv6", internal: false },
      { address: "2001:db8::88", family: "IPv6", internal: false },
    ],
  });
  const candidates = collectLocalNetworkCandidates({ port: 9001, interfacesFn: mockedIfs });
  assert.deepEqual(candidates.lanAddresses, ["192.168.1.44:9001"]);
  assert.deepEqual(candidates.ipv6Addresses, ["[2001:db8::88]:9001"]);
  assert.deepEqual(candidates.lanBroadcasts, ["192.168.1.255"]);
  assert.equal(detectTunnelInfo({ publicMcpUrl: "https://abc.tunnl.gg/mcp" }).isTemporaryTunnel, true);
  assert.equal(detectTunnelInfo({ publicMcpUrl: "https://my-mac.ts.net/mcp" }).isTemporaryTunnel, false);
});

test("HTTP invite -> join pairing issues per-device peerToken, enforces readonly/full, and revokes cleanly", async (t) => {
  const hubA = await startIsolatedPeerNode(t, {
    name: "Hub-Alpha",
    platform: "win32",
    connectionMode: "tunnel",
    tunnelMode: "cloudflare_quick",
    publicMcpUrl: "https://alpha-demo.trycloudflare.com/mcp?secret-key=SHOULD_NOT_LEAK",
    allowWrites: true,
  });
  const peerB = await startIsolatedPeerNode(t, {
    name: "Peer-Beta",
    platform: "darwin",
    connectionMode: "tunnel",
    allowWrites: true,
  });
  const peerC = await startIsolatedPeerNode(t, {
    name: "Peer-Gamma",
    platform: "linux",
    connectionMode: "tunnel",
    allowWrites: true,
  });

  // Unauthenticated access to /api/peers must fail
  const unauthRes = await fetch(`${hubA.origin}/api/peers`);
  assert.equal(unauthRes.status, 401);

  // Hub A creates a single-use readonly invite
  const invRes = await fetch(`${hubA.origin}/api/peers/invite`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": hubA.secretKey },
    body: JSON.stringify({ permission: "readonly" }),
  });
  assert.equal(invRes.status, 200);
  const invJson = await invRes.json();
  assert.equal(invJson.ok, true);
  assert.equal(invJson.isTemporaryTunnel, true);
  assert.equal(invJson.uri.includes(hubA.secretKey), false);
  assert.equal(invJson.uri.includes("SHOULD_NOT_LEAK"), false);

  // Peer B joins Hub A using the localmcp:// URI
  const joinResB = await fetch(`${peerB.origin}/api/peers/join`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": peerB.secretKey },
    body: JSON.stringify({ uri: invJson.uri, targetOrigin: hubA.origin }),
  });
  assert.equal(joinResB.status, 200);
  const joinJsonB = await joinResB.json();
  assert.equal(joinJsonB.ok, true);
  assert.equal(joinJsonB.isTemporaryTunnel, true);
  assert.equal(joinJsonB.remotePermission, "readonly");
  assert.equal(joinJsonB.peer.deviceId, hubA.config.state.deviceId);
  assert.equal(joinJsonB.peer.peerTokenHash, undefined);
  assert.equal(joinJsonB.peer.outboundToken, undefined);

  // Replaying the same single-use invite must fail
  const replayRes = await fetch(`${peerC.origin}/api/peers/join`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": peerC.secretKey },
    body: JSON.stringify({ uri: invJson.uri, targetOrigin: hubA.origin }),
  });
  assert.equal(replayRes.status, 401);

  // Peer C joins Hub A using a second invite (via compact pairingCode)
  const inv2Json = await (
    await fetch(`${hubA.origin}/api/peers/invite`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-secret-key": hubA.secretKey },
      body: JSON.stringify({ permission: "full" }),
    })
  ).json();
  const joinResC = await fetch(`${peerC.origin}/api/peers/join`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": peerC.secretKey },
    body: JSON.stringify({ code: inv2Json.pairingCode, targetOrigin: hubA.origin }),
  });
  assert.equal(joinResC.status, 200);

  const tokenBtoA = peerB.peerStore.getPeerCredentials(hubA.config.state.deviceId).outboundToken;
  const tokenCtoA = peerC.peerStore.getPeerCredentials(hubA.config.state.deviceId).outboundToken;
  assert.ok(tokenBtoA.startsWith("lmcp_pt_"));
  assert.ok(tokenCtoA.startsWith("lmcp_pt_"));
  assert.notEqual(tokenBtoA, tokenCtoA);
  assert.notEqual(tokenBtoA, hubA.secretKey);

  // Peer B can ping and call read tool on Hub A (even with quickTunnel=true)
  const pingB = await fetch(`${hubA.origin}/api/peers/ping`, {
    headers: { "x-peer-token": tokenBtoA },
  });
  assert.equal(pingB.status, 200);
  const pingJson = await pingB.json();
  assert.equal(pingJson.authKind, "peer");
  assert.equal(pingJson.permission, "readonly");

  // Peer token MUST NOT access /api/peers management or /api/ui/qr (which has secretKey)
  assert.equal((await fetch(`${hubA.origin}/api/peers`, { headers: { "x-peer-token": tokenBtoA } })).status, 401);
  assert.equal((await fetch(`${hubA.origin}/api/ui/qr`, { headers: { "x-peer-token": tokenBtoA } })).status, 403);

  const readCallB = await fetch(`${hubA.origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-peer-token": tokenBtoA },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "computer_status", arguments: {} } }),
  });
  assert.equal(readCallB.status, 200);
  assert.equal((await readCallB.json()).result.isError, undefined);

  // Readonly Peer B cannot run write_file on Hub A
  const writeCallB = await fetch(`${hubA.origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-peer-token": tokenBtoA },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "blocked.txt", content: "no", mode: "create" } },
    }),
  });
  assert.equal((await writeCallB.json()).result.isError, true);

  // Upgrade Peer B permission to 'full' & update alias via PATCH /api/peers/:deviceId
  const patchRes = await fetch(`${hubA.origin}/api/peers/${encodeURIComponent(peerB.config.state.deviceId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-secret-key": hubA.secretKey },
    body: JSON.stringify({ alias: "MacBook-Office", permission: "full" }),
  });
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  assert.equal(patchJson.peer.alias, "MacBook-Office");
  assert.equal(patchJson.peer.permission, "full");

  // Now Peer B can write_file
  const writeCallAllowed = await fetch(`${hubA.origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-peer-token": tokenBtoA },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "allowed.txt", content: "yes", mode: "create" } },
    }),
  });
  assert.equal((await writeCallAllowed.json()).result.isError, undefined);

  // Invalid permission or unknown deviceId on PATCH/DELETE must be rejected cleanly
  const badPermRes = await fetch(`${hubA.origin}/api/peers/${encodeURIComponent(peerC.config.state.deviceId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-secret-key": hubA.secretKey },
    body: JSON.stringify({ permission: "admin" }),
  });
  assert.equal(badPermRes.status, 400);
  const missingPatchRes = await fetch(`${hubA.origin}/api/peers/mac_nonexistent12`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-secret-key": hubA.secretKey },
    body: JSON.stringify({ alias: "Nope" }),
  });
  assert.equal(missingPatchRes.status, 404);
  const missingDelRes = await fetch(`${hubA.origin}/api/peers/mac_nonexistent12`, {
    method: "DELETE",
    headers: { "x-secret-key": hubA.secretKey },
  });
  assert.equal(missingDelRes.status, 404);

  // Revoke Peer B only -> B immediately rejected while Peer C continues working
  const delRes = await fetch(`${hubA.origin}/api/peers/${encodeURIComponent(peerB.config.state.deviceId)}`, {
    method: "DELETE",
    headers: { "x-secret-key": hubA.secretKey },
  });
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).deleted, true);

  const pingBAfterRevoke = await fetch(`${hubA.origin}/api/peers/ping`, {
    headers: { "x-peer-token": tokenBtoA, "x-forwarded-for": "203.0.113.50" },
  });
  assert.equal(pingBAfterRevoke.status, 401);
  const mcpBAfterRevokeRemote = await fetch(`${hubA.origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-peer-token": tokenBtoA, "x-forwarded-for": "203.0.113.50" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "computer_status", arguments: {} } }),
  });
  assert.equal(mcpBAfterRevokeRemote.status, 401);
  // Even on direct loopback without x-forwarded-for, explicit revoked peerToken must not bypass to local auth
  const mcpBAfterRevokeLoopback = await fetch(`${hubA.origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-peer-token": tokenBtoA },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "computer_status", arguments: {} } }),
  });
  assert.equal(mcpBAfterRevokeLoopback.status, 401);

  const pingCAfterRevokeB = await fetch(`${hubA.origin}/api/peers/ping`, {
    headers: { "x-peer-token": tokenCtoA, "x-forwarded-for": "203.0.113.51" },
  });
  assert.equal(pingCAfterRevokeB.status, 200);

  // PATCH /api/peers/self renames local displayName and GET /api/peers reflects updated state
  const renameSelfRes = await fetch(`${hubA.origin}/api/peers/self`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-secret-key": hubA.secretKey },
    body: JSON.stringify({ displayName: "Hub-Renamed-Alpha" }),
  });
  assert.equal(renameSelfRes.status, 200);
  const peersOverview = await (
    await fetch(`${hubA.origin}/api/peers`, { headers: { "x-secret-key": hubA.secretKey } })
  ).json();
  assert.equal(peersOverview.self.displayName, "Hub-Renamed-Alpha");
  assert.equal(peersOverview.peers.length, 1);
  assert.equal(peersOverview.peers[0].deviceId, peerC.config.state.deviceId);
  assert.equal(peersOverview.peers[0].peerTokenHash, undefined);
  assert.equal(peersOverview.peers[0].outboundToken, undefined);

  // Verify peers.json never stores plaintext tokenBtoA or tokenCtoA or secretKey
  const diskPeers = await readFile(hubA.peerStore.storePath, "utf8");
  assert.equal(diskPeers.includes(tokenCtoA), false);
  assert.equal(diskPeers.includes(hubA.secretKey), false);
});

test("AirDrop LAN discovery is silent by default, discovers on lease, stops on stop/TTL, and pairs only on explicit approval", async (t) => {
  const testDiscoveryPort = await pickFreeUdpPort("127.0.0.1");
  const nodeA = await startIsolatedPeerNode(t, {
    name: "AirDrop-Win",
    platform: "win32",
    discoveryOptions: { discoveryPort: testDiscoveryPort, enableMulticast: true },
  });
  const nodeB = await startIsolatedPeerNode(t, {
    name: "AirDrop-Mac",
    platform: "darwin",
    discoveryOptions: { discoveryPort: testDiscoveryPort, enableMulticast: true },
  });

  // 1. Default idle: 0 sockets bound, 0 packets sent
  assert.equal(nodeA.lanDiscovery.getStatus().active, false);
  assert.equal(nodeA.lanDiscovery.getStatus().socketBound, false);
  assert.equal(nodeA.lanDiscovery.getStatus().packetCountSent, 0);
  assert.equal(nodeB.lanDiscovery.getStatus().active, false);
  assert.equal(nodeB.lanDiscovery.getStatus().socketBound, false);
  assert.equal(nodeB.lanDiscovery.getStatus().packetCountSent, 0);

  // 2. Lease on Node A alone -> Node B stays invisible because B is NOT in discovery mode
  const leaseA1 = await (
    await fetch(`${nodeA.origin}/api/peers/discovery/lease`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-secret-key": nodeA.secretKey },
      body: JSON.stringify({ ttlMs: 15000 }),
    })
  ).json();
  assert.equal(leaseA1.ok, true);
  assert.equal(leaseA1.active, true);
  assert.equal(leaseA1.socketBound, true);
  await delay(180);
  assert.equal(nodeA.lanDiscovery.getNearbyPeers().length, 0);
  assert.equal(nodeB.lanDiscovery.getStatus().packetCountReceived, 0);

  // 3. Lease on Node B -> both discover each other over LAN UDP
  const ctrlPortA = nodeA.lanDiscovery.getStatus().controlPort;
  const leaseB1 = await (
    await fetch(`${nodeB.origin}/api/peers/discovery/lease`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-secret-key": nodeB.secretKey },
      body: JSON.stringify({ ttlMs: 15000, probeTargets: [{ host: "127.0.0.1", port: ctrlPortA }] }),
    })
  ).json();
  assert.equal(leaseB1.ok, true);
  assert.equal(leaseB1.active, true);

  const discoveredAOnB = await waitForCondition(
    () => nodeB.lanDiscovery.getNearbyPeers().find((p) => p.deviceId === nodeA.config.state.deviceId),
    { timeoutMs: 3000 }
  );
  const discoveredBOnA = await waitForCondition(
    () => nodeA.lanDiscovery.getNearbyPeers().find((p) => p.deviceId === nodeB.config.state.deviceId),
    { timeoutMs: 3000 }
  );
  assert.ok(discoveredAOnB, "Node B should discover Node A while both leases are active");
  assert.ok(discoveredBOnA, "Node A should discover Node B while both leases are active");

  // 4. Reject flow: Node B sends request, Node A explicitly rejects -> no pairing created
  const reqRejectRes = await (
    await fetch(`${nodeB.origin}/api/peers/lan-request`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-secret-key": nodeB.secretKey },
      body: JSON.stringify({ deviceId: nodeA.config.state.deviceId, permission: "readonly" }),
    })
  ).json();
  const pendingReject = await waitForCondition(
    () => nodeA.lanDiscovery.getPendingRequests().find((r) => r.requestId === reqRejectRes.requestId),
    { timeoutMs: 3000 }
  );
  assert.ok(pendingReject);
  let rejectedEventSeen = false;
  nodeB.lanDiscovery.events.once("peer_lan_rejected", (ev) => {
    if (ev.requestId === reqRejectRes.requestId) rejectedEventSeen = true;
  });
  const rejectApproveRes = await (
    await fetch(`${nodeA.origin}/api/peers/lan-approve`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-secret-key": nodeA.secretKey },
      body: JSON.stringify({ requestId: reqRejectRes.requestId, approve: false }),
    })
  ).json();
  assert.equal(rejectApproveRes.approved, false);
  await waitForCondition(() => rejectedEventSeen, { timeoutMs: 2000 });
  assert.equal(rejectedEventSeen, true);
  assert.equal(nodeA.peerStore.listPeers().length, 0);
  assert.equal(nodeB.peerStore.listPeers().length, 0);

  // Wait for per-source cooldown (2s) before legitimate follow-up request
  await delay(2050);

  // 5. Node B sends encrypted LAN pairing request -> arrives in A's pendingRequests, NOT yet paired!
  const reqRes = await fetch(`${nodeB.origin}/api/peers/lan-request`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": nodeB.secretKey },
    body: JSON.stringify({ deviceId: nodeA.config.state.deviceId, permission: "full" }),
  });
  assert.equal(reqRes.status, 200);
  const reqJson = await reqRes.json();
  assert.equal(reqJson.ok, true);

  const pendingOnA = await waitForCondition(
    () => nodeA.lanDiscovery.getPendingRequests().find((r) => r.requestId === reqJson.requestId),
    { timeoutMs: 3000 }
  );
  assert.ok(pendingOnA, "Target A must surface pending confirmation request before pairing");
  assert.equal(nodeA.peerStore.listPeers().length, 0, "Must not silently pair before user approval");
  assert.equal(nodeB.peerStore.listPeers().length, 0, "Requester must not mark paired before approval");

  // Spam / flood attempt from B within cooldown must be suppressed
  const spamRes = await fetch(`${nodeB.origin}/api/peers/lan-request`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": nodeB.secretKey },
    body: JSON.stringify({ deviceId: nodeA.config.state.deviceId, permission: "full" }),
  });
  assert.equal(spamRes.status, 200);
  await delay(150);
  assert.equal(nodeA.lanDiscovery.getPendingRequests().length, 1);

  // 6. User on Node A clicks Allow (POST /api/peers/lan-approve) -> bidirectional peerToken exchange completes
  const approveRes = await fetch(`${nodeA.origin}/api/peers/lan-approve`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": nodeA.secretKey },
    body: JSON.stringify({ requestId: reqJson.requestId, approve: true, permission: "full" }),
  });
  assert.equal(approveRes.status, 200);
  const approveJson = await approveRes.json();
  assert.equal(approveJson.approved, true);
  assert.equal(approveJson.peer.deviceId, nodeB.config.state.deviceId);

  const pairedOnB = await waitForCondition(
    () => nodeB.peerStore.getPeer(nodeA.config.state.deviceId),
    { timeoutMs: 3000 }
  );
  assert.ok(pairedOnB, "Node B must receive encrypted PAIR_APPROVE and bind Node A");

  const tokenBtoA = nodeB.peerStore.getPeerCredentials(nodeA.config.state.deviceId).outboundToken;
  const tokenAtoB = nodeA.peerStore.getPeerCredentials(nodeB.config.state.deviceId).outboundToken;
  assert.ok(tokenBtoA.startsWith("lmcp_pt_"));
  assert.ok(tokenAtoB.startsWith("lmcp_pt_"));
  assert.notEqual(tokenBtoA, tokenAtoB);

  // Verify both directions authenticate cleanly
  assert.equal((await fetch(`${nodeA.origin}/api/peers/ping`, { headers: { "x-peer-token": tokenBtoA } })).status, 200);
  assert.equal((await fetch(`${nodeB.origin}/api/peers/ping`, { headers: { "x-peer-token": tokenAtoB } })).status, 200);

  // 7. Stop closes socket immediately; TTL expiration also closes socket immediately
  const stopRes = await fetch(`${nodeA.origin}/api/peers/discovery/stop`, {
    method: "POST",
    headers: { "x-secret-key": nodeA.secretKey },
  });
  assert.equal(stopRes.status, 200);
  const stopJson = await stopRes.json();
  assert.equal(stopJson.active, false);
  assert.equal(stopJson.socketBound, false);
  assert.equal(stopJson.nearby.length, 0);

  // Test short TTL auto-expiration on Node B; afterwards Node B must not receive/record new packets
  await fetch(`${nodeB.origin}/api/peers/discovery/lease`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": nodeB.secretKey },
    body: JSON.stringify({ ttlMs: 180 }),
  });
  assert.equal(nodeB.lanDiscovery.getStatus().active, true);
  const expiredB = await waitForCondition(() => !nodeB.lanDiscovery.getStatus().active, { timeoutMs: 2000 });
  assert.equal(expiredB, true);
  assert.equal(nodeB.lanDiscovery.getStatus().socketBound, false);
  const rxBeforeStopProbe = nodeB.lanDiscovery.getStatus().packetCountReceived;
  await fetch(`${nodeA.origin}/api/peers/discovery/lease`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": nodeA.secretKey },
    body: JSON.stringify({ ttlMs: 500 }),
  });
  await delay(250);
  assert.equal(nodeB.lanDiscovery.getStatus().packetCountReceived, rxBeforeStopProbe);
  assert.equal(nodeA.lanDiscovery.getNearbyPeers().length, 0);
  await fetch(`${nodeA.origin}/api/peers/discovery/stop`, {
    method: "POST",
    headers: { "x-secret-key": nodeA.secretKey },
  });
});

test("Real src/server.js mounts /api/peers/* in isolated temp state dir without interfering with host instance", async (t) => {
  const dir = await temporary(t);
  const port = await pickFreeTcpPort("127.0.0.1");
  const secretKey = randomUUID();
  const child = spawn(process.execPath, [path.join(root, "src", "server.js")], {
    cwd: dir,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      CONNECTION_MODE: "tunnel",
      TUNNEL_MODE: "cloudflare_quick",
      PUBLIC_MCP_URL: `https://smoke-peer.trycloudflare.com/mcp?secret-key=${encodeURIComponent(secretKey)}`,
      SECRET_KEY: secretKey,
      LOCALMCP_RUNTIME_DIR: dir,
      LOCAL_CONTROL_ROOTS: dir,
      LOCALMCP_INSTANCE_ID: `srv-${randomUUID().slice(0, 8)}`,
      MCP_SERVER_NAME: "RealServer-PeerSmoke",
      ALLOW_AGENTS: "1",
    },
  });

  t.after(async () => {
    try { child.kill("SIGTERM"); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });

  const origin = `http://127.0.0.1:${port}`;
  const healthy = await waitForCondition(async () => {
    try {
      const r = await fetch(`${origin}/health`);
      return r.ok;
    } catch {
      return false;
    }
  }, { timeoutMs: 8000, intervalMs: 60 });
  assert.equal(healthy, true, "Isolated src/server.js should start cleanly");

  const peersRes = await fetch(`${origin}/api/peers`, { headers: { "x-secret-key": secretKey } });
  assert.equal(peersRes.status, 200);
  const peersJson = await peersRes.json();
  assert.equal(peersJson.ok, true);
  assert.equal(peersJson.self.displayName, "RealServer-PeerSmoke");
  assert.equal(peersJson.isTemporaryTunnel, true);
  assert.equal(peersJson.discovery.active, false);
  assert.equal(peersJson.discovery.socketBound, false);

  const invRes = await fetch(`${origin}/api/peers/invite`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": secretKey },
    body: JSON.stringify({ permission: "readonly" }),
  });
  assert.equal(invRes.status, 200);
  const invJson = await invRes.json();
  assert.ok(invJson.uri.startsWith("localmcp://join?"));
  assert.equal(invJson.uri.includes(secretKey), false);
});
