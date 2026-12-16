import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { connectWebSocket } from "../../src/core/ws-server.js";
import {
  UdpPeerChannel,
  createAntiReplayTracker,
  decodeLanDiscoveryResponse,
  derivePeerAeadKey,
  encodeLanDiscoveryQuery,
  encodeLanDiscoveryResponse,
  openUdpPacket,
  sealUdpPacket,
  selectAeadCipher,
  verifyLanDiscoveryQuery,
  computeSenderTag,
  UdpPacketType,
} from "../../src/peers/hole-punch.js";
import {
  STUN_BINDING_REQUEST,
  STUN_BINDING_RESPONSE,
  discoverPublicEndpoints,
  encodeStunBindingRequest,
  encodeStunBindingResponse,
  isStunPacket,
  parseStunMessage,
} from "../../src/peers/stun.js";
import {
  PeerTransportManager,
  collectLocalNetworkCandidates,
  computeReconnectDelayMs,
  isGlobalUnicastIpv6,
} from "../../src/peers/transport.js";

async function waitForCondition(predicate, { timeoutMs = 4000, intervalMs = 20, message = "condition timeout" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await delay(intervalMs);
  }
  throw new Error(message);
}

async function bindMockStunServer(t, { mappedIp = "203.0.113.10", fixedPort = 0, blackhole = false } = {}) {
  const sock = dgram.createSocket("udp4");
  sock.on("error", () => {});
  await new Promise((resolve, reject) => {
    sock.once("error", reject);
    sock.bind(0, "127.0.0.1", resolve);
  });
  const addr = sock.address();
  sock.on("message", (msg, rinfo) => {
    if (blackhole) return;
    const parsed = parseStunMessage(msg);
    if (!parsed || parsed.type !== STUN_BINDING_REQUEST) return;
    const res = encodeStunBindingResponse({
      transactionId: parsed.transactionId,
      address: mappedIp,
      port: fixedPort || rinfo.port,
    });
    sock.send(res, rinfo.port, rinfo.address);
  });
  t.after(() => {
    try { sock.close(); } catch {}
  });
  return { sock, port: addr.port, spec: `127.0.0.1:${addr.port}` };
}

function createSeededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function createSimulatedConeNat(t, { dropRate = 0, seed = 0 } = {}) {
  const nextRand = seed ? createSeededRandom(seed) : Math.random;
  const sock = dgram.createSocket("udp4");
  sock.on("error", () => {});
  await new Promise((resolve, reject) => {
    sock.once("error", reject);
    sock.bind(0, "127.0.0.1", resolve);
  });
  const natPort = sock.address().port;
  let internalEndpoint = null;
  const allowedRemotes = new Set();

  sock.on("message", (msg, rinfo) => {
    if (!internalEndpoint) return;
    if (rinfo.address === internalEndpoint.address && rinfo.port === internalEndpoint.port) {
      // Outbound packet from behind NAT: extract real target from outer routing or fixed peer NAT?
      // Wait: simulated peer sends to NAT's peerPort directly when NAT acts as a forwarder per peer.
      return;
    }
    const key = `${rinfo.address}:${rinfo.port}`;
    if (!allowedRemotes.has(key)) {
      // Unsolicited inbound packet dropped by stateful NAT firewall!
      return;
    }
    if (dropRate > 0 && nextRand() < dropRate) return;
    sock.send(msg, internalEndpoint.port, internalEndpoint.address);
  });

  t.after(() => {
    try { sock.close(); } catch {}
  });

  return {
    natPort,
    setInternal(address, port) {
      internalEndpoint = { address, port };
    },
    allowRemote(address, port) {
      allowedRemotes.add(`${address}:${port}`);
    },
    forwardFromInternal(msg, targetAddress, targetPort) {
      allowedRemotes.add(`${targetAddress}:${targetPort}`);
      if (dropRate > 0 && nextRand() < dropRate) return;
      sock.send(msg, targetPort, targetAddress);
    },
  };
}

test("RFC 5389 STUN codec, multi-server discovery, and Cone vs Symmetric NAT detection", async (t) => {
  const { packet, transactionId } = encodeStunBindingRequest();
  assert.equal(isStunPacket(packet), true);
  assert.equal(isStunPacket(Buffer.from("LP\x01\x01" + "0".repeat(36))), false);

  const v6Resp = encodeStunBindingResponse({
    transactionId,
    address: "2409:8a55:1234::88",
    port: 44321,
  });
  const parsedV6 = parseStunMessage(v6Resp);
  assert.equal(parsedV6.type, STUN_BINDING_RESPONSE);
  assert.equal(parsedV6.xorMappedAddress.family, "IPv6");
  assert.equal(parsedV6.xorMappedAddress.ip, "2409:8a55:1234:0:0:0:0:88");
  assert.equal(parsedV6.xorMappedAddress.port, 44321);

  const stun1 = await bindMockStunServer(t, { mappedIp: "198.51.100.22", fixedPort: 51000 });
  const stun2 = await bindMockStunServer(t, { mappedIp: "198.51.100.22", fixedPort: 51000 });
  const stunBlackhole = await bindMockStunServer(t, { blackhole: true });

  const coneRes = await discoverPublicEndpoints({
    stunServers: [stunBlackhole.spec, stun1.spec, stun2.spec],
    timeoutMs: 350,
    retryIntervalMs: 100,
  });
  assert.equal(coneRes.ok, true);
  assert.deepEqual(coneRes.primary, { ip: "198.51.100.22", port: 51000 });
  assert.equal(coneRes.natMappingConsistent, true);
  assert.equal(coneRes.symmetricSuspected, false);
  assert.equal(coneRes.errors.length, 1);

  const stunSym = await bindMockStunServer(t, { mappedIp: "198.51.100.22", fixedPort: 51999 });
  const symRes = await discoverPublicEndpoints({
    stunServers: [stun1.spec, stunSym.spec],
    timeoutMs: 350,
    retryIntervalMs: 100,
  });
  assert.equal(symRes.ok, true);
  assert.equal(symRes.symmetricSuspected, true);
  assert.equal(symRes.natMappingConsistent, false);

  const failRes = await discoverPublicEndpoints({
    stunServers: [stunBlackhole.spec],
    timeoutMs: 250,
    retryIntervalMs: 80,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.primary, null);
});

test("UDP AEAD sealing, anti-replay filter, simulated NAT hole punch, and reliable SACK chunking under loss", async (t) => {
  const token = "shared-peer-secret-xyz";
  const key = derivePeerAeadKey(token);
  const cipher = selectAeadCipher("chacha20-poly1305");
  const tag = computeSenderTag(key, "win_alpha234567");

  const pkt = sealUdpPacket({
    key,
    cipher,
    type: UdpPacketType.DATA_FRAME,
    senderTag: tag,
    sessionSalt: 0x12345678,
    counter: 1n,
    payload: Buffer.from("hello-aead"),
  });
  const opened = openUdpPacket({ key, cipher, packet: pkt });
  assert.ok(opened);
  assert.equal(opened.payload.toString("utf8"), "hello-aead");

  // Tamper ciphertext -> AEAD must reject
  const tampered = Buffer.from(pkt);
  tampered[tampered.length - 1] ^= 0xff;
  assert.equal(openUdpPacket({ key, cipher, packet: tampered }), null);

  // Wrong key -> AEAD must reject
  const wrongKey = derivePeerAeadKey("wrong-secret");
  assert.equal(openUdpPacket({ key: wrongKey, cipher, packet: pkt }), null);

  // Anti-replay window
  const replay = createAntiReplayTracker();
  assert.equal(replay.accept(100, 1n), true);
  assert.equal(replay.accept(100, 1n), false);
  assert.equal(replay.accept(100, 5n), true);
  assert.equal(replay.accept(100, 3n), true);
  assert.equal(replay.accept(100, 3n), false);
  assert.equal(replay.accept(100, 200n), true);
  assert.equal(replay.accept(100, 2n), false);

  // Real UDP sockets behind simulated stateful NATs with deterministic 12% per-hop packet drop (~22.6% one-way loss)
  const natA = await createSimulatedConeNat(t, { dropRate: 0.12, seed: 0x1a2b3c4d });
  const natB = await createSimulatedConeNat(t, { dropRate: 0.12, seed: 0x5e6f7a8b });

  const rawA = dgram.createSocket("udp4");
  const rawB = dgram.createSocket("udp4");
  rawA.on("error", () => {});
  rawB.on("error", () => {});
  await new Promise((r) => rawA.bind(0, "127.0.0.1", r));
  await new Promise((r) => rawB.bind(0, "127.0.0.1", r));
  const portA = rawA.address().port;
  const portB = rawB.address().port;
  natA.setInternal("127.0.0.1", portA);
  natB.setInternal("127.0.0.1", portB);
  t.after(() => {
    try { rawA.close(); } catch {}
    try { rawB.close(); } catch {}
  });

  // Intercept rawA/rawB sends via NAT wrappers so unsolicited packets are blocked until peer punches out
  const wrapNatSocket = (rawSock, selfNat, peerNatPort) => ({
    on: (ev, fn) => rawSock.on(ev, fn),
    removeListener: (ev, fn) => rawSock.removeListener(ev, fn),
    send(buf, _targetPort, targetIp, cb) {
      selfNat.forwardFromInternal(buf, targetIp, peerNatPort);
      cb?.(null);
    },
  });

  const receivedJsonB = [];
  const receivedBinB = [];

  const chA = new UdpPeerChannel({
    socket: wrapNatSocket(rawA, natA, natB.natPort),
    localDeviceId: "win_dev_a234567",
    remoteDeviceId: "mac_dev_b234567",
    peerToken: token,
    maxChunkBytes: 600,
    retransmitIntervalMs: 25,
    keepaliveMs: 0,
  });
  const chB = new UdpPeerChannel({
    socket: wrapNatSocket(rawB, natB, natA.natPort),
    localDeviceId: "mac_dev_b234567",
    remoteDeviceId: "win_dev_a234567",
    peerToken: token,
    maxChunkBytes: 600,
    retransmitIntervalMs: 25,
    keepaliveMs: 0,
    onJson: (obj) => receivedJsonB.push(obj),
    onBinary: (buf) => receivedBinB.push(buf),
  });
  t.after(() => {
    chA.close();
    chB.close();
  });

  const [punchA, punchB] = await Promise.all([
    chA.punch({ endpoints: [{ ip: "127.0.0.1", port: natB.natPort }], timeoutMs: 2500, burstIntervalMs: 40 }),
    chB.punch({ endpoints: [{ ip: "127.0.0.1", port: natA.natPort }], timeoutMs: 2500, burstIntervalMs: 40 }),
  ]);
  assert.equal(punchA.ok, true);
  assert.equal(punchB.ok, true);

  chA.sendJson({ kind: "hello", seq: 1 });
  const bigPayload = randomBytes(42 * 1024);
  chA.sendBinary(bigPayload);

  await waitForCondition(
    () => receivedJsonB.length === 1 && receivedBinB.length === 1,
    { timeoutMs: 8000, message: "UDP reliable SACK delivery timed out" }
  );
  assert.deepEqual(receivedJsonB[0], { kind: "hello", seq: 1 });
  assert.equal(Buffer.compare(receivedBinB[0], bigPayload), 0);
});

test("/api/peers/ws rejects unauthenticated, wrong HMAC, replay, and invalid first frames immediately", async (t) => {
  const peerToken = "secret-peer-hmac-token";
  const hub = new PeerTransportManager({
    localDeviceId: "win_hub_23456789",
    enableDirectListener: false,
    enableLanDiscovery: false,
    enableUdpPunch: false,
    nicPollIntervalMs: 60_000,
    authTimeoutMs: 500,
  });
  hub.upsertPeer({ deviceId: "mac_spoke_234567", peerToken }, { autoConnect: false });

  const srv = createHttpServer((_req, res) => res.writeHead(404).end());
  srv.on("upgrade", (req, socket, head) => {
    if (!hub.handleUpgrade(req, socket, head)) {
      socket.destroy();
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  t.after(async () => {
    await hub.close();
    await new Promise((r) => srv.close(r));
  });

  // 1. Wrong first frame type -> immediately dropped
  {
    let closedCode = null;
    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/api/peers/ws`, {
      keepaliveMs: 0,
      onClose: (code) => {
        closedCode = code;
      },
    });
    ws.sendJson({ kind: "rpc_req", rpcId: "unauth-bypass", payload: { cmd: "id" } });
    await waitForCondition(() => ws.closed || closedCode !== null, {
      timeoutMs: 1500,
      message: "Expected immediate drop on non-auth first frame",
    });
    assert.equal(ws.closed, true);
  }

  // 2. Wrong HMAC -> immediately dropped
  {
    const rogue = new PeerTransportManager({
      localDeviceId: "mac_spoke_234567",
      enableDirectListener: false,
      enableLanDiscovery: false,
      enableUdpPunch: false,
      nicPollIntervalMs: 60_000,
      authTimeoutMs: 500,
    });
    rogue.upsertPeer(
      {
        deviceId: "win_hub_23456789",
        peerToken: "WRONG_TOKEN",
        relayUrl: `ws://127.0.0.1:${port}/api/peers/ws`,
      },
      { autoConnect: false }
    );
    t.after(() => rogue.close());
    await assert.rejects(
      () => rogue.sendRpc("win_hub_23456789", { ping: 1 }, 600),
      /timeout|failed|closed|reconnecting/i
    );
    assert.equal(rogue.getPeerLinkState("win_hub_23456789").connected, false);
  }

  // 3. Replay captured auth_response against a new serverNonce -> immediately dropped
  {
    let firstChallenge = null;
    let capturedResponse = null;
    const ws1 = await connectWebSocket(`ws://127.0.0.1:${port}/api/peers/ws`, {
      keepaliveMs: 0,
      onText(text, wsConn) {
        const msg = JSON.parse(text);
        if (msg.kind === "auth_challenge") {
          firstChallenge = msg;
          capturedResponse = {
            kind: "auth_response",
            clientDeviceId: "mac_spoke_234567",
            serverDeviceId: "win_hub_23456789",
            clientNonce: "nonce-1",
            serverNonce: msg.serverNonce,
            tier: "relay",
            clientMac: "0".repeat(64),
          };
          wsConn.sendJson(capturedResponse);
        }
      },
    });
    await waitForCondition(() => ws1.closed, { timeoutMs: 1500 });
    assert.ok(firstChallenge?.serverNonce);

    const ws2 = await connectWebSocket(`ws://127.0.0.1:${port}/api/peers/ws`, { keepaliveMs: 0 });
    ws2.sendJson(capturedResponse);
    await waitForCondition(() => ws2.closed, { timeoutMs: 1500 });
  }
});

test("Happy Eyeballs prioritizes LAN over Relay with zero double traffic, upgrades cleanly, and fails over in ms", async (t) => {
  const peerToken = "happy-eyeballs-token-123";
  let exposeLanNics = true;
  const hub = new PeerTransportManager({
    localDeviceId: "win_hub_he234567",
    directHost: "127.0.0.1",
    directPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    lanDiscoveryPort: 0,
    nicPollIntervalMs: 60_000,
    networkInterfacesFn: () =>
      exposeLanNics
        ? { eth0: [{ family: "IPv4", address: "127.0.0.1", netmask: "255.0.0.0", internal: false }] }
        : {},
  });
  await hub.start();

  let relayBusinessBytes = 0;
  let relayHttpPort = 0;
  const hubRelaySrv = createHttpServer((_req, res) => res.writeHead(404).end());
  hubRelaySrv.on("upgrade", (req, socket, head) => {
    hub.handleUpgrade(req, socket, head);
  });
  await new Promise((r) => hubRelaySrv.listen(0, "127.0.0.1", r));
  relayHttpPort = hubRelaySrv.address().port;

  // Slow counting TCP proxy simulating public tunnel (60ms added delay + byte tracking)
  let dropRelaySockets = () => {};
  const proxySockets = new Set();
  const relayProxy = net.createServer((clientSock) => {
    proxySockets.add(clientSock);
    const upstream = net.connect(relayHttpPort, "127.0.0.1");
    proxySockets.add(upstream);
    clientSock.on("data", (chunk) => {
      relayBusinessBytes += chunk.length;
      setTimeout(() => {
        if (!upstream.destroyed) upstream.write(chunk);
      }, 25);
    });
    upstream.on("data", (chunk) => {
      relayBusinessBytes += chunk.length;
      setTimeout(() => {
        if (!clientSock.destroyed) clientSock.write(chunk);
      }, 25);
    });
    const clean = () => {
      proxySockets.delete(clientSock);
      proxySockets.delete(upstream);
      try { clientSock.destroy(); } catch {}
      try { upstream.destroy(); } catch {}
    };
    clientSock.on("error", clean);
    upstream.on("error", clean);
    clientSock.on("close", clean);
    upstream.on("close", clean);
  });
  dropRelaySockets = () => {
    for (const s of proxySockets) {
      try { s.destroy(); } catch {}
    }
    proxySockets.clear();
  };
  await new Promise((r) => relayProxy.listen(0, "127.0.0.1", r));
  const proxyPort = relayProxy.address().port;

  hub.onRpc(async (payload) => {
    if (payload?.op === "slow_echo") {
      await delay(120);
      return { echoed: payload.val };
    }
    return { ok: true, echo: payload };
  });

  hub.onStream(async (stream) => {
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    assert.equal(Buffer.concat(chunks).toString("utf8"), "stream-chunk-1stream-chunk-2");
  });

  const spoke = new PeerTransportManager({
    localDeviceId: "mac_spoke_he23456",
    directHost: "127.0.0.1",
    directPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    lanDiscoveryPort: 0,
    lanHeadStartMs: 120,
    nicPollIntervalMs: 60_000,
    networkInterfacesFn: () =>
      exposeLanNics
        ? { eth0: [{ family: "IPv4", address: "127.0.0.1", netmask: "255.0.0.0", internal: false }] }
        : {},
  });

  t.after(async () => {
    dropRelaySockets();
    await spoke.close();
    await hub.close();
    await new Promise((r) => relayProxy.close(r));
    await new Promise((r) => hubRelaySrv.close(r));
  });

  // Case A: LAN wins immediately -> Relay is never even dialed!
  hub.upsertPeer({ deviceId: "mac_spoke_he23456", peerToken }, { autoConnect: false });
  spoke.upsertPeer({
    deviceId: "win_hub_he234567",
    peerToken,
    relayUrl: `ws://127.0.0.1:${proxyPort}/api/peers/ws`,
    lanCandidates: [{ ip: "127.0.0.1", port: hub.directPort }],
  });

  await waitForCondition(() => spoke.getPeerLinkState("win_hub_he234567").connected);
  const st1 = spoke.getPeerLinkState("win_hub_he234567");
  assert.equal(st1.status, "online");
  assert.equal(st1.routeMode, "direct");
  assert.equal(st1.tier, "lan");
  assert.equal(typeof st1.rttMs, "number");

  for (let i = 0; i < 6; i += 1) {
    const res = await spoke.sendRpc("win_hub_he234567", { n: i });
    assert.equal(res.echo.n, i);
  }
  const stream = await spoke.openStream("win_hub_he234567", { kind: "test" });
  stream.write("stream-chunk-1");
  stream.end("stream-chunk-2");
  await delay(80);
  assert.equal(relayBusinessBytes, 0, "Zero traffic should cross relay when LAN wins");

  // Case B: Dead LAN first -> connects via Relay -> upgrades cleanly to LAN during in-flight RPC -> drops LAN -> fails over to Relay!
  spoke.removePeer("win_hub_he234567");
  hub.removePeer("mac_spoke_he23456");
  exposeLanNics = false;

  // Allocate an unused closed port for dead LAN
  const tempSrv = net.createServer();
  await new Promise((r) => tempSrv.listen(0, "127.0.0.1", r));
  const deadPort = tempSrv.address().port;
  await new Promise((r) => tempSrv.close(r));

  hub.upsertPeer({ deviceId: "mac_spoke_he23456", peerToken }, { autoConnect: false });
  spoke.upsertPeer({
    deviceId: "win_hub_he234567",
    peerToken,
    relayUrl: `ws://127.0.0.1:${proxyPort}/api/peers/ws`,
    lanCandidates: [{ ip: "127.0.0.1", port: deadPort }],
  });

  await waitForCondition(() => spoke.getPeerLinkState("win_hub_he234567").connected, { timeoutMs: 4000 });
  assert.equal(spoke.getPeerLinkState("win_hub_he234567").tier, "relay");
  assert.equal(spoke.getPeerLinkState("win_hub_he234567").routeMode, "relay");

  // Start slow in-flight RPC over relay, then push real LAN IP to upgrade to direct while RPC is in flight
  exposeLanNics = true;
  const inflightPromise = spoke.sendRpc("win_hub_he234567", { op: "slow_echo", val: "keep-alive" }, 5000);
  const hubPeer = hub.peers.get("mac_spoke_he23456");
  hubPeer.activeLink.sendJson({
    kind: "candidates_sync",
    lanIps: ["127.0.0.1"],
    directPort: hub.directPort,
  });

  const inflightRes = await inflightPromise;
  assert.equal(inflightRes.echoed, "keep-alive");

  await waitForCondition(() => spoke.getPeerLinkState("win_hub_he234567").tier === "lan", { timeoutMs: 4000 });
  assert.equal(spoke.getPeerLinkState("win_hub_he234567").routeMode, "direct");

  const bytesBeforeLanTraffic = relayBusinessBytes;
  const directRes = await spoke.sendRpc("win_hub_he234567", { check: "on-lan" });
  assert.equal(directRes.echo.check, "on-lan");
  assert.equal(relayBusinessBytes, bytesBeforeLanTraffic, "Post-upgrade RPC must not send bytes over relay");

  // Simulate LAN cable unplugged -> millisecond failover to standby relay!
  const spokePeer = spoke.peers.get("win_hub_he234567");
  spokePeer.links.get("lan").ws.socket.destroy();
  await waitForCondition(() => spoke.getPeerLinkState("win_hub_he234567").tier === "relay", { timeoutMs: 2500 });
  assert.equal(spoke.getPeerLinkState("win_hub_he234567").status, "online");
  assert.equal(spoke.getPeerLinkState("win_hub_he234567").routeMode, "relay");
  const afterFailover = await spoke.sendRpc("win_hub_he234567", { check: "after-failover" });
  assert.equal(afterFailover.echo.check, "after-failover");

  // Case C: Stale LAN IP -> Relay auth_ok handshake pushes latest LAN IPs -> auto-upgrades back to LAN!
  spoke.removePeer("win_hub_he234567");
  hub.removePeer("mac_spoke_he23456");
  hub.upsertPeer({ deviceId: "mac_spoke_he23456", peerToken }, { autoConnect: false });
  spoke.upsertPeer({
    deviceId: "win_hub_he234567",
    peerToken,
    relayUrl: `ws://127.0.0.1:${proxyPort}/api/peers/ws`,
    lanCandidates: [{ ip: "127.0.0.1", port: deadPort }],
  });
  await waitForCondition(() => spoke.getPeerLinkState("win_hub_he234567").tier === "lan", { timeoutMs: 4000 });
  assert.equal(spoke.getPeerLinkState("win_hub_he234567").routeMode, "direct");
});

test("Tier 3 STUN+UDP hole punch upgrades silently from Relay, and symmetric NAT timeout stays silently on Relay", async (t) => {
  const peerToken = "udp-tier3-token-999";
  const stun = await bindMockStunServer(t, { mappedIp: "127.0.0.1", fixedPort: 0 });

  const hubRelaySrv = createHttpServer((_req, res) => res.writeHead(404).end());
  await new Promise((r) => hubRelaySrv.listen(0, "127.0.0.1", r));
  const relayPort = hubRelaySrv.address().port;

  const hub = new PeerTransportManager({
    localDeviceId: "aaa_hub_udp23456",
    enableDirectListener: false,
    enableLanDiscovery: false,
    enableIpv6: false,
    enableUdpPunch: true,
    stunServers: [stun.spec],
    udpPunchTimeoutMs: 2000,
    nicPollIntervalMs: 60_000,
  });
  hubRelaySrv.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await hub.start();

  hub.onRpc(async (p) => ({ via: "udp_ok", p }));

  const spoke = new PeerTransportManager({
    localDeviceId: "zzz_spoke_udp234",
    enableDirectListener: false,
    enableLanDiscovery: false,
    enableIpv6: false,
    enableUdpPunch: true,
    stunServers: [stun.spec],
    udpPunchTimeoutMs: 2000,
    nicPollIntervalMs: 60_000,
  });
  await spoke.start();

  t.after(async () => {
    await spoke.close();
    await hub.close();
    await new Promise((r) => hubRelaySrv.close(r));
  });

  hub.upsertPeer({ deviceId: "zzz_spoke_udp234", peerToken }, { autoConnect: false });
  spoke.upsertPeer({
    deviceId: "aaa_hub_udp23456",
    peerToken,
    relayUrl: `ws://127.0.0.1:${relayPort}/api/peers/ws`,
  });

  await waitForCondition(() => spoke.getPeerLinkState("aaa_hub_udp23456").tier === "p2p_udp", {
    timeoutMs: 5000,
    message: "Expected upgrade from relay to p2p_udp via STUN rendezvous",
  });
  const st = spoke.getPeerLinkState("aaa_hub_udp23456");
  assert.equal(st.status, "online");
  assert.equal(st.routeMode, "direct");

  const rpcRes = await spoke.sendRpc("aaa_hub_udp23456", { hello: "p2p" });
  assert.equal(rpcRes.via, "udp_ok");
  assert.deepEqual(rpcRes.p, { hello: "p2p" });

  // Second check: dual symmetric NAT blackhole -> UDP punch times out silently, stays cleanly on relay!
  const blackholeStun = await bindMockStunServer(t, { mappedIp: "198.51.100.250", fixedPort: 62000 });
  const hubSym = new PeerTransportManager({
    localDeviceId: "aaa_hub_sym23456",
    enableDirectListener: false,
    enableLanDiscovery: false,
    enableIpv6: false,
    enableUdpPunch: true,
    stunServers: [blackholeStun.spec],
    udpPunchTimeoutMs: 350,
    nicPollIntervalMs: 60_000,
  });
  const hubSymSrv = createHttpServer((_req, res) => res.writeHead(404).end());
  hubSymSrv.on("upgrade", (req, socket, head) => hubSym.handleUpgrade(req, socket, head));
  await new Promise((r) => hubSymSrv.listen(0, "127.0.0.1", r));
  await hubSym.start();
  hubSym.onRpc(async (p) => ({ stayedRelay: true, p }));

  const spokeSym = new PeerTransportManager({
    localDeviceId: "zzz_spoke_sym234",
    enableDirectListener: false,
    enableLanDiscovery: false,
    enableIpv6: false,
    enableUdpPunch: true,
    stunServers: [blackholeStun.spec],
    udpPunchTimeoutMs: 350,
    nicPollIntervalMs: 60_000,
  });
  await spokeSym.start();

  t.after(async () => {
    await spokeSym.close();
    await hubSym.close();
    await new Promise((r) => hubSymSrv.close(r));
  });

  hubSym.upsertPeer({ deviceId: "zzz_spoke_sym234", peerToken }, { autoConnect: false });
  spokeSym.upsertPeer({
    deviceId: "aaa_hub_sym23456",
    peerToken,
    relayUrl: `ws://127.0.0.1:${hubSymSrv.address().port}/api/peers/ws`,
  });

  await waitForCondition(() => spokeSym.getPeerLinkState("aaa_hub_sym23456").connected, { timeoutMs: 3000 });
  await delay(550);
  const symState = spokeSym.getPeerLinkState("aaa_hub_sym23456");
  assert.equal(symState.connected, true);
  assert.equal(symState.status, "online");
  assert.equal(symState.tier, "relay");
  assert.equal(symState.routeMode, "relay");
  const symRpc = await spokeSym.sendRpc("aaa_hub_sym23456", { check: 1 });
  assert.equal(symRpc.stayedRelay, true);
});

test("IPv6 Global Unicast filtering and Tier 2 IPv6 direct WebSocket connection", async (t) => {
  assert.equal(isGlobalUnicastIpv6("::1"), false);
  assert.equal(isGlobalUnicastIpv6("fe80::1%eth0"), false);
  assert.equal(isGlobalUnicastIpv6("fd12:3456::1"), false);
  assert.equal(isGlobalUnicastIpv6("ff02::1"), false);
  assert.equal(isGlobalUnicastIpv6("2409:8a55:100::2%12"), true);
  assert.equal(isGlobalUnicastIpv6("2001:db8::42"), true);

  const snap = collectLocalNetworkCandidates({
    directPort: 8001,
    directIpv6Port: 8002,
    networkInterfacesFn: () => ({
      lo: [
        { family: "IPv4", address: "127.0.0.1", netmask: "255.0.0.0", internal: true },
        { family: "IPv6", address: "::1", internal: true },
      ],
      en0: [
        { family: "IPv4", address: "192.168.50.10", netmask: "255.255.255.0", internal: false },
        { family: "IPv6", address: "fe80::1234", internal: false },
        { family: "IPv6", address: "fd00::1", internal: false },
        { family: "IPv6", address: "2409:8a55:abcd::10", internal: false },
      ],
    }),
  });
  assert.deepEqual(snap.lanIps, ["192.168.50.10"]);
  assert.deepEqual(snap.ipv6Addrs, ["2409:8a55:abcd::10"]);
  assert.ok(snap.broadcastAddrs.includes("192.168.50.255"));

  // Live IPv6 WS connection test via ::1
  const peerToken = "ipv6-direct-token";
  const hub = new PeerTransportManager({
    localDeviceId: "aaa_hub_v6234567",
    directHost: "127.0.0.1",
    directPort: 0,
    directIpv6Host: "::1",
    directIpv6Port: 0,
    enableIpv6: true,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    nicPollIntervalMs: 60_000,
    localIpv6Overrides: ["::1"],
  });
  const endpoints = await hub.start();
  if (!endpoints.directIpv6Port) return; // Skip only if OS completely disabled IPv6

  hub.onRpc(async (p) => ({ v6: true, p }));

  const hubRelaySrv = createHttpServer((_req, res) => res.writeHead(404).end());
  hubRelaySrv.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise((r) => hubRelaySrv.listen(0, "127.0.0.1", r));

  const spoke = new PeerTransportManager({
    localDeviceId: "zzz_spoke_v62345",
    directHost: "127.0.0.1",
    directPort: 0,
    directIpv6Host: "::1",
    directIpv6Port: 0,
    enableIpv6: true,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    nicPollIntervalMs: 60_000,
    localIpv6Overrides: ["::1"],
  });
  await spoke.start();

  t.after(async () => {
    await spoke.close();
    await hub.close();
    await new Promise((r) => hubRelaySrv.close(r));
  });

  // Connect via relay first without LAN IP -> Rendezvous discovers IPv6 & upgrades to Tier 2 ipv6!
  hub.upsertPeer({ deviceId: "zzz_spoke_v62345", peerToken }, { autoConnect: false });
  spoke.upsertPeer({
    deviceId: "aaa_hub_v6234567",
    peerToken,
    relayUrl: `ws://127.0.0.1:${hubRelaySrv.address().port}/api/peers/ws`,
  });

  await waitForCondition(() => spoke.getPeerLinkState("aaa_hub_v6234567").tier === "ipv6", {
    timeoutMs: 4000,
    message: "Expected Tier 2 IPv6 upgrade via Rendezvous",
  });
  assert.equal(spoke.getPeerLinkState("aaa_hub_v6234567").routeMode, "direct");
  const res = await spoke.sendRpc("aaa_hub_v6234567", { check: "v6" });
  assert.equal(res.v6, true);
});

test("Router DHCP LAN IP change: single-shot HMAC hubId discovery & reconnect to new LAN IP", async (t) => {
  const peerToken = "dhcp-lan-change-secret";
  const hubId = "win_hub_dhcp2345";
  const { packet, nonce } = encodeLanDiscoveryQuery({ hubId, peerToken, replyPort: 45000 });

  // Verify zero plaintext device/hub/token leaks in discovery packet
  assert.equal(packet.length, 55);
  assert.equal(packet.includes("win_hub"), false);
  assert.equal(packet.includes("dhcp-lan"), false);
  assert.ok(verifyLanDiscoveryQuery({ packet, hubId, peerToken }));
  assert.equal(verifyLanDiscoveryQuery({ packet, hubId: "wrong_hub", peerToken }), null);
  assert.equal(verifyLanDiscoveryQuery({ packet, hubId, peerToken: "wrong_token" }), null);

  const encRes = encodeLanDiscoveryResponse({
    peerToken,
    reqNonce: nonce,
    deviceId: hubId,
    hubId,
    directPort: 9999,
    lanIps: ["10.0.0.88"],
  });
  const decRes = decodeLanDiscoveryResponse({
    packet: encRes,
    peerToken,
    expectedReqNonce: nonce,
    expectedDeviceId: hubId,
  });
  assert.deepEqual(decRes.lanIps, ["10.0.0.88"]);
  assert.equal(decRes.directPort, 9999);

  // Live single-shot discovery recovery when Hub's old LAN port disappears & Hub moved to new directPort
  const newHub = new PeerTransportManager({
    localDeviceId: hubId,
    hubId,
    directHost: "127.0.0.1",
    directPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: true,
    lanDiscoveryPort: 0,
    nicPollIntervalMs: 60_000,
    networkInterfacesFn: () => ({
      eth0: [{ family: "IPv4", address: "127.0.0.1", netmask: "255.0.0.0", internal: false }],
    }),
  });
  await newHub.start();
  newHub.upsertPeer({ deviceId: "mac_spoke_dhcp23", peerToken }, { autoConnect: false });
  newHub.onRpc(async () => ({ recoveredLan: true }));

  const spoke = new PeerTransportManager({
    localDeviceId: "mac_spoke_dhcp23",
    directHost: "127.0.0.1",
    directPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: true,
    lanDiscoveryPort: 0,
    discoveryTargets: [{ ip: "127.0.0.1", port: newHub.lanDiscoveryPort }],
    lanProbeTimeoutMs: 250,
    nicPollIntervalMs: 60_000,
  });

  t.after(async () => {
    await spoke.close();
    await newHub.close();
  });

  // Allocate dead port for stale pre-DHCP LAN candidate
  const staleSrv = net.createServer();
  await new Promise((r) => staleSrv.listen(0, "127.0.0.1", r));
  const stalePort = staleSrv.address().port;
  await new Promise((r) => staleSrv.close(r));

  spoke.upsertPeer({
    deviceId: hubId,
    hubId,
    peerToken,
    lanCandidates: [{ ip: "127.0.0.1", port: stalePort }],
  });

  await waitForCondition(() => spoke.getPeerLinkState(hubId).connected, {
    timeoutMs: 4000,
    message: "Expected single-shot encrypted discovery to locate Hub's new LAN endpoint",
  });
  assert.equal(spoke.getPeerLinkState(hubId).tier, "lan");
  assert.equal((await spoke.sendRpc(hubId, {})).recoveredLan, true);
});

test("5~10 min router reboot capped backoff (1s->2s->4s->8s->15s->15~20s) and instant 0ms reconnect on NIC recovery", async (t) => {
  // Verify exact backoff curve over 40 attempts (> 10 minutes)
  assert.equal(computeReconnectDelayMs(0), 1000);
  assert.equal(computeReconnectDelayMs(1), 2000);
  assert.equal(computeReconnectDelayMs(2), 4000);
  assert.equal(computeReconnectDelayMs(3), 8000);
  assert.equal(computeReconnectDelayMs(4), 15000);
  for (let attempt = 5; attempt <= 40; attempt += 1) {
    const low = computeReconnectDelayMs(attempt, { randomFn: () => 0 });
    const high = computeReconnectDelayMs(attempt, { randomFn: () => 0.999999 });
    assert.equal(low, 15000);
    assert.equal(high, 20000);
  }

  // Live NIC drop & instant 0ms reconnect recovery test
  let nicOnline = false;
  let currentHubPort = 0;
  const peerToken = "reboot-recovery-token";
  const hubId = "win_hub_reboot23";

  const hub = new PeerTransportManager({
    localDeviceId: hubId,
    directHost: "127.0.0.1",
    directPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    nicPollIntervalMs: 60_000,
  });
  await hub.start();
  currentHubPort = hub.directPort;
  hub.onRpc(async () => ({ aliveAfterReboot: true }));

  const spoke = new PeerTransportManager({
    localDeviceId: "mac_spoke_rebt23",
    enableDirectListener: false,
    enableLanDiscovery: false,
    enableIpv6: false,
    enableUdpPunch: false,
    lanProbeTimeoutMs: 250,
    nicPollIntervalMs: 80,
    // Set large cap so if NIC recovery didn't reset backoff, test would time out!
    backoffScheduleMs: [50, 5000, 15000],
    backoffCapMinMs: 15000,
    backoffCapMaxMs: 20000,
    networkInterfacesFn: () =>
      nicOnline
        ? { en0: [{ family: "IPv4", address: "192.168.1.44", netmask: "255.255.255.0", internal: false }] }
        : {},
  });

  t.after(async () => {
    await spoke.close();
    await hub.close();
  });

  // Allocate unreachable port initially so first attempts fail and climb to 5000ms backoff
  const closedSrv = net.createServer();
  await new Promise((r) => closedSrv.listen(0, "127.0.0.1", r));
  const unreachablePort = closedSrv.address().port;
  await new Promise((r) => closedSrv.close(r));

  hub.upsertPeer({ deviceId: "mac_spoke_rebt23", peerToken }, { autoConnect: false });
  spoke.upsertPeer({
    deviceId: hubId,
    peerToken,
    lanCandidates: [{ ip: "127.0.0.1", port: unreachablePort }],
  });

  await waitForCondition(() => spoke.getPeerLinkState(hubId).reconnectAttempt >= 2, {
    timeoutMs: 3000,
    message: "Expected reconnect attempts to climb while NIC has no IP",
  });
  assert.equal(spoke.getPeerLinkState(hubId).status, "reconnecting");
  assert.equal(spoke.getPeerLinkState(hubId).connected, false);
  assert.ok(spoke.getPeerLinkState(hubId).nextRetryDelayMs >= 5000);

  // Router finishes rebooting: update Hub candidate & bring NIC IP back!
  spoke.peers.get(hubId).remoteLanCandidates = [{ ip: "127.0.0.1", port: currentHubPort }];
  const recoveredAt = Date.now();
  nicOnline = true;

  await waitForCondition(() => spoke.getPeerLinkState(hubId).connected, {
    timeoutMs: 1200,
    message: "Expected instant reconnect upon NIC IP recovery without waiting 5s+ backoff",
  });
  const elapsed = Date.now() - recoveredAt;
  assert.ok(elapsed < 1200, `Expected fast NIC recovery reconnect, took ${elapsed}ms`);
  assert.equal(spoke.getPeerLinkState(hubId).status, "online");
  assert.equal(spoke.getPeerLinkState(hubId).reconnectAttempt, 0);
  assert.equal((await spoke.sendRpc(hubId, {})).aliveAfterReboot, true);
});

test("src/server.js exposes /api/peers/ws upgrade endpoint and drops unauthorized clients cleanly", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-p3-srv-"));

  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      CONNECTION_MODE: "local",
      LOCALMCP_RUNTIME_DIR: tmpDir,
      LOCAL_CONTROL_ROOTS: tmpDir,
      LOCAL_MCP_PEER_DIRECT_PORT: "0",
      LOCAL_MCP_PEER_UDP_PORT: "0",
      LOCAL_MCP_PEER_LAN_DISCOVERY_PORT: "0",
      LOCAL_MCP_PEER_DISABLE_UDP_PUNCH: "1",
      APPDATA: tmpDir,
      HOME: tmpDir,
      USERPROFILE: tmpDir,
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.resume();
  child.stderr?.resume();

  t.after(async () => {
    if (child.exitCode === null && !child.killed) {
      try { child.kill("SIGTERM"); } catch {}
    }
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        const tmr = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          resolve();
        }, 2000);
        tmr.unref?.();
        child.once("exit", () => {
          clearTimeout(tmr);
          resolve();
        });
      });
    }
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {});
  });

  await waitForCondition(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, { timeoutMs: 8000, message: "src/server.js did not become ready" });

  let gotChallenge = false;
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/api/peers/ws`, {
    keepaliveMs: 0,
    onText(text, wsConn) {
      const msg = JSON.parse(text);
      if (msg.kind === "auth_challenge") {
        gotChallenge = true;
        wsConn.sendJson({
          kind: "auth_response",
          clientDeviceId: "win_unauthorized1",
          serverDeviceId: msg.serverDeviceId,
          clientNonce: "bad",
          serverNonce: msg.serverNonce,
          tier: "relay",
          clientMac: "0".repeat(64),
        });
      }
    },
  });

  await waitForCondition(() => gotChallenge && ws.closed, {
    timeoutMs: 2500,
    message: "Expected /api/peers/ws on src/server.js to challenge and drop unauthorized client",
  });
  assert.equal(ws.closed, true);
});

test("half-open zombie socket is detected by active heartbeat, proactively destroyed, and auto-reconnected", async (t) => {
  const token = "lmcp_pt_zombie_heartbeat_" + "a".repeat(32);
  const hubId = "mac_hb_hub";
  const spokeId = "win_hb_spoke";

  const hub = new PeerTransportManager({
    localDeviceId: hubId,
    directHost: "127.0.0.1",
    directPort: 0,
    udpPort: 0,
    lanDiscoveryPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    heartbeatIntervalMs: 0,
    wsKeepaliveMs: 0,
  });
  const spoke = new PeerTransportManager({
    localDeviceId: spokeId,
    directHost: "127.0.0.1",
    directPort: 0,
    udpPort: 0,
    lanDiscoveryPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    heartbeatIntervalMs: 120,
    heartbeatTimeoutMs: 220,
    heartbeatMaxMissed: 2,
    backoffScheduleMs: [60, 120, 250],
    wsKeepaliveMs: 0,
  });
  t.after(async () => {
    await spoke.close();
    await hub.close();
  });

  const hubEp = await hub.start();
  await spoke.start();

  hub.onRpc(async () => ({ ok: true }));
  hub.upsertPeer({ deviceId: spokeId, peerToken: token }, { autoConnect: false });
  spoke.upsertPeer(
    {
      deviceId: hubId,
      peerToken: token,
      lanCandidates: [{ ip: "127.0.0.1", port: hubEp.directPort }],
    },
    { autoConnect: true }
  );

  await waitForCondition(() => spoke.getPeerLinkState(hubId).connected, {
    timeoutMs: 3000,
    message: "Initial LAN link did not connect",
  });
  const firstLink = spoke.peers.get(hubId).activeLink;
  assert.ok(firstLink && !firstLink.closed);

  let blackholePing = true;
  const origHandle = hub._handlePeerParsedMessage.bind(hub);
  hub._handlePeerParsedMessage = (peer, link, msg) => {
    if (blackholePing && msg?.kind === "link_ping") {
      return;
    }
    return origHandle(peer, link, msg);
  };

  let sawDisconnect = false;
  spoke.onStateChange((id, st) => {
    if (id === hubId && !st.connected) sawDisconnect = true;
  });

  await waitForCondition(() => firstLink.closed && sawDisconnect, {
    timeoutMs: 2500,
    message: "Expected active heartbeat to detect half-open zombie socket and close it",
  });

  blackholePing = false;
  await waitForCondition(
    () => {
      const cur = spoke.peers.get(hubId)?.activeLink;
      return Boolean(cur && !cur.closed && cur !== firstLink);
    },
    {
      timeoutMs: 3000,
      message: "Expected peer to automatically reconnect cleanly after zombie socket teardown",
    }
  );
  const recovered = await spoke.sendRpc(hubId, { method: "ping" }, 2000);
  assert.equal(recovered.ok, true);
  assert.equal(spoke.getPeerLinkState(hubId).missedHeartbeats, 0);
});

test("single-flight connectPeer deduplicates concurrent calls before start and cleans up all timers on removePeer", async (t) => {
  const token = "lmcp_pt_singleflight_" + "b".repeat(32);
  const hubId = "mac_sf_hub";
  const spokeId = "win_sf_spoke";

  const hub = new PeerTransportManager({
    localDeviceId: hubId,
    directHost: "127.0.0.1",
    directPort: 0,
    udpPort: 0,
    lanDiscoveryPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    wsKeepaliveMs: 0,
  });
  const spoke = new PeerTransportManager({
    localDeviceId: spokeId,
    directHost: "127.0.0.1",
    directPort: 0,
    udpPort: 0,
    lanDiscoveryPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    heartbeatIntervalMs: 500,
    directProbeIntervalMs: 500,
    wsKeepaliveMs: 0,
  });
  t.after(async () => {
    await spoke.close();
    await hub.close();
  });

  const hubEp = await hub.start();
  hub.upsertPeer({ deviceId: spokeId, peerToken: token }, { autoConnect: false });
  spoke.upsertPeer(
    {
      deviceId: hubId,
      peerToken: token,
      lanCandidates: [{ ip: "127.0.0.1", port: hubEp.directPort }],
    },
    { autoConnect: false }
  );

  let dialCount = 0;
  const origDial = spoke._dialPeerWs.bind(spoke);
  spoke._dialPeerWs = async (...args) => {
    dialCount += 1;
    return origDial(...args);
  };

  const results = await Promise.all(Array.from({ length: 8 }, () => spoke.connectPeer(hubId)));
  const uniqueLinks = new Set(results.filter(Boolean));
  assert.equal(uniqueLinks.size, 1, "All concurrent connectPeer callers should share the single link");
  assert.equal(dialCount, 1, "Single-flight connectPeer must dial only once");
  assert.equal(spoke.activeWsSet.size, 1, "No duplicate sockets should be opened");

  const peerEntry = spoke.peers.get(hubId);
  assert.ok(peerEntry.heartbeatTimer, "Heartbeat timer should be active");
  spoke.removePeer(hubId);
  assert.equal(peerEntry.heartbeatTimer, null);
  assert.equal(peerEntry.initialProbeTimer, null);
  assert.equal(peerEntry.directProbeTimer, null);
  assert.equal(peerEntry.reconnectTimer, null);
  assert.equal(spoke.peers.has(hubId), false);
});

test("in-flight idempotent RPC seamlessly fails over from abruptly killed direct LAN link to healthy standby Relay", async (t) => {
  const token = "lmcp_pt_failover_rpc_" + "c".repeat(32);
  const hubId = "mac_fo_hub";
  const spokeId = "win_fo_spoke";

  const hub = new PeerTransportManager({
    localDeviceId: hubId,
    directHost: "127.0.0.1",
    directPort: 0,
    udpPort: 0,
    lanDiscoveryPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    wsKeepaliveMs: 0,
  });
  const spoke = new PeerTransportManager({
    localDeviceId: spokeId,
    directHost: "127.0.0.1",
    directPort: 0,
    udpPort: 0,
    lanDiscoveryPort: 0,
    enableIpv6: false,
    enableUdpPunch: false,
    enableLanDiscovery: false,
    relayStandbyMode: "lowfreq",
    lanHeadStartMs: 0,
    wsKeepaliveMs: 0,
  });

  const relaySrv = createHttpServer((_req, res) => res.writeHead(404).end());
  relaySrv.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    hub.handleUpgrade(req, socket, head, url, { defaultTier: "relay" });
  });
  await new Promise((r) => relaySrv.listen(0, "127.0.0.1", r));
  const relayPort = relaySrv.address().port;

  t.after(async () => {
    await spoke.close();
    await hub.close();
    await new Promise((r) => relaySrv.close(r));
  });

  const hubEp = await hub.start();
  await spoke.start();

  const seenTiers = [];
  hub.onRpc(async (payload, ctx) => {
    seenTiers.push(ctx.tier);
    if (ctx.tier === "lan") {
      await new Promise((r) => setTimeout(r, 250));
    }
    return { ok: true, viaTier: ctx.tier, method: payload.method };
  });

  hub.upsertPeer({ deviceId: spokeId, peerToken: token }, { autoConnect: false });
  spoke.upsertPeer(
    {
      deviceId: hubId,
      peerToken: token,
      relayUrl: `ws://127.0.0.1:${relayPort}/api/peers/ws?tier=relay`,
      lanCandidates: [{ ip: "127.0.0.1", port: hubEp.directPort }],
    },
    { autoConnect: true }
  );

  await waitForCondition(() => {
    const p = spoke.peers.get(hubId);
    return Boolean(p?.links.get("lan") && p?.links.get("relay") && p?.activeLink?.tier === "lan");
  }, { timeoutMs: 4000, message: "Expected both LAN active and Relay standby links to be established" });

  const lanLink = spoke.peers.get(hubId).links.get("lan");
  const rpcPromise = spoke.sendRpc(
    hubId,
    { jsonrpc: "2.0", id: "fo-1", method: "tools/call", params: { name: "computer_status", arguments: {} } },
    4000
  );

  // Abruptly destroy direct LAN socket while idempotent RPC is in-flight
  await new Promise((r) => setTimeout(r, 40));
  lanLink.destroy(1006, "lan_dropped");

  const res = await rpcPromise;
  assert.equal(res.ok, true);
  assert.equal(res.viaTier, "relay");
  assert.equal(spoke.getPeerLinkState(hubId).tier, "relay");
  assert.equal(spoke.getPeerLinkState(hubId).connected, true);
  assert.ok(seenTiers.includes("relay"));
});
