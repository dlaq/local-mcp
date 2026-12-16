import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  getCiphers,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { isStunPacket } from "./stun.js";

export const UDP_PACKET_MAGIC = Buffer.from([0x4c, 0x50]); // "LP"
export const UDP_PACKET_VERSION = 0x01;
export const UDP_HEADER_BYTES = 24;
export const UDP_AUTH_TAG_BYTES = 16;
export const MAX_UDP_CHUNK_BYTES = 1000;
export const MAX_UDP_MESSAGE_BYTES = 16 * 1024 * 1024;

export const UdpPacketType = Object.freeze({
  PUNCH_SYN: 0x01,
  PUNCH_ACK: 0x02,
  KEEPALIVE_PING: 0x03,
  KEEPALIVE_PONG: 0x04,
  DATA_FRAME: 0x10,
  DATA_ACK: 0x11,
  CLOSE: 0x12,
});

export const DISCOVERY_MAGIC = Buffer.from("LPD1", "ascii");
export const DISCOVERY_TYPE_REQ = 0x01;
export const DISCOVERY_TYPE_RES = 0x02;

const DISCOVERY_REQ_BYTES = 55;
const DISCOVERY_RES_HEADER_BYTES = 17;

const cipherSupportCache = new Map();

function canUseAeadCipher(name) {
  const key = String(name || "").toLowerCase();
  if (!key) return false;
  if (cipherSupportCache.has(key)) return cipherSupportCache.get(key);
  let ok = false;
  try {
    const testCipher = createCipheriv(key, Buffer.alloc(32), Buffer.alloc(12), { authTagLength: UDP_AUTH_TAG_BYTES });
    testCipher.final();
    ok = true;
  } catch {
    ok = false;
  }
  cipherSupportCache.set(key, ok);
  return ok;
}

/**
 * Select a universally supported AEAD cipher (preferring AES-256-GCM for Electron BoringSSL + Node OpenSSL interop).
 */
export function selectAeadCipher(preferred = "aes-256-gcm") {
  const supported = new Set(getCiphers().map((c) => c.toLowerCase()));
  const pref = String(preferred || "").toLowerCase();
  for (const cand of [pref, "aes-256-gcm", "chacha20-poly1305"]) {
    if (cand && supported.has(cand) && canUseAeadCipher(cand)) return cand;
  }
  throw new Error("No supported AEAD cipher available in Node crypto");
}

/**
 * Derive a 256-bit AEAD key from the shared peerToken using HKDF-SHA256.
 */
export function derivePeerAeadKey(peerToken, info = "localmcp-udp-aead-v1") {
  const secret = Buffer.from(String(peerToken || ""), "utf8");
  if (secret.length === 0) {
    throw new Error("peerToken is required for AEAD key derivation");
  }
  const derived = hkdfSync(
    "sha256",
    secret,
    Buffer.from("localmcp-peer-salt-v1", "utf8"),
    Buffer.from(String(info), "utf8"),
    32
  );
  return Buffer.from(derived);
}

/**
 * Compute an 8-byte opaque sender routing tag bound to the derived peer key and deviceId.
 */
export function computeSenderTag(key, deviceId) {
  return createHmac("sha256", key)
    .update(`sender:${String(deviceId || "")}`)
    .digest()
    .subarray(0, 8);
}

/**
 * Encrypt and authenticate a UDP peer packet using AEAD with header bytes as AAD.
 */
export function sealUdpPacket({
  key,
  cipher = selectAeadCipher(),
  type,
  senderTag,
  sessionSalt,
  counter,
  payload = Buffer.alloc(0),
}) {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "");
  const header = Buffer.allocUnsafe(UDP_HEADER_BYTES);
  UDP_PACKET_MAGIC.copy(header, 0);
  header[2] = UDP_PACKET_VERSION;
  header[3] = type & 0xff;
  senderTag.copy(header, 4, 0, 8);
  header.writeUInt32BE(sessionSalt >>> 0, 12);
  header.writeBigUInt64BE(BigInt(counter), 16);

  const nonce = header.subarray(12, 24);
  const enc = createCipheriv(cipher, key, nonce, { authTagLength: UDP_AUTH_TAG_BYTES });
  enc.setAAD(header);
  const ciphertext = Buffer.concat([enc.update(payloadBuf), enc.final()]);
  const tag = enc.getAuthTag();
  return Buffer.concat([header, ciphertext, tag]);
}

/**
 * Verify AEAD tag and decrypt an incoming UDP peer packet.
 */
export function openUdpPacket({ key, cipher = selectAeadCipher(), packet }) {
  if (!Buffer.isBuffer(packet) || packet.length < UDP_HEADER_BYTES + UDP_AUTH_TAG_BYTES) {
    return null;
  }
  if (packet[0] !== UDP_PACKET_MAGIC[0] || packet[1] !== UDP_PACKET_MAGIC[1]) {
    return null;
  }
  if (packet[2] !== UDP_PACKET_VERSION) {
    return null;
  }

  const header = packet.subarray(0, UDP_HEADER_BYTES);
  const nonce = header.subarray(12, 24);
  const tag = packet.subarray(packet.length - UDP_AUTH_TAG_BYTES);
  const ciphertext = packet.subarray(UDP_HEADER_BYTES, packet.length - UDP_AUTH_TAG_BYTES);

  try {
    const dec = createDecipheriv(cipher, key, nonce, { authTagLength: UDP_AUTH_TAG_BYTES });
    dec.setAAD(header);
    dec.setAuthTag(tag);
    const payload = Buffer.concat([dec.update(ciphertext), dec.final()]);
    return {
      type: header[3],
      senderTag: Buffer.from(header.subarray(4, 12)),
      sessionSalt: header.readUInt32BE(12),
      counter: header.readBigUInt64BE(16),
      payload,
    };
  } catch {
    return null;
  }
}

/**
 * Sliding-window anti-replay filter indexed by sessionSalt and monotonic 64-bit counter.
 */
export function createAntiReplayTracker(maxSessions = 8, windowSize = 64n) {
  const sessions = new Map();

  return {
    accept(sessionSalt, rawCounter) {
      const counter = BigInt(rawCounter);
      if (counter <= 0n) return false;
      let state = sessions.get(sessionSalt);
      if (!state) {
        if (sessions.size >= maxSessions) {
          const oldest = sessions.keys().next().value;
          sessions.delete(oldest);
        }
        sessions.set(sessionSalt, { max: counter, bitmap: 1n });
        return true;
      }
      if (counter > state.max) {
        const shift = counter - state.max;
        if (shift >= windowSize) {
          state.bitmap = 1n;
        } else {
          const mask = (1n << windowSize) - 1n;
          state.bitmap = ((state.bitmap << shift) | 1n) & mask;
        }
        state.max = counter;
        return true;
      }
      const delta = state.max - counter;
      if (delta >= windowSize) return false;
      const bit = 1n << delta;
      if ((state.bitmap & bit) !== 0n) return false;
      state.bitmap |= bit;
      return true;
    },
    reset() {
      sessions.clear();
    },
  };
}

function computeLanDiscoveryDigest(peerToken, hubId, nonce) {
  const nonceHex = Buffer.isBuffer(nonce) ? nonce.toString("hex") : String(nonce || "");
  return createHmac("sha256", Buffer.from(String(peerToken || ""), "utf8"))
    .update(`localmcp-lan-discover-v1:${String(hubId || "")}:${nonceHex}`)
    .digest();
}

/**
 * Encode a single-shot encrypted LAN discovery query carrying only a random nonce and HMAC digest of hubId.
 */
export function encodeLanDiscoveryQuery({ hubId, peerToken, nonce = randomBytes(16), replyPort = 0 }) {
  const nonceBuf = Buffer.isBuffer(nonce) && nonce.length === 16 ? nonce : randomBytes(16);
  const digest = computeLanDiscoveryDigest(peerToken, hubId, nonceBuf);
  const out = Buffer.allocUnsafe(DISCOVERY_REQ_BYTES);
  DISCOVERY_MAGIC.copy(out, 0);
  out[4] = DISCOVERY_TYPE_REQ;
  out.writeUInt16BE(Number(replyPort) & 0xffff, 5);
  nonceBuf.copy(out, 7);
  digest.copy(out, 23, 0, 32);
  return { packet: out, nonce: nonceBuf };
}

/**
 * Verify an incoming LAN discovery query against local hubId and peerToken.
 */
export function verifyLanDiscoveryQuery({ packet, hubId, peerToken }) {
  if (!Buffer.isBuffer(packet) || packet.length !== DISCOVERY_REQ_BYTES) return null;
  if (!packet.subarray(0, 4).equals(DISCOVERY_MAGIC) || packet[4] !== DISCOVERY_TYPE_REQ) {
    return null;
  }
  const replyPort = packet.readUInt16BE(5);
  const nonce = packet.subarray(7, 23);
  const providedDigest = packet.subarray(23, 55);
  const expectedDigest = computeLanDiscoveryDigest(peerToken, hubId, nonce);
  if (!timingSafeEqual(providedDigest, expectedDigest)) {
    return null;
  }
  return { ok: true, nonce: Buffer.from(nonce), replyPort };
}

/**
 * Encode an AEAD-encrypted LAN discovery response carrying updated LAN IP addresses and ports.
 */
export function encodeLanDiscoveryResponse({
  peerToken,
  reqNonce,
  deviceId,
  hubId,
  directPort = 0,
  directIpv6Port = 0,
  lanIps = [],
  ts = Date.now(),
  cipher = selectAeadCipher(),
}) {
  const key = derivePeerAeadKey(peerToken, "localmcp-lan-discover-res-v1");
  const nonce = randomBytes(12);
  const header = Buffer.allocUnsafe(DISCOVERY_RES_HEADER_BYTES);
  DISCOVERY_MAGIC.copy(header, 0);
  header[4] = DISCOVERY_TYPE_RES;
  nonce.copy(header, 5);

  const payload = Buffer.from(
    JSON.stringify({
      reqNonce: Buffer.isBuffer(reqNonce) ? reqNonce.toString("hex") : String(reqNonce || ""),
      deviceId: String(deviceId || ""),
      hubId: String(hubId || ""),
      directPort: Number(directPort) || 0,
      directIpv6Port: Number(directIpv6Port) || 0,
      lanIps: Array.isArray(lanIps) ? lanIps.map((x) => String(x || "")).filter(Boolean) : [],
      ts: Number(ts) || Date.now(),
    }),
    "utf8"
  );

  const enc = createCipheriv(cipher, key, nonce, { authTagLength: UDP_AUTH_TAG_BYTES });
  enc.setAAD(header);
  const ct = Buffer.concat([enc.update(payload), enc.final()]);
  const tag = enc.getAuthTag();
  return Buffer.concat([header, ct, tag]);
}

/**
 * Decrypt and verify a LAN discovery response packet.
 */
export function decodeLanDiscoveryResponse({
  packet,
  peerToken,
  expectedReqNonce = null,
  expectedDeviceId = "",
  cipher = selectAeadCipher(),
}) {
  if (!Buffer.isBuffer(packet) || packet.length < DISCOVERY_RES_HEADER_BYTES + UDP_AUTH_TAG_BYTES) {
    return null;
  }
  if (!packet.subarray(0, 4).equals(DISCOVERY_MAGIC) || packet[4] !== DISCOVERY_TYPE_RES) {
    return null;
  }
  const header = packet.subarray(0, DISCOVERY_RES_HEADER_BYTES);
  const nonce = header.subarray(5, 17);
  const tag = packet.subarray(packet.length - UDP_AUTH_TAG_BYTES);
  const ct = packet.subarray(DISCOVERY_RES_HEADER_BYTES, packet.length - UDP_AUTH_TAG_BYTES);

  try {
    const key = derivePeerAeadKey(peerToken, "localmcp-lan-discover-res-v1");
    const dec = createDecipheriv(cipher, key, nonce, { authTagLength: UDP_AUTH_TAG_BYTES });
    dec.setAAD(header);
    dec.setAuthTag(tag);
    const plain = Buffer.concat([dec.update(ct), dec.final()]).toString("utf8");
    const data = JSON.parse(plain);
    if (!data || typeof data !== "object") return null;
    if (expectedReqNonce) {
      const expHex = Buffer.isBuffer(expectedReqNonce)
        ? expectedReqNonce.toString("hex")
        : String(expectedReqNonce);
      if (data.reqNonce !== expHex) return null;
    }
    if (expectedDeviceId && data.deviceId !== expectedDeviceId) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * Demultiplex incoming UDP datagrams on a shared dgram socket by STUN, LAN discovery, or peer senderTag.
 */
export function createUdpSocketRouter(socket, { onDiscovery } = {}) {
  const peerHandlers = new Map();

  const onMessage = (msg, rinfo) => {
    if (!Buffer.isBuffer(msg) || msg.length < 4) return;
    if (isStunPacket(msg)) return;
    if (msg.subarray(0, 4).equals(DISCOVERY_MAGIC)) {
      onDiscovery?.(msg, rinfo);
      return;
    }
    if (msg.length >= UDP_HEADER_BYTES + UDP_AUTH_TAG_BYTES && msg[0] === UDP_PACKET_MAGIC[0] && msg[1] === UDP_PACKET_MAGIC[1]) {
      const tagHex = msg.subarray(4, 12).toString("hex");
      const handler = peerHandlers.get(tagHex);
      if (handler) {
        handler(msg, rinfo);
      }
    }
  };

  socket.on("message", onMessage);

  return {
    registerPeerTag(senderTag, handler) {
      const key = Buffer.isBuffer(senderTag) ? senderTag.toString("hex") : String(senderTag || "");
      if (!key) return () => {};
      peerHandlers.set(key, handler);
      return () => {
        if (peerHandlers.get(key) === handler) {
          peerHandlers.delete(key);
        }
      };
    },
    dispose() {
      socket.removeListener("message", onMessage);
      peerHandlers.clear();
    },
  };
}

function clamp(min, max, val) {
  return Math.max(min, Math.min(max, val));
}

function encodeDataFramePayload({ seq, msgId, chunkIndex, totalChunks, flags, chunk, ts32 }) {
  const out = Buffer.allocUnsafe(17 + chunk.length);
  out.writeUInt32BE(seq >>> 0, 0);
  out.writeUInt32BE(msgId >>> 0, 4);
  out.writeUInt16BE(chunkIndex & 0xffff, 8);
  out.writeUInt16BE(totalChunks & 0xffff, 10);
  out[12] = flags & 0xff;
  out.writeUInt32BE(ts32 >>> 0, 13);
  chunk.copy(out, 17);
  return out;
}

function decodeDataFramePayload(buf) {
  if (!buf || buf.length < 17) return null;
  return {
    seq: buf.readUInt32BE(0),
    msgId: buf.readUInt32BE(4),
    chunkIndex: buf.readUInt16BE(8),
    totalChunks: buf.readUInt16BE(10),
    flags: buf[12],
    ts32: buf.readUInt32BE(13),
    chunk: buf.subarray(17),
  };
}

function encodeDataAckPayload({ ackUpToSeq, sackMask, echoTs }) {
  const out = Buffer.allocUnsafe(12);
  out.writeUInt32BE(ackUpToSeq >>> 0, 0);
  out.writeUInt32BE(sackMask >>> 0, 4);
  out.writeUInt32BE(echoTs >>> 0, 8);
  return out;
}

function decodeDataAckPayload(buf) {
  if (!buf || buf.length < 12) return null;
  return {
    ackUpToSeq: buf.readUInt32BE(0),
    sackMask: buf.readUInt32BE(4),
    echoTs: buf.readUInt32BE(8),
  };
}

/**
 * Bidirectional AEAD-encrypted UDP hole-punching and reliable chunked/SACK message channel.
 */
export class UdpPeerChannel {
  constructor({
    socket,
    router = null,
    localDeviceId,
    remoteDeviceId,
    peerToken,
    cipher = "chacha20-poly1305",
    maxChunkBytes = MAX_UDP_CHUNK_BYTES,
    maxInflight = 32,
    keepaliveMs = 15_000,
    deadTimeoutMs = 45_000,
    retransmitIntervalMs = 40,
    onJson,
    onBinary,
    onPong,
    onClose,
  }) {
    this.socket = socket;
    this.router = router;
    this.localDeviceId = String(localDeviceId || "");
    this.remoteDeviceId = String(remoteDeviceId || "");
    this.cipher = selectAeadCipher(cipher);
    this.key = derivePeerAeadKey(peerToken, "localmcp-udp-aead-v1");
    this.localSenderTag = computeSenderTag(this.key, this.localDeviceId);
    this.remoteSenderTag = computeSenderTag(this.key, this.remoteDeviceId);
    this.sessionSalt = randomBytes(4).readUInt32BE(0);
    this.txCounter = 0n;
    this.antiReplay = createAntiReplayTracker(8, 256n);

    this.maxChunkBytes = clamp(256, 1200, Number(maxChunkBytes) || MAX_UDP_CHUNK_BYTES);
    this.maxInflight = clamp(4, 256, Number(maxInflight) || 32);
    this.keepaliveMs = Math.max(0, Number(keepaliveMs) ?? 15_000);
    this.deadTimeoutMs = Math.max(3_000, Number(deadTimeoutMs) || 45_000);
    this.retransmitIntervalMs = Math.max(15, Number(retransmitIntervalMs) || 40);

    this.onJson = onJson;
    this.onBinary = onBinary;
    this.onPong = onPong;
    this.onClose = onClose;

    this.closed = false;
    this.connected = false;
    this.remoteAddress = "";
    this.remotePort = 0;
    this.rttMs = null;
    this.lastInboundAt = 0;

    this.nextMsgId = 1;
    this.nextSendSeq = 1;
    this.sendQueue = [];
    this.inflight = new Map();

    this.recvNextSeq = 1;
    this.recvOutOfOrder = new Set();
    this.reassembly = new Map();
    this.completedMsgIds = [];
    this.completedMsgSet = new Set();
    this.pendingAckTimer = null;
    this.pendingEchoTs = 0;

    this.punchState = null;
    this.keepaliveTimer = null;
    this.retransmitTimer = null;

    this._unregisterRoute = this.router
      ? this.router.registerPeerTag(this.remoteSenderTag, (pkt, rinfo) => this.handleIncomingPacket(pkt, rinfo))
      : null;

    if (!this.router && this.socket) {
      this._rawListener = (pkt, rinfo) => this.handleIncomingPacket(pkt, rinfo);
      this.socket.on("message", this._rawListener);
    }
  }

  _sendPacket(type, payload, targetAddress = this.remoteAddress, targetPort = this.remotePort) {
    if (this.closed || !this.socket || !targetAddress || !targetPort) return false;
    this.txCounter += 1n;
    const datagram = sealUdpPacket({
      key: this.key,
      cipher: this.cipher,
      type,
      senderTag: this.localSenderTag,
      sessionSalt: this.sessionSalt,
      counter: this.txCounter,
      payload,
    });
    try {
      this.socket.send(datagram, targetPort, targetAddress, () => {});
      return true;
    } catch {
      return false;
    }
  }

  _startMaintenanceTimers() {
    if (!this.retransmitTimer) {
      this.retransmitTimer = setInterval(() => this._tickRetransmit(), this.retransmitIntervalMs);
      this.retransmitTimer.unref?.();
    }
    if (this.keepaliveMs > 0 && !this.keepaliveTimer) {
      this.keepaliveTimer = setInterval(() => this._tickKeepalive(), Math.min(this.keepaliveMs, 5000));
      this.keepaliveTimer.unref?.();
    }
  }

  _tickKeepalive() {
    if (this.closed || !this.connected) return;
    const now = Date.now();
    if (this.lastInboundAt > 0 && now - this.lastInboundAt > this.deadTimeoutMs) {
      this.close("udp_keepalive_timeout");
      return;
    }
    const idleMs = now - this.lastInboundAt;
    if (idleMs >= this.keepaliveMs) {
      const payload = Buffer.allocUnsafe(8);
      payload.writeDoubleBE(now, 0);
      this._sendPacket(UdpPacketType.KEEPALIVE_PING, payload);
    }
  }

  _tickRetransmit() {
    if (this.closed || !this.connected) return;
    const now = Date.now();
    const baseRto = clamp(80, 1200, Math.round((this.rttMs || 60) * 2.5));
    for (const entry of this.inflight.values()) {
      const rto = clamp(80, 1500, baseRto * (1 << Math.min(entry.retries, 3)));
      if (now - entry.lastSentAt >= rto) {
        if (entry.retries >= 12 && now - entry.firstSentAt > this.deadTimeoutMs) {
          this.close("udp_retransmit_exhausted");
          return;
        }
        entry.retries += 1;
        entry.lastSentAt = now;
        entry.sackMisses = 0;
        // Karn's algorithm: clear ts32 on retransmitted segments so echoed ACK never inflates RTT/RTO.
        if (entry.framePayload.length >= 17) {
          entry.framePayload.writeUInt32BE(0, 13);
        }
        this._sendPacket(UdpPacketType.DATA_FRAME, entry.framePayload);
      }
    }
  }

  _scheduleAck(echoTs = 0) {
    if (echoTs) this.pendingEchoTs = echoTs;
    if (this.pendingAckTimer) return;
    this.pendingAckTimer = setTimeout(() => {
      this.pendingAckTimer = null;
      this._flushAck();
    }, 6);
    this.pendingAckTimer.unref?.();
  }

  _flushAck() {
    if (this.closed || !this.remoteAddress || !this.remotePort) return;
    const ackUpToSeq = Math.max(0, this.recvNextSeq - 1);
    let sackMask = 0;
    for (let i = 0; i < 32; i += 1) {
      if (this.recvOutOfOrder.has(this.recvNextSeq + 1 + i)) {
        sackMask = (sackMask | (1 << i)) >>> 0;
      }
    }
    const ackPayload = encodeDataAckPayload({
      ackUpToSeq,
      sackMask,
      echoTs: this.pendingEchoTs,
    });
    this.pendingEchoTs = 0;
    this._sendPacket(UdpPacketType.DATA_ACK, ackPayload);
  }

  _drainSendQueue() {
    if (this.closed || !this.connected) return;
    while (this.sendQueue.length > 0 && this.inflight.size < this.maxInflight) {
      const item = this.sendQueue.shift();
      const seq = this.nextSendSeq++;
      const ts32 = Date.now() & 0xffffffff;
      const framePayload = encodeDataFramePayload({
        seq,
        msgId: item.msgId,
        chunkIndex: item.chunkIndex,
        totalChunks: item.totalChunks,
        flags: item.flags,
        chunk: item.chunk,
        ts32,
      });
      const now = Date.now();
      this.inflight.set(seq, {
        seq,
        framePayload,
        firstSentAt: now,
        lastSentAt: now,
        retries: 0,
      });
      this._sendPacket(UdpPacketType.DATA_FRAME, framePayload);
    }
  }

  _enqueueMessage(flags, rawBuf) {
    if (this.closed) return false;
    const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || "");
    if (buf.length > MAX_UDP_MESSAGE_BYTES) return false;
    const msgId = this.nextMsgId++;
    const totalChunks = Math.max(1, Math.ceil(buf.length / this.maxChunkBytes));
    for (let idx = 0; idx < totalChunks; idx += 1) {
      const start = idx * this.maxChunkBytes;
      const chunk = buf.subarray(start, Math.min(buf.length, start + this.maxChunkBytes));
      this.sendQueue.push({
        msgId,
        chunkIndex: idx,
        totalChunks,
        flags,
        chunk,
      });
    }
    this._drainSendQueue();
    return true;
  }

  sendJson(obj) {
    return this._enqueueMessage(0x01, Buffer.from(JSON.stringify(obj), "utf8"));
  }

  sendText(text) {
    return this._enqueueMessage(0x01, Buffer.from(String(text ?? ""), "utf8"));
  }

  sendBinary(buf) {
    return this._enqueueMessage(0x02, Buffer.isBuffer(buf) ? buf : Buffer.from(buf || ""));
  }

  ping() {
    if (this.closed || !this.connected) return false;
    const payload = Buffer.allocUnsafe(8);
    payload.writeDoubleBE(Date.now(), 0);
    return this._sendPacket(UdpPacketType.KEEPALIVE_PING, payload);
  }

  /**
   * Perform coordinated bidirectional UDP hole punching toward peer candidate endpoints.
   */
  async punch({
    endpoints = [],
    startDelayMs = 0,
    timeoutMs = 3000,
    burstIntervalMs = 120,
    symmetricSuspected = false,
  } = {}) {
    if (this.closed) return { ok: false, reason: "closed" };
    if (this.connected) {
      return {
        ok: true,
        remoteAddress: this.remoteAddress,
        remotePort: this.remotePort,
        rttMs: this.rttMs ?? 1,
      };
    }

    const targets = [];
    const seen = new Set();
    for (const ep of Array.isArray(endpoints) ? endpoints : []) {
      const ip = String(ep?.ip || ep?.address || "").trim();
      const port = Number(ep?.port);
      if (!ip || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
      const key = `${ip}:${port}`;
      if (!seen.has(key)) {
        seen.add(key);
        targets.push({ ip, port });
      }
      if (symmetricSuspected) {
        for (const offset of [1, -1, 2]) {
          const p2 = port + offset;
          if (p2 > 0 && p2 <= 65535) {
            const k2 = `${ip}:${p2}`;
            if (!seen.has(k2)) {
              seen.add(k2);
              targets.push({ ip, port: p2 });
            }
          }
        }
      }
    }
    if (targets.length === 0) {
      return { ok: false, reason: "no_candidates" };
    }

    if (startDelayMs > 0) {
      await new Promise((r) => {
        const t = setTimeout(r, Math.min(startDelayMs, 2000));
        t.unref?.();
      });
      if (this.closed) return { ok: false, reason: "closed" };
      if (this.connected) {
        return {
          ok: true,
          remoteAddress: this.remoteAddress,
          remotePort: this.remotePort,
          rttMs: this.rttMs ?? 1,
        };
      }
    }

    return await new Promise((resolve) => {
      let settled = false;
      let startTimer = null;
      let burstTimer = null;
      let timeoutTimer = null;
      const sessionNonce = randomBytes(8).toString("hex");
      const punchState = {
        inboundSeen: false,
        ackSeen: false,
        sessionNonce,
        onProgress: null,
      };
      this.punchState = punchState;

      const cleanup = () => {
        if (startTimer) clearTimeout(startTimer);
        if (burstTimer) clearInterval(burstTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (this.punchState === punchState) {
          this.punchState = null;
        }
      };

      const finish = (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      punchState.onProgress = (rinfo, rtt) => {
        if (this.closed) {
          finish({ ok: false, reason: "closed" });
          return;
        }
        if (punchState.inboundSeen && punchState.ackSeen) {
          this.connected = true;
          this.remoteAddress = rinfo.address;
          this.remotePort = rinfo.port;
          if (rtt !== null) this.rttMs = rtt;
          this._startMaintenanceTimers();
          this.ping();
          this._drainSendQueue();
          finish({
            ok: true,
            remoteAddress: this.remoteAddress,
            remotePort: this.remotePort,
            rttMs: this.rttMs ?? 1,
          });
        }
      };

      const sendSynBurst = () => {
        if (settled || this.closed) return;
        const payload = Buffer.from(
          JSON.stringify({
            kind: "punch_syn",
            from: this.localDeviceId,
            to: this.remoteDeviceId,
            nonce: sessionNonce,
            ts: Date.now(),
          }),
          "utf8"
        );
        for (const t of targets) {
          this._sendPacket(UdpPacketType.PUNCH_SYN, payload, t.ip, t.port);
        }
      };

      timeoutTimer = setTimeout(() => {
        finish({ ok: false, reason: "timeout" });
      }, Math.max(200, timeoutMs));
      timeoutTimer.unref?.();

      sendSynBurst();
      burstTimer = setInterval(sendSynBurst, Math.max(40, burstIntervalMs));
      burstTimer.unref?.();
    });
  }

  _markCompletedMsg(msgId) {
    this.completedMsgSet.add(msgId);
    this.completedMsgIds.push(msgId);
    if (this.completedMsgIds.length > 512) {
      const oldest = this.completedMsgIds.shift();
      this.completedMsgSet.delete(oldest);
    }
  }

  _handleDataFrame(buf) {
    const frame = decodeDataFramePayload(buf);
    if (!frame || frame.totalChunks < 1 || frame.chunkIndex >= frame.totalChunks) return;

    const prevRecvNextSeq = this.recvNextSeq;
    const isDuplicate = frame.seq < this.recvNextSeq || this.recvOutOfOrder.has(frame.seq);
    if (frame.seq >= this.recvNextSeq) {
      this.recvOutOfOrder.add(frame.seq);
      while (this.recvOutOfOrder.has(this.recvNextSeq)) {
        this.recvOutOfOrder.delete(this.recvNextSeq);
        this.recvNextSeq += 1;
      }
    }

    const filledGap = this.recvNextSeq > prevRecvNextSeq + 1;
    const immediateAck =
      frame.seq > this.recvNextSeq ||
      isDuplicate ||
      filledGap ||
      frame.chunkIndex === frame.totalChunks - 1;
    if (immediateAck) {
      this.pendingEchoTs = frame.ts32;
      if (this.pendingAckTimer) {
        clearTimeout(this.pendingAckTimer);
        this.pendingAckTimer = null;
      }
      this._flushAck();
    } else {
      this._scheduleAck(frame.ts32);
    }

    if (this.completedMsgSet.has(frame.msgId)) return;

    if (frame.totalChunks === 1) {
      this._markCompletedMsg(frame.msgId);
      this._deliverCompleteMessage(frame.flags, Buffer.from(frame.chunk));
      return;
    }

    let entry = this.reassembly.get(frame.msgId);
    if (!entry) {
      if (this.reassembly.size >= 128) {
        const oldest = this.reassembly.keys().next().value;
        this.reassembly.delete(oldest);
      }
      entry = {
        totalChunks: frame.totalChunks,
        flags: frame.flags,
        chunks: new Array(frame.totalChunks),
        receivedCount: 0,
        totalBytes: 0,
      };
      this.reassembly.set(frame.msgId, entry);
    }
    if (entry.totalChunks !== frame.totalChunks) return;
    if (!entry.chunks[frame.chunkIndex]) {
      entry.totalBytes += frame.chunk.length;
      if (entry.totalBytes > MAX_UDP_MESSAGE_BYTES) {
        this.reassembly.delete(frame.msgId);
        return;
      }
      entry.chunks[frame.chunkIndex] = Buffer.from(frame.chunk);
      entry.receivedCount += 1;
    }
    if (entry.receivedCount === entry.totalChunks) {
      this.reassembly.delete(frame.msgId);
      this._markCompletedMsg(frame.msgId);
      this._deliverCompleteMessage(entry.flags, Buffer.concat(entry.chunks));
    }
  }

  _deliverCompleteMessage(flags, fullBuf) {
    if (this.closed) return;
    if ((flags & 0x02) !== 0) {
      this.onBinary?.(fullBuf);
      return;
    }
    try {
      const parsed = JSON.parse(fullBuf.toString("utf8"));
      this.onJson?.(parsed);
    } catch {}
  }

  _handleDataAck(buf) {
    const ack = decodeDataAckPayload(buf);
    if (!ack) return;
    if (ack.echoTs) {
      const sample = ((Date.now() >>> 0) - ack.echoTs) >>> 0;
      if (sample >= 0 && sample < 60_000) {
        this.rttMs = this.rttMs === null ? Math.max(1, sample) : Math.round(this.rttMs * 0.7 + Math.max(1, sample) * 0.3);
      }
    }
    for (const seq of Array.from(this.inflight.keys())) {
      if (seq <= ack.ackUpToSeq) {
        this.inflight.delete(seq);
      } else if (seq >= ack.ackUpToSeq + 2 && seq <= ack.ackUpToSeq + 33) {
        const bit = seq - (ack.ackUpToSeq + 2);
        if (((ack.sackMask >>> bit) & 1) !== 0) {
          this.inflight.delete(seq);
        }
      }
    }
    if (ack.sackMask !== 0) {
      const gapSeq = ack.ackUpToSeq + 1;
      const gapEntry = this.inflight.get(gapSeq);
      if (gapEntry) {
        gapEntry.sackMisses = (gapEntry.sackMisses || 0) + 1;
        const now = Date.now();
        const fastRetxMinGap = Math.max(20, this.retransmitIntervalMs);
        if (gapEntry.sackMisses >= 2 && now - gapEntry.lastSentAt >= fastRetxMinGap) {
          gapEntry.retries += 1;
          gapEntry.lastSentAt = now;
          gapEntry.sackMisses = 0;
          if (gapEntry.framePayload.length >= 17) {
            gapEntry.framePayload.writeUInt32BE(0, 13);
          }
          this._sendPacket(UdpPacketType.DATA_FRAME, gapEntry.framePayload);
        }
      }
    }
    this._drainSendQueue();
  }

  handleIncomingPacket(packet, rinfo) {
    if (this.closed || !rinfo?.address || !rinfo?.port) return false;
    const opened = openUdpPacket({ key: this.key, cipher: this.cipher, packet });
    if (!opened) return false;
    if (!opened.senderTag.equals(this.remoteSenderTag)) return false;
    if (!this.antiReplay.accept(opened.sessionSalt, opened.counter)) return false;

    this.lastInboundAt = Date.now();
    this.remoteAddress = rinfo.address;
    this.remotePort = rinfo.port;

    if (opened.type === UdpPacketType.PUNCH_SYN) {
      let msg;
      try {
        msg = JSON.parse(opened.payload.toString("utf8"));
      } catch {
        return false;
      }
      if (msg?.from !== this.remoteDeviceId || msg?.to !== this.localDeviceId) return false;
      const ackPayload = Buffer.from(
        JSON.stringify({
          kind: "punch_ack",
          from: this.localDeviceId,
          to: this.remoteDeviceId,
          echoTs: Number(msg.ts) || Date.now(),
          ts: Date.now(),
        }),
        "utf8"
      );
      this._sendPacket(UdpPacketType.PUNCH_ACK, ackPayload, rinfo.address, rinfo.port);
      if (this.punchState) {
        this.punchState.inboundSeen = true;
        this.punchState.onProgress?.(rinfo, null);
      }
      return true;
    }

    if (opened.type === UdpPacketType.PUNCH_ACK) {
      let msg;
      try {
        msg = JSON.parse(opened.payload.toString("utf8"));
      } catch {
        return false;
      }
      if (msg?.from !== this.remoteDeviceId || msg?.to !== this.localDeviceId) return false;
      const sample = msg.echoTs ? Math.max(1, Date.now() - Number(msg.echoTs)) : null;
      const rtt = sample !== null && sample < 60_000 ? sample : null;
      if (rtt !== null) this.rttMs = rtt;
      if (this.punchState) {
        this.punchState.inboundSeen = true;
        this.punchState.ackSeen = true;
        this.punchState.onProgress?.(rinfo, rtt);
      } else if (!this.connected) {
        this.connected = true;
        this._startMaintenanceTimers();
        this._drainSendQueue();
      }
      return true;
    }

    if (opened.type === UdpPacketType.KEEPALIVE_PING) {
      if (this.punchState && !this.punchState.ackSeen) {
        this.punchState.inboundSeen = true;
        this.punchState.ackSeen = true;
        this.punchState.onProgress?.(rinfo, this.rttMs);
      }
      this._sendPacket(UdpPacketType.KEEPALIVE_PONG, opened.payload, rinfo.address, rinfo.port);
      return true;
    }

    if (opened.type === UdpPacketType.KEEPALIVE_PONG) {
      if (this.punchState && !this.punchState.ackSeen) {
        this.punchState.inboundSeen = true;
        this.punchState.ackSeen = true;
        this.punchState.onProgress?.(rinfo, this.rttMs);
      }
      if (opened.payload.length >= 8) {
        const sentAt = opened.payload.readDoubleBE(0);
        const rtt = Math.max(1, Math.round(Date.now() - sentAt));
        if (rtt >= 1 && rtt < 60_000) {
          this.rttMs = this.rttMs === null ? rtt : Math.round(this.rttMs * 0.7 + rtt * 0.3);
        }
        this.onPong?.(this.rttMs);
      }
      return true;
    }

    if (opened.type === UdpPacketType.DATA_FRAME) {
      if (!this.connected) {
        this.connected = true;
        this._startMaintenanceTimers();
        this._drainSendQueue();
      }
      if (this.punchState && !this.punchState.ackSeen) {
        this.punchState.inboundSeen = true;
        this.punchState.ackSeen = true;
        this.punchState.onProgress?.(rinfo, this.rttMs);
      }
      this._handleDataFrame(opened.payload);
      return true;
    }

    if (opened.type === UdpPacketType.DATA_ACK) {
      this._handleDataAck(opened.payload);
      return true;
    }

    if (opened.type === UdpPacketType.CLOSE) {
      this.close("remote_closed");
      return true;
    }

    return false;
  }

  close(reason = "closed") {
    if (this.closed) return;
    if (this.connected && reason !== "remote_closed") {
      try {
        this._sendPacket(UdpPacketType.CLOSE, Buffer.from(String(reason).slice(0, 64), "utf8"));
      } catch {}
    }
    this.closed = true;
    this.connected = false;
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.retransmitTimer) {
      clearInterval(this.retransmitTimer);
      this.retransmitTimer = null;
    }
    if (this.pendingAckTimer) {
      clearTimeout(this.pendingAckTimer);
      this.pendingAckTimer = null;
    }
    this.sendQueue.length = 0;
    this.inflight.clear();
    this.reassembly.clear();
    this._unregisterRoute?.();
    this._unregisterRoute = null;
    if (this._rawListener && this.socket) {
      this.socket.removeListener("message", this._rawListener);
      this._rawListener = null;
    }
    this.onClose?.(reason);
  }
}
