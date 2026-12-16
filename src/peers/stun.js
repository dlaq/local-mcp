import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { promises as dnsPromises } from "node:dns";
import net from "node:net";

export const STUN_MAGIC_COOKIE = 0x2112a442;
export const STUN_HEADER_BYTES = 20;
export const STUN_BINDING_REQUEST = 0x0001;
export const STUN_BINDING_RESPONSE = 0x0101;
export const STUN_BINDING_ERROR = 0x0111;

export const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
export const STUN_ATTR_ERROR_CODE = 0x0009;
export const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;

export const DEFAULT_STUN_SERVERS = Object.freeze([
  "stun.l.google.com:19302",
  "stun1.l.google.com:19302",
  "stun.cloudflare.com:3478",
  "stun.miwifi.com:3478",
]);

function ipv4ToBuffer(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4) return null;
  const buf = Buffer.allocUnsafe(4);
  for (let i = 0; i < 4; i += 1) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    buf[i] = n;
  }
  return buf;
}

function bufferToIpv4(buf) {
  if (!buf || buf.length < 4) return "";
  return `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`;
}

function ipv6ToBuffer(ip) {
  const clean = String(ip || "").split("%")[0].trim();
  if (!net.isIPv6(clean)) return null;
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const expandedRight = [];
  for (const part of right) {
    if (part.includes(".")) {
      const v4 = ipv4ToBuffer(part);
      if (!v4) return null;
      expandedRight.push(v4.readUInt16BE(0).toString(16), v4.readUInt16BE(2).toString(16));
    } else {
      expandedRight.push(part);
    }
  }
  const missing = 8 - (left.length + expandedRight.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...expandedRight];
  if (groups.length !== 8) return null;
  const out = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(groups[i], 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

function bufferToIpv6(buf) {
  if (!buf || buf.length < 16) return "";
  const groups = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(buf.readUInt16BE(i).toString(16));
  }
  return groups.join(":");
}

/**
 * Fast discriminator separating RFC 5389 STUN packets from peer application datagrams.
 */
export function isStunPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < STUN_HEADER_BYTES) return false;
  if ((buf[0] & 0xc0) !== 0) return false;
  return buf.readUInt32BE(4) === STUN_MAGIC_COOKIE;
}

/**
 * Encode an RFC 5389 STUN Binding Request packet.
 */
export function encodeStunBindingRequest(transactionId = randomBytes(12)) {
  const txId = Buffer.isBuffer(transactionId) && transactionId.length === 12
    ? Buffer.from(transactionId)
    : randomBytes(12);
  const packet = Buffer.alloc(STUN_HEADER_BYTES);
  packet.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  packet.writeUInt16BE(0, 2);
  packet.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(packet, 8);
  return { packet, transactionId: txId };
}

function buildStunAddressAttr(attrType, { address, port, transactionId, xor }) {
  const cleanAddr = String(address || "").replace(/^::ffff:/i, "");
  const isV4 = net.isIPv4(cleanAddr);
  const family = isV4 ? 0x01 : 0x02;
  const addrBuf = isV4 ? ipv4ToBuffer(cleanAddr) : ipv6ToBuffer(cleanAddr);
  if (!addrBuf) {
    throw new Error(`Invalid STUN address: ${address}`);
  }
  const valueLen = 4 + addrBuf.length;
  const value = Buffer.allocUnsafe(valueLen);
  value[0] = 0x00;
  value[1] = family;
  if (xor) {
    value.writeUInt16BE((port ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff, 2);
    const mask = Buffer.allocUnsafe(16);
    mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
    if (transactionId && transactionId.length === 12) {
      transactionId.copy(mask, 4);
    }
    for (let i = 0; i < addrBuf.length; i += 1) {
      value[4 + i] = addrBuf[i] ^ mask[i];
    }
  } else {
    value.writeUInt16BE(port & 0xffff, 2);
    addrBuf.copy(value, 4);
  }
  const paddedLen = Math.ceil(valueLen / 4) * 4;
  const attr = Buffer.alloc(4 + paddedLen);
  attr.writeUInt16BE(attrType, 0);
  attr.writeUInt16BE(valueLen, 2);
  value.copy(attr, 4);
  return attr;
}

/**
 * Encode an RFC 5389 STUN Binding Success Response packet with XOR-MAPPED-ADDRESS.
 */
export function encodeStunBindingResponse({
  transactionId,
  address,
  port,
  includeMappedAddress = true,
} = {}) {
  const txId = Buffer.isBuffer(transactionId) && transactionId.length === 12
    ? transactionId
    : randomBytes(12);
  const attrs = [
    buildStunAddressAttr(STUN_ATTR_XOR_MAPPED_ADDRESS, {
      address,
      port,
      transactionId: txId,
      xor: true,
    }),
  ];
  if (includeMappedAddress) {
    attrs.push(
      buildStunAddressAttr(STUN_ATTR_MAPPED_ADDRESS, {
        address,
        port,
        transactionId: txId,
        xor: false,
      })
    );
  }
  const body = Buffer.concat(attrs);
  const header = Buffer.alloc(STUN_HEADER_BYTES);
  header.writeUInt16BE(STUN_BINDING_RESPONSE, 0);
  header.writeUInt16BE(body.length, 2);
  header.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(header, 8);
  return Buffer.concat([header, body]);
}

function decodeStunAddressValue(value, transactionId, xor) {
  if (!value || value.length < 8) return null;
  const family = value[1];
  const rawPort = value.readUInt16BE(2);
  const port = xor ? (rawPort ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff : rawPort;
  if (family === 0x01 && value.length >= 8) {
    const rawIp = Buffer.from(value.subarray(4, 8));
    if (xor) {
      const cookie = Buffer.allocUnsafe(4);
      cookie.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
      for (let i = 0; i < 4; i += 1) rawIp[i] ^= cookie[i];
    }
    return { family: "IPv4", ip: bufferToIpv4(rawIp), port };
  }
  if (family === 0x02 && value.length >= 20) {
    const rawIp = Buffer.from(value.subarray(4, 20));
    if (xor) {
      const mask = Buffer.allocUnsafe(16);
      mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
      transactionId.copy(mask, 4);
      for (let i = 0; i < 16; i += 1) rawIp[i] ^= mask[i];
    }
    return { family: "IPv6", ip: bufferToIpv6(rawIp), port };
  }
  return null;
}

/**
 * Decode an RFC 5389 STUN packet and extract mapped endpoint attributes.
 */
export function parseStunMessage(buf) {
  if (!isStunPacket(buf)) return null;
  const type = buf.readUInt16BE(0);
  const length = buf.readUInt16BE(2);
  if (STUN_HEADER_BYTES + length > buf.length) return null;

  const transactionId = Buffer.from(buf.subarray(8, 20));
  const attributes = [];
  let mappedAddress = null;
  let xorMappedAddress = null;
  let errorCode = null;

  let offset = STUN_HEADER_BYTES;
  const limit = STUN_HEADER_BYTES + length;
  while (offset + 4 <= limit) {
    const attrType = buf.readUInt16BE(offset);
    const attrLen = buf.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + attrLen > limit) break;
    const value = buf.subarray(offset, offset + attrLen);
    attributes.push({ type: attrType, length: attrLen, value });

    if (attrType === STUN_ATTR_MAPPED_ADDRESS) {
      mappedAddress = decodeStunAddressValue(value, transactionId, false);
    } else if (attrType === STUN_ATTR_XOR_MAPPED_ADDRESS) {
      xorMappedAddress = decodeStunAddressValue(value, transactionId, true);
    } else if (attrType === STUN_ATTR_ERROR_CODE && value.length >= 4) {
      const cls = value[2] & 0x07;
      const num = value[3] % 100;
      errorCode = {
        code: cls * 100 + num,
        reason: value.subarray(4).toString("utf8"),
      };
    }

    const pad = (4 - (attrLen % 4)) % 4;
    offset += attrLen + pad;
  }

  return {
    type,
    length,
    transactionId,
    attributes,
    mappedAddress,
    xorMappedAddress,
    endpoint: xorMappedAddress || mappedAddress,
    errorCode,
  };
}

/**
 * Normalize a STUN server descriptor string or object into { host, port, label }.
 */
export function parseStunServerSpec(entry) {
  if (entry && typeof entry === "object") {
    const host = String(entry.host || "").trim();
    const port = Number(entry.port) || 3478;
    return { host, port, label: entry.label || `${host}:${port}` };
  }
  const raw = String(entry || "").trim().replace(/^stun:/i, "");
  if (!raw) return { host: "", port: 3478, label: "" };
  const bracketed = raw.match(/^\[([^\]]+)\]:(\d+)$/);
  if (bracketed) {
    return { host: bracketed[1], port: Number(bracketed[2]), label: raw };
  }
  const lastColon = raw.lastIndexOf(":");
  if (lastColon > 0 && !raw.slice(0, lastColon).includes(":")) {
    const host = raw.slice(0, lastColon).trim();
    const port = Number(raw.slice(lastColon + 1).trim()) || 3478;
    return { host, port, label: `${host}:${port}` };
  }
  return { host: raw, port: 3478, label: `${raw}:3478` };
}

async function defaultDnsLookup(host, timeoutMs = 1500) {
  if (net.isIP(host)) return { address: host, family: net.isIP(host) };
  let timer = null;
  try {
    return await Promise.race([
      dnsPromises.lookup(host, { family: 4 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DNS lookup timeout for ${host}`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Send STUN Binding Requests to a single server over an existing or ephemeral UDP socket.
 */
export async function probeStunServer({
  socket = null,
  server,
  timeoutMs = 1800,
  retryIntervalMs = 450,
  dnsLookup = defaultDnsLookup,
} = {}) {
  const spec = parseStunServerSpec(server);
  if (!spec.host) {
    return { ok: false, server: spec.label, error: "Invalid STUN server host" };
  }

  let resolved;
  try {
    resolved = await dnsLookup(spec.host, Math.min(timeoutMs, 1200));
  } catch (err) {
    return { ok: false, server: spec.label, error: err?.message || "DNS lookup failed" };
  }
  const targetIp = resolved?.address || spec.host;
  const ownSocket = !socket;
  const sock = socket || dgram.createSocket("udp4");

  if (ownSocket) {
    await new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      sock.once("error", onErr);
      sock.bind(0, "0.0.0.0", () => {
        sock.removeListener("error", onErr);
        resolve();
      });
    }).catch(() => {});
  }

  const { packet, transactionId } = encodeStunBindingRequest();
  const startedAt = Date.now();

  return await new Promise((resolve) => {
    let settled = false;
    let retryTimer = null;
    let timeoutTimer = null;

    const cleanup = () => {
      if (retryTimer) clearInterval(retryTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      sock.removeListener("message", onMessage);
      sock.removeListener("error", onSocketError);
      if (ownSocket) {
        try { sock.close(); } catch {}
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onSocketError = (err) => {
      if (ownSocket) {
        finish({ ok: false, server: spec.label, error: err?.message || "UDP socket error" });
      }
    };

    const onMessage = (msg) => {
      if (!isStunPacket(msg)) return;
      const parsed = parseStunMessage(msg);
      if (!parsed || !parsed.transactionId.equals(transactionId)) return;
      if (parsed.type === STUN_BINDING_ERROR) {
        finish({
          ok: false,
          server: spec.label,
          error: parsed.errorCode ? `STUN error ${parsed.errorCode.code}` : "STUN binding error",
        });
        return;
      }
      if (parsed.type === STUN_BINDING_RESPONSE && parsed.endpoint?.ip && parsed.endpoint?.port) {
        finish({
          ok: true,
          server: spec.label,
          serverIp: targetIp,
          serverPort: spec.port,
          ip: parsed.endpoint.ip,
          port: parsed.endpoint.port,
          family: parsed.endpoint.family,
          rttMs: Math.max(1, Date.now() - startedAt),
        });
      }
    };

    const sendOnce = () => {
      if (settled) return;
      try {
        sock.send(packet, spec.port, targetIp, (err) => {
          if (err && ownSocket) {
            finish({ ok: false, server: spec.label, error: err.message });
          }
        });
      } catch (err) {
        if (ownSocket) {
          finish({ ok: false, server: spec.label, error: err?.message || "STUN send failed" });
        }
      }
    };

    sock.on("message", onMessage);
    sock.on("error", onSocketError);

    timeoutTimer = setTimeout(() => {
      finish({ ok: false, server: spec.label, error: `STUN probe timeout after ${timeoutMs}ms` });
    }, Math.max(150, timeoutMs));
    timeoutTimer.unref?.();

    sendOnce();
    if (retryIntervalMs > 0 && timeoutMs > retryIntervalMs) {
      retryTimer = setInterval(sendOnce, retryIntervalMs);
      retryTimer.unref?.();
    }
  });
}

/**
 * Concurrently probe multiple STUN servers and summarize mapped public IPv4 endpoints and NAT consistency.
 */
export async function discoverPublicEndpoints({
  socket = null,
  stunServers = DEFAULT_STUN_SERVERS,
  timeoutMs = 2200,
  retryIntervalMs = 450,
  concurrency = 4,
  dnsLookup = defaultDnsLookup,
} = {}) {
  const servers = Array.isArray(stunServers) && stunServers.length > 0 ? stunServers : [];
  if (servers.length === 0) {
    return {
      ok: false,
      primary: null,
      mappedEndpoints: [],
      natMappingConsistent: false,
      symmetricSuspected: false,
      errors: ["No STUN servers configured"],
    };
  }

  let ownSocket = false;
  let activeSock = socket;
  if (!activeSock) {
    ownSocket = true;
    activeSock = dgram.createSocket("udp4");
    activeSock.on("error", () => {});
    await new Promise((resolve, reject) => {
      activeSock.once("error", reject);
      activeSock.bind(0, "0.0.0.0", () => resolve());
    }).catch(() => {});
  }

  try {
    const queue = servers.slice();
    const results = [];
    const workerCount = Math.max(1, Math.min(concurrency, queue.length));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (queue.length > 0) {
          const next = queue.shift();
          if (!next) break;
          const res = await probeStunServer({
            socket: activeSock,
            server: next,
            timeoutMs,
            retryIntervalMs,
            dnsLookup,
          });
          results.push(res);
        }
      })
    );

    const successes = results.filter((r) => r.ok);
    const errors = results.filter((r) => !r.ok).map((r) => `${r.server}: ${r.error}`);

    const dedup = new Map();
    for (const item of successes) {
      const key = `${item.ip}:${item.port}`;
      const existing = dedup.get(key);
      if (!existing || item.rttMs < existing.rttMs) {
        dedup.set(key, {
          ip: item.ip,
          port: item.port,
          family: item.family,
          server: item.server,
          rttMs: item.rttMs,
        });
      }
    }

    const mappedEndpoints = Array.from(dedup.values()).sort((a, b) => a.rttMs - b.rttMs);
    const distinctPortsForSameIp = new Set(mappedEndpoints.map((e) => `${e.ip}:${e.port}`)).size;
    const distinctIps = new Set(mappedEndpoints.map((e) => e.ip)).size;
    const symmetricSuspected = successes.length >= 2 && distinctIps === 1 && distinctPortsForSameIp > 1;
    const natMappingConsistent = successes.length > 0 && !symmetricSuspected;

    return {
      ok: mappedEndpoints.length > 0,
      primary: mappedEndpoints[0] ? { ip: mappedEndpoints[0].ip, port: mappedEndpoints[0].port } : null,
      mappedEndpoints,
      natMappingConsistent,
      symmetricSuspected,
      errors,
    };
  } finally {
    if (ownSocket && activeSock) {
      try { activeSock.close(); } catch {}
    }
  }
}
