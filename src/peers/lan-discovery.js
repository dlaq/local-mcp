import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import { normalizeEndpoints } from "./store.js";

export const DEFAULT_DISCOVERY_PORT = 41237;
export const DEFAULT_MULTICAST_ADDR = "239.255.87.87";
export const DEFAULT_LEASE_TTL_MS = 25_000;
export const DEFAULT_PROBE_INTERVAL_MS = 2_500;
export const DEFAULT_REQUEST_TTL_MS = 60_000;
export const DEFAULT_REQUEST_COOLDOWN_MS = 8_000;

const APP_MAGIC = "localmcp-airdrop";
const MAX_UDP_PACKET_BYTES = 8192;
const MAX_NEARBY_PEERS = 64;
const MAX_PENDING_INCOMING = 16;
const MAX_OUTBOUND_REQUESTS = 32;
const NEARBY_STALE_MS = 12_000;

function derivePairAesKey(myPrivateKey, peerPubB64, saltBuf, contextStr = "localmcp-lan-pair-v1") {
  const peerPubKey = createPublicKey({
    key: Buffer.from(String(peerPubB64 || ""), "base64"),
    format: "der",
    type: "spki",
  });
  const shared = diffieHellman({ privateKey: myPrivateKey, publicKey: peerPubKey });
  const rawKey = hkdfSync("sha256", shared, saltBuf, Buffer.from(contextStr, "utf8"), 32);
  return Buffer.from(rawKey);
}

function encryptPairEnvelope({ type, requestId, fromHubId, toHubId, myPrivateKey, myPubB64, peerPubB64, payload }) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = derivePairAesKey(myPrivateKey, peerPubB64, salt);
  const aad = Buffer.from(`${type}:${requestId}:${fromHubId}:${toHubId}`, "utf8");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    app: APP_MAGIC,
    v: 1,
    type,
    requestId,
    fromHubId,
    toHubId,
    senderEcdhPubKey: myPubB64,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function decryptPairEnvelope(pkt, myPrivateKey, expectedToHubId) {
  if (!pkt || pkt.app !== APP_MAGIC || pkt.toHubId !== expectedToHubId) return null;
  if (!pkt.requestId || !pkt.fromHubId || !pkt.senderEcdhPubKey) return null;
  const salt = Buffer.from(String(pkt.salt || ""), "base64");
  const iv = Buffer.from(String(pkt.iv || ""), "base64");
  const tag = Buffer.from(String(pkt.tag || ""), "base64");
  const ciphertext = Buffer.from(String(pkt.ciphertext || ""), "base64");
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    return null;
  }
  const key = derivePairAesKey(myPrivateKey, pkt.senderEcdhPubKey, salt);
  const aad = Buffer.from(`${pkt.type}:${pkt.requestId}:${pkt.fromHubId}:${pkt.toHubId}`, "utf8");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  const inner = JSON.parse(plain);
  const ageMs = Math.abs(Date.now() - Number(inner?.ts || 0));
  if (!Number.isFinite(ageMs) || ageMs > 120_000) return null;
  if (inner.requestId !== pkt.requestId || inner.fromHubId !== pkt.fromHubId) return null;
  return inner;
}

function sendTransientUdpPacket(buf, port, host) {
  return new Promise((resolve) => {
    let sock;
    try {
      sock = dgram.createSocket({ type: "udp4" });
      sock.once("error", () => {
        try { sock.close(); } catch {}
        resolve(false);
      });
      sock.send(buf, port, host, (err) => {
        try { sock.close(); } catch {}
        resolve(!err);
      });
    } catch {
      try { sock?.close(); } catch {}
      resolve(false);
    }
  });
}

export function createLanDiscovery({
  config = null,
  peerStore,
  discoveryPort = DEFAULT_DISCOVERY_PORT,
  controlPort: preferredControlPort = 0,
  multicastAddress = DEFAULT_MULTICAST_ADDR,
  bindHost = "0.0.0.0",
  controlBindHost = "",
  enableMulticast = true,
  enableBroadcast = true,
  extraProbeTargets = [],
  probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS,
  defaultLeaseTtlMs = DEFAULT_LEASE_TTL_MS,
  requestTtlMs = DEFAULT_REQUEST_TTL_MS,
  requestCooldownMs = DEFAULT_REQUEST_COOLDOWN_MS,
  onEvent = null,
} = {}) {
  if (!peerStore) {
    throw new Error("createLanDiscovery requires peerStore.");
  }

  const events = new EventEmitter();
  const nearbyPeers = new Map();
  const pendingIncoming = new Map();
  const outboundRequests = new Map();
  const sourceCooldownUntil = new Map();

  let active = false;
  let leaseExpiresAt = 0;
  let leaseTimer = null;
  let probeTimer = null;
  let pruneTimer = null;
  let leaseGen = 0;
  let controlSocket = null;
  let multicastSocket = null;
  let boundControlPort = 0;
  let ecdhKeys = null;
  let ecdhPubB64 = "";
  let dynamicProbeTargets = [];
  let packetCountSent = 0;
  let packetCountReceived = 0;
  let disposed = false;

  function emitUi(type, payload) {
    events.emit(type, payload);
    if (typeof onEvent === "function") {
      try {
        onEvent({ type, ...payload, time: new Date().toISOString() });
      } catch {}
    }
  }

  function pruneStaleState(now = Date.now()) {
    for (const [id, entry] of nearbyPeers.entries()) {
      if (!entry || now - entry.lastSeenAt > NEARBY_STALE_MS) {
        nearbyPeers.delete(id);
      }
    }
    for (const [reqId, req] of pendingIncoming.entries()) {
      if (!req || req.expiresAt <= now) {
        pendingIncoming.delete(reqId);
      }
    }
    for (const [reqId, req] of outboundRequests.entries()) {
      if (!req || req.expiresAt <= now) {
        outboundRequests.delete(reqId);
      }
    }
    for (const [hubId, until] of sourceCooldownUntil.entries()) {
      if (until <= now) {
        sourceCooldownUntil.delete(hubId);
      }
    }
  }

  function buildDiscoveryPacket(type) {
    const self = peerStore.getSelfInfo();
    return {
      app: APP_MAGIC,
      v: 1,
      type,
      hubId: self.hubId,
      displayName: self.displayName,
      hostname: self.hostname,
      platform: self.platform,
      httpPort: self.port,
      udpPort: boundControlPort,
      publicWsUrl: self.endpoints.publicWsUrl || "",
      lanAddresses: self.endpoints.lanAddresses || [],
      ipv6Addresses: self.endpoints.ipv6Addresses || [],
      ecdhPubKey: ecdhPubB64,
      ts: Date.now(),
    };
  }

  function sendPacketOnControl(payload, port, host) {
    if (!controlSocket || !port || !host) return false;
    try {
      const buf = Buffer.from(JSON.stringify(payload), "utf8");
      if (buf.length > MAX_UDP_PACKET_BYTES) return false;
      packetCountSent += 1;
      controlSocket.send(buf, port, host, () => {});
      return true;
    } catch {
      return false;
    }
  }

  function collectProbeDestinations() {
    const targets = new Map();
    const addTarget = (host, port) => {
      const cleanHost = String(host || "").trim();
      const numPort = Number(port || 0);
      if (!cleanHost || !Number.isInteger(numPort) || numPort < 1 || numPort > 65535) return;
      targets.set(`${cleanHost}:${numPort}`, { host: cleanHost, port: numPort });
    };

    if (discoveryPort > 0) {
      if (enableMulticast && multicastAddress) {
        addTarget(multicastAddress, discoveryPort);
      }
      if (enableBroadcast) {
        addTarget("255.255.255.255", discoveryPort);
        const { lanBroadcasts } = peerStore.getSelfEndpoints();
        for (const bcast of lanBroadcasts) {
          addTarget(bcast, discoveryPort);
        }
      }
    }

    for (const item of [...extraProbeTargets, ...dynamicProbeTargets]) {
      if (item && typeof item === "object") {
        addTarget(item.host || "127.0.0.1", item.port);
      }
    }
    return Array.from(targets.values());
  }

  function sendProbe() {
    if (!active || !controlSocket) return 0;
    const pkt = buildDiscoveryPacket("DISCOVER_PROBE");
    const destinations = collectProbeDestinations();
    let count = 0;
    for (const dest of destinations) {
      if (sendPacketOnControl(pkt, dest.port, dest.host)) {
        count += 1;
      }
    }
    return count;
  }

  function sendGoodbye() {
    if (!controlSocket || !ecdhPubB64) return;
    const pkt = buildDiscoveryPacket("GOODBYE");
    for (const dest of collectProbeDestinations()) {
      sendPacketOnControl(pkt, dest.port, dest.host);
    }
  }

  function recordNearbyPeer(pkt, rinfo) {
    const self = peerStore.getSelfInfo();
    const hubId = String(pkt.hubId || "").trim();
    if (!hubId || hubId === self.hubId) return null;
    if (!pkt.ecdhPubKey || typeof pkt.ecdhPubKey !== "string") return null;

    if (!nearbyPeers.has(hubId) && nearbyPeers.size >= MAX_NEARBY_PEERS) {
      const oldestKey = nearbyPeers.keys().next().value;
      if (oldestKey) nearbyPeers.delete(oldestKey);
    }

    const udpPort = Number(pkt.udpPort || rinfo.port || 0);
    if (!Number.isInteger(udpPort) || udpPort < 1 || udpPort > 65535) return null;

    const existingPair = peerStore.getPeer(hubId);
    const entry = {
      deviceId: hubId,
      hubId,
      displayName: String(pkt.displayName || pkt.hostname || hubId).trim().slice(0, 80),
      hostname: String(pkt.hostname || "").trim().slice(0, 80),
      platform: String(pkt.platform || "linux").trim().slice(0, 24),
      httpPort: Number(pkt.httpPort || 0) || 0,
      udpPort,
      address: String(rinfo.address || "").trim(),
      endpoints: normalizeEndpoints(
        {
          publicWsUrl: pkt.publicWsUrl || "",
          lanAddresses: Array.isArray(pkt.lanAddresses) ? pkt.lanAddresses : [],
          ipv6Addresses: Array.isArray(pkt.ipv6Addresses) ? pkt.ipv6Addresses : [],
        },
        Number(pkt.httpPort || 0) || 0
      ),
      ecdhPubKey: pkt.ecdhPubKey,
      paired: Boolean(existingPair),
      directLan: true,
      lastSeenAt: Date.now(),
    };
    nearbyPeers.set(hubId, entry);
    return entry;
  }

  function handlePairRequestPacket(pkt, rinfo) {
    if (!active || !ecdhKeys) return;
    const self = peerStore.getSelfInfo();
    const now = Date.now();
    pruneStaleState(now);

    const fromHubId = String(pkt.fromHubId || "").trim();
    const requestId = String(pkt.requestId || "").trim();
    if (!fromHubId || !requestId || fromHubId === self.hubId) return;
    if (pendingIncoming.has(requestId)) return;

    const cooldownUntil = Number(sourceCooldownUntil.get(fromHubId) || 0);
    if (cooldownUntil > now) return;
    for (const req of pendingIncoming.values()) {
      if (req.fromHubId === fromHubId) return;
    }
    if (pendingIncoming.size >= MAX_PENDING_INCOMING) return;

    let inner;
    try {
      inner = decryptPairEnvelope(pkt, ecdhKeys.privateKey, self.hubId);
    } catch {
      return;
    }
    if (!inner) return;

    sourceCooldownUntil.set(fromHubId, now + requestCooldownMs);
    const replyPort = Number(inner.udpPort || rinfo.port || 0);
    if (!Number.isInteger(replyPort) || replyPort < 1 || replyPort > 65535) return;

    const permission = inner.requestedPermission === "full" ? "full" : "readonly";
    const pending = {
      requestId,
      fromHubId,
      deviceId: fromHubId,
      displayName: String(inner.fromName || inner.fromHostname || fromHubId).trim().slice(0, 80),
      hostname: String(inner.fromHostname || "").trim().slice(0, 80),
      platform: String(inner.fromPlatform || "linux").trim().slice(0, 24),
      requestedPermission: permission,
      endpoints: normalizeEndpoints(inner.endpoints || {}),
      outboundTokenForPeer: String(inner.outboundTokenForPeer || "").trim(),
      senderEcdhPubKey: pkt.senderEcdhPubKey,
      receiverPrivateKey: ecdhKeys.privateKey,
      receiverPublicKeyB64: ecdhPubB64,
      replyAddress: String(rinfo.address || "").trim(),
      replyPort,
      createdAt: now,
      expiresAt: now + requestTtlMs,
    };
    pendingIncoming.set(requestId, pending);

    emitUi("peer_lan_request", {
      request: sanitizeIncomingRequest(pending),
    });
  }

  async function handlePairApprovePacket(pkt, rinfo) {
    const self = peerStore.getSelfInfo();
    const requestId = String(pkt.requestId || "").trim();
    const outbound = outboundRequests.get(requestId);
    if (!outbound || outbound.expiresAt <= Date.now()) return;
    if (pkt.fromHubId !== outbound.targetHubId) return;

    let inner;
    try {
      inner = decryptPairEnvelope(pkt, outbound.senderPrivateKey, self.hubId);
    } catch {
      return;
    }
    if (!inner || !inner.peerToken) return;

    outboundRequests.delete(requestId);

    const saved = peerStore.upsertPeer({
      deviceId: outbound.targetHubId,
      alias: inner.displayName || outbound.targetDisplayName || outbound.targetHubId,
      hostname: inner.hostname || outbound.targetHostname || "",
      platform: inner.platform || outbound.targetPlatform || "linux",
      role: "peer",
      permission: outbound.requestedPermission,
      peerToken: outbound.outboundTokenForPeer,
      outboundToken: inner.peerToken,
      endpoints: inner.endpoints || outbound.targetEndpoints || {},
    });

    const nearby = nearbyPeers.get(outbound.targetHubId);
    if (nearby) {
      nearby.paired = true;
    }

    const ackPkt = {
      app: APP_MAGIC,
      v: 1,
      type: "PAIR_ACK",
      requestId,
      fromHubId: self.hubId,
      toHubId: outbound.targetHubId,
    };
    const replyHost = rinfo.address || outbound.targetAddress;
    const replyPort = outbound.targetUdpPort || rinfo.port;
    if (controlSocket) {
      sendPacketOnControl(ackPkt, replyPort, replyHost);
    } else {
      await sendTransientUdpPacket(Buffer.from(JSON.stringify(ackPkt), "utf8"), replyPort, replyHost);
    }

    emitUi("peer_lan_paired", {
      requestId,
      peer: saved,
    });
  }

  function handlePairRejectPacket(pkt) {
    const self = peerStore.getSelfInfo();
    const requestId = String(pkt.requestId || "").trim();
    const outbound = outboundRequests.get(requestId);
    if (!outbound || pkt.fromHubId !== outbound.targetHubId) return;

    let inner;
    try {
      inner = decryptPairEnvelope(pkt, outbound.senderPrivateKey, self.hubId);
    } catch {
      return;
    }
    if (!inner) return;
    outboundRequests.delete(requestId);
    emitUi("peer_lan_rejected", {
      requestId,
      deviceId: outbound.targetHubId,
    });
  }

  function handleIncomingPacket(rawBuf, rinfo) {
    if (!rawBuf || rawBuf.length > MAX_UDP_PACKET_BYTES) return;
    let pkt;
    try {
      pkt = JSON.parse(rawBuf.toString("utf8"));
    } catch {
      return;
    }
    if (!pkt || pkt.app !== APP_MAGIC || pkt.v !== 1 || typeof pkt.type !== "string") return;

    packetCountReceived += 1;
    const self = peerStore.getSelfInfo();

    if (pkt.type === "DISCOVER_PROBE" || pkt.type === "ANNOUNCE" || pkt.type === "DISCOVER_RESPONSE") {
      if (!active) return;
      const entry = recordNearbyPeer(pkt, rinfo);
      if (entry && pkt.type === "DISCOVER_PROBE") {
        const resp = buildDiscoveryPacket("DISCOVER_RESPONSE");
        sendPacketOnControl(resp, entry.udpPort, entry.address);
      }
      return;
    }

    if (pkt.type === "GOODBYE") {
      if (pkt.hubId && pkt.hubId !== self.hubId) {
        nearbyPeers.delete(String(pkt.hubId));
      }
      return;
    }

    if (pkt.type === "PAIR_REQUEST") {
      handlePairRequestPacket(pkt, rinfo);
      return;
    }

    if (pkt.type === "PAIR_APPROVE") {
      void handlePairApprovePacket(pkt, rinfo);
      return;
    }

    if (pkt.type === "PAIR_REJECT") {
      handlePairRejectPacket(pkt);
    }
  }

  function bindSingleSocket(sock, port, host) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        sock.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        sock.off("error", onError);
        resolve();
      };
      sock.once("error", onError);
      sock.once("listening", onListening);
      try {
        sock.bind({ port, address: host || "0.0.0.0", exclusive: false });
      } catch (err) {
        sock.off("error", onError);
        sock.off("listening", onListening);
        reject(err);
      }
    });
  }

  async function startSockets(gen) {
    const ctlSock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    ctlSock.on("error", () => {});
    ctlSock.on("message", (msg, rinfo) => handleIncomingPacket(msg, rinfo));
    await bindSingleSocket(ctlSock, preferredControlPort, controlBindHost || bindHost || "0.0.0.0");
    if (disposed || gen !== leaseGen) {
      try { ctlSock.close(); } catch {}
      return false;
    }
    try { ctlSock.setBroadcast(true); } catch {}
    try { ctlSock.setMulticastLoopback(true); } catch {}

    let mcastSock = null;
    if (discoveryPort > 0) {
      try {
        mcastSock = dgram.createSocket({ type: "udp4", reuseAddr: true });
        mcastSock.on("error", () => {});
        mcastSock.on("message", (msg, rinfo) => handleIncomingPacket(msg, rinfo));
        await bindSingleSocket(mcastSock, discoveryPort, bindHost || "0.0.0.0");
        if (disposed || gen !== leaseGen) {
          try { mcastSock.close(); } catch {}
          try { ctlSock.close(); } catch {}
          return false;
        }
        try { mcastSock.setBroadcast(true); } catch {}
        if (enableMulticast && multicastAddress) {
          try {
            if (bindHost === "127.0.0.1") {
              mcastSock.addMembership(multicastAddress, "127.0.0.1");
            } else {
              mcastSock.addMembership(multicastAddress);
            }
          } catch {
            try {
              mcastSock.addMembership(multicastAddress, "127.0.0.1");
            } catch {}
          }
          try { mcastSock.setMulticastLoopback(true); } catch {}
        }
      } catch {
        try { mcastSock?.close(); } catch {}
        mcastSock = null;
      }
    }

    controlSocket = ctlSock;
    multicastSocket = mcastSock;
    boundControlPort = ctlSock.address().port;
    return true;
  }

  function clearRuntimeTimers() {
    if (leaseTimer) {
      clearTimeout(leaseTimer);
      leaseTimer = null;
    }
    if (probeTimer) {
      clearInterval(probeTimer);
      probeTimer = null;
    }
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
  }

  function stop({ sendBye = true, clearNearby = true } = {}) {
    leaseGen += 1;
    clearRuntimeTimers();
    if (sendBye && active) {
      sendGoodbye();
    }
    active = false;
    leaseExpiresAt = 0;
    boundControlPort = 0;
    ecdhKeys = null;
    ecdhPubB64 = "";

    const ctl = controlSocket;
    const mcast = multicastSocket;
    controlSocket = null;
    multicastSocket = null;
    if (ctl) {
      try { ctl.close(); } catch {}
    }
    if (mcast) {
      try { mcast.close(); } catch {}
    }
    if (clearNearby) {
      nearbyPeers.clear();
    }
    return getStatus();
  }

  async function lease({ ttlMs = defaultLeaseTtlMs, probeTargets = null } = {}) {
    if (disposed) {
      throw new Error("LanDiscovery is closed.");
    }
    const effectiveTtl = Math.max(100, Math.min(120_000, Number(ttlMs) || defaultLeaseTtlMs));
    if (Array.isArray(probeTargets)) {
      dynamicProbeTargets = probeTargets;
    }

    const gen = ++leaseGen;
    leaseExpiresAt = Date.now() + effectiveTtl;

    if (!active || !controlSocket) {
      const keys = generateKeyPairSync("x25519");
      ecdhKeys = keys;
      ecdhPubB64 = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
      const ok = await startSockets(gen);
      if (!ok || gen !== leaseGen || disposed) {
        return getStatus();
      }
      active = true;
    }

    clearRuntimeTimers();
    leaseTimer = setTimeout(() => {
      stop({ sendBye: true, clearNearby: true });
    }, effectiveTtl);
    leaseTimer.unref?.();

    const intervalMs = Math.max(150, Number(probeIntervalMs) || DEFAULT_PROBE_INTERVAL_MS);
    probeTimer = setInterval(() => {
      if (!active) return;
      pruneStaleState();
      sendProbe();
    }, intervalMs);
    probeTimer.unref?.();

    pruneTimer = setInterval(() => {
      pruneStaleState();
    }, 3000);
    pruneTimer.unref?.();

    sendProbe();
    return getStatus();
  }

  function sanitizeNearby(entry) {
    const pairedPeer = peerStore.getPeer(entry.hubId);
    return {
      deviceId: entry.hubId,
      hubId: entry.hubId,
      displayName: entry.displayName,
      hostname: entry.hostname,
      platform: entry.platform,
      httpPort: entry.httpPort,
      udpPort: entry.udpPort,
      address: entry.address,
      endpoints: entry.endpoints,
      paired: Boolean(pairedPeer),
      directLan: true,
      lastSeenAt: entry.lastSeenAt,
    };
  }

  function sanitizeIncomingRequest(req) {
    return {
      requestId: req.requestId,
      deviceId: req.fromHubId,
      hubId: req.fromHubId,
      displayName: req.displayName,
      hostname: req.hostname,
      platform: req.platform,
      requestedPermission: req.requestedPermission,
      endpoints: req.endpoints,
      createdAt: req.createdAt,
      expiresAt: req.expiresAt,
    };
  }

  function getNearbyPeers() {
    pruneStaleState();
    return Array.from(nearbyPeers.values()).map(sanitizeNearby);
  }

  function getPendingRequests() {
    pruneStaleState();
    return Array.from(pendingIncoming.values()).map(sanitizeIncomingRequest);
  }

  function getStatus() {
    const now = Date.now();
    pruneStaleState(now);
    const remainingMs = active && leaseExpiresAt > now ? leaseExpiresAt - now : 0;
    return {
      active: Boolean(active),
      socketBound: Boolean(controlSocket || multicastSocket),
      discoveryPort,
      controlPort: boundControlPort,
      leaseExpiresAt: active ? leaseExpiresAt : 0,
      remainingMs,
      packetCountSent,
      packetCountReceived,
      nearby: getNearbyPeers(),
      pendingRequests: getPendingRequests(),
    };
  }

  async function requestPairing({ deviceId = "", targetDeviceId = "", hubId = "", permission = "readonly" } = {}) {
    if (!active || !controlSocket || !ecdhKeys) {
      throw new Error("LAN discovery is not active. Call discovery/lease first.");
    }
    const targetId = String(deviceId || targetDeviceId || hubId || "").trim();
    if (!targetId) {
      throw new Error("Target deviceId is required.");
    }
    pruneStaleState();
    const target = nearbyPeers.get(targetId);
    if (!target) {
      throw new Error("Target device not found in active LAN discovery.");
    }

    const self = peerStore.getSelfInfo();
    if (target.hubId === self.hubId) {
      throw new Error("Cannot pair with self.");
    }

    const reqPerm = permission === "full" ? "full" : "readonly";
    const requestId = `lan_${randomBytes(12).toString("base64url")}`;
    const outboundTokenForPeer = `lmcp_pt_${randomBytes(24).toString("base64url")}`;
    const pairKeys = generateKeyPairSync("x25519");
    const pairPubB64 = pairKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");

    const now = Date.now();
    if (outboundRequests.size >= MAX_OUTBOUND_REQUESTS) {
      const oldestKey = outboundRequests.keys().next().value;
      if (oldestKey) outboundRequests.delete(oldestKey);
    }

    outboundRequests.set(requestId, {
      requestId,
      targetHubId: target.hubId,
      targetDisplayName: target.displayName,
      targetHostname: target.hostname,
      targetPlatform: target.platform,
      targetEndpoints: target.endpoints,
      targetAddress: target.address,
      targetUdpPort: target.udpPort,
      targetEcdhPubKey: target.ecdhPubKey,
      senderPrivateKey: pairKeys.privateKey,
      senderPublicKeyB64: pairPubB64,
      outboundTokenForPeer,
      requestedPermission: reqPerm,
      createdAt: now,
      expiresAt: now + requestTtlMs,
    });

    const envelope = encryptPairEnvelope({
      type: "PAIR_REQUEST",
      requestId,
      fromHubId: self.hubId,
      toHubId: target.hubId,
      myPrivateKey: pairKeys.privateKey,
      myPubB64: pairPubB64,
      peerPubB64: target.ecdhPubKey,
      payload: {
        requestId,
        fromHubId: self.hubId,
        fromName: self.displayName,
        fromHostname: self.hostname,
        fromPlatform: self.platform,
        udpPort: boundControlPort,
        endpoints: self.endpoints,
        requestedPermission: reqPerm,
        outboundTokenForPeer,
        ts: now,
      },
    });

    sendPacketOnControl(envelope, target.udpPort, target.address);
    return {
      requestId,
      targetDeviceId: target.hubId,
      status: "pending",
      requestedPermission: reqPerm,
      expiresAt: now + requestTtlMs,
    };
  }

  async function approvePairing({ requestId, approve = true, reject = false, permission = "" } = {}) {
    pruneStaleState();
    const id = String(requestId || "").trim();
    const pending = id ? pendingIncoming.get(id) : null;
    if (!pending) {
      throw new Error("LAN pairing request not found or expired.");
    }
    pendingIncoming.delete(id);

    const self = peerStore.getSelfInfo();
    const shouldApprove = approve !== false && reject !== true;
    const targetPort = pending.replyPort;
    const targetHost = pending.replyAddress;

    if (!shouldApprove) {
      const rejectEnv = encryptPairEnvelope({
        type: "PAIR_REJECT",
        requestId: id,
        fromHubId: self.hubId,
        toHubId: pending.fromHubId,
        myPrivateKey: pending.receiverPrivateKey,
        myPubB64: pending.receiverPublicKeyB64,
        peerPubB64: pending.senderEcdhPubKey,
        payload: {
          requestId: id,
          fromHubId: self.hubId,
          ts: Date.now(),
        },
      });
      const buf = Buffer.from(JSON.stringify(rejectEnv), "utf8");
      if (controlSocket) sendPacketOnControl(rejectEnv, targetPort, targetHost);
      else await sendTransientUdpPacket(buf, targetPort, targetHost);
      return {
        approved: false,
        requestId: id,
        deviceId: pending.fromHubId,
      };
    }

    const grantedPermission =
      permission === "full" || permission === "readonly"
        ? permission
        : pending.requestedPermission === "full"
          ? "full"
          : "readonly";

    const peerTokenForRequester = `lmcp_pt_${randomBytes(24).toString("base64url")}`;
    const savedPeer = peerStore.upsertPeer({
      deviceId: pending.fromHubId,
      alias: pending.displayName,
      hostname: pending.hostname,
      platform: pending.platform,
      role: "peer",
      permission: grantedPermission,
      peerToken: peerTokenForRequester,
      outboundToken: pending.outboundTokenForPeer,
      endpoints: pending.endpoints,
    });

    const nearby = nearbyPeers.get(pending.fromHubId);
    if (nearby) {
      nearby.paired = true;
    }

    const approveEnv = encryptPairEnvelope({
      type: "PAIR_APPROVE",
      requestId: id,
      fromHubId: self.hubId,
      toHubId: pending.fromHubId,
      myPrivateKey: pending.receiverPrivateKey,
      myPubB64: pending.receiverPublicKeyB64,
      peerPubB64: pending.senderEcdhPubKey,
      payload: {
        requestId: id,
        fromHubId: self.hubId,
        hubId: self.hubId,
        displayName: self.displayName,
        hostname: self.hostname,
        platform: self.platform,
        endpoints: self.endpoints,
        peerToken: peerTokenForRequester,
        grantedPermission,
        ts: Date.now(),
      },
    });
    const buf = Buffer.from(JSON.stringify(approveEnv), "utf8");
    if (controlSocket) {
      sendPacketOnControl(approveEnv, targetPort, targetHost);
    } else {
      await sendTransientUdpPacket(buf, targetPort, targetHost);
    }

    return {
      approved: true,
      requestId: id,
      peer: savedPeer,
    };
  }

  function close() {
    disposed = true;
    stop({ sendBye: true, clearNearby: true });
    pendingIncoming.clear();
    outboundRequests.clear();
    sourceCooldownUntil.clear();
  }

  return {
    events,
    lease,
    stop,
    close,
    sendProbe,
    getStatus,
    getNearbyPeers,
    getPendingRequests,
    requestPairing,
    approvePairing,
  };
}
