import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import os from "node:os";
import {
  acceptRawSocketUpgrade,
  acceptWebSocketUpgrade,
  connectWebSocket,
  upgradeRawSocketAsWsClient,
} from "../core/ws-server.js";
import {
  DISCOVERY_TYPE_REQ,
  DISCOVERY_TYPE_RES,
  UdpPeerChannel,
  createUdpSocketRouter,
  decodeLanDiscoveryResponse,
  encodeLanDiscoveryQuery,
  encodeLanDiscoveryResponse,
  selectAeadCipher,
  verifyLanDiscoveryQuery,
} from "./hole-punch.js";
import { DEFAULT_STUN_SERVERS, discoverPublicEndpoints } from "./stun.js";

export const PEER_TIERS = Object.freeze(["lan", "ipv6", "p2p_udp", "relay"]);
export const TIER_PRIORITY = Object.freeze({
  lan: 1,
  ipv6: 2,
  p2p_udp: 3,
  relay: 4,
});

export const DEFAULT_BACKOFF_SCHEDULE_MS = Object.freeze([1000, 2000, 4000, 8000, 15000]);
export const DEFAULT_BACKOFF_CAP_MIN_MS = 15_000;
export const DEFAULT_BACKOFF_CAP_MAX_MS = 20_000;
export const DEFAULT_LAN_DISCOVERY_PORT = 41827;

const WS_CLOSE_TIEBREAK = 4001;
const WS_CLOSE_STANDBY_ONDEMAND = 4002;
const WS_CLOSE_UNPAIRED = 4003;
const WS_CLOSE_HEARTBEAT_TIMEOUT = 4008;

const IDEMPOTENT_READ_TOOLS = new Set([
  "ping",
  "computer_status",
  "localmcp_info",
  "search_files",
  "read_file",
  "code_diagnostics",
  "take_screenshot",
  "desktop_inspect",
  "agent_list",
  "agent_result",
  "calendar_list",
]);

export function isIdempotentPeerRpc(rpcPayload) {
  if (!rpcPayload || typeof rpcPayload !== "object") return false;
  const method = String(rpcPayload.method || "").trim();
  if (method === "ping" || method === "tools/list") return true;
  if (method === "ui/http") {
    const httpMethod = String(rpcPayload.params?.method || "GET").trim().toUpperCase();
    return httpMethod === "GET" || httpMethod === "HEAD";
  }
  if (method === "tools/call") {
    const toolName = String(rpcPayload.params?.name || "").trim();
    return IDEMPOTENT_READ_TOOLS.has(toolName);
  }
  return false;
}

const STREAM_FRAME_DATA = 0x01;
const STREAM_FRAME_END = 0x02;
const STREAM_FRAME_ERR = 0x03;

function safeStrEqual(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function cleanIpAddr(raw) {
  return String(raw || "").trim().replace(/^::ffff:/i, "");
}

function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const nums = values.filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  return nums[Math.floor((nums.length - 1) / 2)];
}

/**
 * Compute reconnect backoff delay: 1s -> 2s -> 4s -> 8s -> 15s, then strictly capped in [15s, 20s].
 */
export function computeReconnectDelayMs(
  attempt,
  {
    scheduleMs = DEFAULT_BACKOFF_SCHEDULE_MS,
    capMinMs = DEFAULT_BACKOFF_CAP_MIN_MS,
    capMaxMs = DEFAULT_BACKOFF_CAP_MAX_MS,
    randomFn = Math.random,
  } = {}
) {
  const idx = Math.max(0, Math.floor(Number(attempt) || 0));
  if (Array.isArray(scheduleMs) && idx < scheduleMs.length) {
    return Math.max(10, Number(scheduleMs[idx]) || 1000);
  }
  const minVal = Math.max(10, Number(capMinMs) || DEFAULT_BACKOFF_CAP_MIN_MS);
  const maxVal = Math.max(minVal, Number(capMaxMs) || DEFAULT_BACKOFF_CAP_MAX_MS);
  const r = Math.min(0.999999, Math.max(0, Number(randomFn()) || 0));
  return minVal + Math.floor(r * (maxVal - minVal + 1));
}

/**
 * Return true if an IPv6 string represents a Global Unicast address (2000::/3).
 */
export function isGlobalUnicastIpv6(rawAddress) {
  const addr = String(rawAddress || "").split("%")[0].trim().toLowerCase();
  if (!addr || !net.isIPv6(addr)) return false;
  if (addr === "::" || addr === "::1" || addr.startsWith("::ffff:")) return false;
  if (addr.startsWith("fe80:") || addr.startsWith("fc") || addr.startsWith("fd") || addr.startsWith("ff")) {
    return false;
  }
  const firstColon = addr.indexOf(":");
  const firstGroup = firstColon > 0 ? addr.slice(0, firstColon) : addr;
  if (!firstGroup) return false;
  const word = Number.parseInt(firstGroup, 16);
  if (!Number.isInteger(word)) return false;
  return (word & 0xe000) === 0x2000;
}

function ipv4ToInt(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (let i = 0; i < 4; i += 1) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}

function intToIpv4(num) {
  return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff].join(".");
}

function computeIpv4Broadcast(ip, netmask) {
  const ipInt = ipv4ToInt(ip);
  const maskInt = ipv4ToInt(netmask);
  if (ipInt === null || maskInt === null) return "";
  return intToIpv4((ipInt | (~maskInt >>> 0)) >>> 0);
}

function isExcludedTunnelOrReservedIpv4(ip) {
  const parts = String(ip || "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (parts[0] === 0 || parts[0] >= 224) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true;
  return false;
}

function isVirtualBridgeInterfaceName(name) {
  return /(?:vethernet|wsl|hyper-v|default switch|docker|br-|virbr|vmnet|vboxnet|clash|mihomo|sing-box|nekobox|flclash|meta\b|tun\d*|utun)/i.test(
    String(name || "")
  );
}

function deriveDirectionalSessionSecret(tokenA, tokenB) {
  const a = String(tokenA || "").trim();
  const b = String(tokenB || "").trim();
  if (!a || !b) return a || b || "";
  const pair = a <= b ? `${a}|${b}` : `${b}|${a}`;
  return createHash("sha256").update(`localmcp-peer-session-v1:${pair}`).digest("hex");
}

/**
 * Enumerate active non-internal LAN IPv4 and Global Unicast IPv6 interface candidates.
 */
export function collectLocalNetworkCandidates({
  networkInterfacesFn = os.networkInterfaces,
  directPort = 0,
  directIpv6Port = 0,
} = {}) {
  let ifaces = {};
  try {
    ifaces = networkInterfacesFn() || {};
  } catch {
    ifaces = {};
  }
  const primaryLanIps = [];
  const virtualLanIps = [];
  const ipv6Addrs = [];
  const broadcasts = new Set();
  const fpParts = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!Array.isArray(entries)) continue;
    const virtualIface = isVirtualBridgeInterfaceName(name);
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const family = String(entry.family || "");
      const addr = String(entry.address || "").split("%")[0].trim();
      if (!addr) continue;
      if (family === "IPv4" || family === "4") {
        if (isExcludedTunnelOrReservedIpv4(addr)) continue;
        const targetList = virtualIface ? virtualLanIps : primaryLanIps;
        if (!primaryLanIps.includes(addr) && !virtualLanIps.includes(addr)) {
          targetList.push(addr);
        }
        fpParts.push(`${name}:4:${addr}`);
        if (!virtualIface) {
          const bcast = computeIpv4Broadcast(addr, entry.netmask);
          if (bcast) broadcasts.add(bcast);
        }
      } else if ((family === "IPv6" || family === "6") && isGlobalUnicastIpv6(addr)) {
        if (!ipv6Addrs.includes(addr)) ipv6Addrs.push(addr);
        fpParts.push(`${name}:6:${addr}`);
      }
    }
  }
  const lanIps = [...primaryLanIps, ...virtualLanIps];
  if (lanIps.length > 0) {
    broadcasts.add("255.255.255.255");
  }
  fpParts.sort();
  return {
    lanIps,
    ipv6Addrs,
    lanCandidates: directPort > 0 ? lanIps.map((ip) => ({ ip, port: directPort })) : [],
    ipv6Candidates: directIpv6Port > 0 ? ipv6Addrs.map((ip) => ({ ip, port: directIpv6Port })) : [],
    broadcastAddrs: Array.from(broadcasts),
    fingerprint: fpParts.join("|"),
  };
}

/**
 * Derive a peer WebSocket relay URL from a public HTTP/HTTPS origin or MCP URL.
 */
export function deriveRelayWsUrl(publicUrl) {
  const raw = String(publicUrl || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") u.protocol = "wss:";
    else if (u.protocol === "http:") u.protocol = "ws:";
    else if (u.protocol !== "ws:" && u.protocol !== "wss:") return "";
    u.pathname = "/api/peers/ws";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return "";
  }
}

function computePeerAuthMac({
  peerToken,
  direction,
  clientDeviceId,
  serverDeviceId,
  clientNonce,
  serverNonce,
  tier,
}) {
  return createHmac("sha256", Buffer.from(String(peerToken || ""), "utf8"))
    .update(
      `localmcp-peer-auth-v1:${direction}:${clientDeviceId}:${serverDeviceId}:${clientNonce}:${serverNonce}:${tier}`
    )
    .digest("hex");
}

function encodeBinaryStreamFrame(subType, streamId, payload = Buffer.alloc(0)) {
  const idBuf = Buffer.from(String(streamId || ""), "utf8");
  const dataBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "");
  const out = Buffer.allocUnsafe(2 + idBuf.length + dataBuf.length);
  out[0] = subType & 0xff;
  out[1] = idBuf.length & 0xff;
  idBuf.copy(out, 2);
  dataBuf.copy(out, 2 + idBuf.length);
  return out;
}

function decodeBinaryStreamFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null;
  const subType = buf[0];
  const idLen = buf[1];
  if (idLen === 0 || 2 + idLen > buf.length) return null;
  const streamId = buf.subarray(2, 2 + idLen).toString("utf8");
  const payload = buf.subarray(2 + idLen);
  return { subType, streamId, payload };
}

function normalizeCandidateList(items, defaultPort = 0) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    let ip = "";
    let port = Number(defaultPort) || 0;
    if (typeof item === "string") {
      const clean = item.trim();
      const bracketed = clean.match(/^\[([^\]]+)\]:(\d+)$/);
      if (bracketed) {
        ip = bracketed[1];
        port = Number(bracketed[2]);
      } else {
        const lastColon = clean.lastIndexOf(":");
        if (lastColon > 0 && !clean.slice(0, lastColon).includes(":")) {
          ip = clean.slice(0, lastColon);
          port = Number(clean.slice(lastColon + 1));
        } else {
          ip = clean;
        }
      }
    } else if (typeof item === "object") {
      ip = String(item.ip || item.address || item.host || "").trim();
      port = Number(item.port) || port;
    }
    ip = ip.split("%")[0].replace(/^\[|\]$/g, "").trim();
    if (!ip || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const key = `${ip}:${port}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ ip, port });
    }
  }
  return out;
}

function formatWsUrl(ip, port, tier) {
  const host = ip.includes(":") ? `[${ip}]` : ip;
  return `ws://${host}:${port}/api/peers/ws?tier=${encodeURIComponent(tier)}`;
}

/**
 * Bidirectional multiplexed logical stream carried over the active peer link.
 */
export class PeerStream extends EventEmitter {
  constructor({ streamId, deviceId, meta = {}, sendFrame, onDispose }) {
    super();
    this.streamId = streamId;
    this.deviceId = deviceId;
    this.meta = meta;
    this.closed = false;
    this.ended = false;
    this._sendFrame = sendFrame;
    this._onDispose = onDispose;
    this._waiters = [];
    this._buffered = [];
  }

  write(chunk) {
    if (this.closed || this.ended) return false;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ""), "utf8");
    return this._sendFrame(STREAM_FRAME_DATA, this.streamId, buf);
  }

  send(chunk) {
    return this.write(chunk);
  }

  end(chunk = null) {
    if (this.closed || this.ended) return false;
    if (chunk !== null && chunk !== undefined) {
      this.write(chunk);
    }
    this.ended = true;
    const ok = this._sendFrame(STREAM_FRAME_END, this.streamId, Buffer.alloc(0));
    this._finalize("local_end");
    return ok;
  }

  close(reason = "closed") {
    if (this.closed) return;
    if (!this.ended) {
      try {
        this._sendFrame(STREAM_FRAME_ERR, this.streamId, Buffer.from(String(reason || "closed"), "utf8"));
      } catch {}
    }
    this._finalize(reason);
  }

  destroy(err = null) {
    if (err) {
      this.emit("error", err);
    }
    this.close(err?.message || "destroyed");
  }

  onData(cb) {
    this.on("data", cb);
    return () => this.removeListener("data", cb);
  }

  onClose(cb) {
    this.on("close", cb);
    return () => this.removeListener("close", cb);
  }

  onError(cb) {
    this.on("error", cb);
    return () => this.removeListener("error", cb);
  }

  _pushInboundData(buf) {
    if (this.closed) return;
    const data = Buffer.from(buf);
    if (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.resolve({ value: data, done: false });
    } else if (this.listenerCount("data") === 0) {
      this._buffered.push(data);
    }
    this.emit("data", data);
  }

  _pushRemoteEnd() {
    if (this.closed) return;
    this.ended = true;
    this.emit("end");
    this._finalize("remote_end");
  }

  _pushRemoteError(message) {
    if (this.closed) return;
    const err = new Error(message || "Remote stream error");
    if (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.reject(err);
    }
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
    this._finalize(message || "remote_error");
  }

  _finalize(reason) {
    if (this.closed) return;
    this.closed = true;
    while (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.resolve({ value: undefined, done: true });
    }
    if (reason !== "remote_end" && reason !== "local_end") {
      this._buffered.length = 0;
    }
    this._onDispose?.(this.streamId);
    this.emit("close", reason);
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this._buffered.length > 0) {
        yield this._buffered.shift();
        continue;
      }
      if (this.closed) return;
      const next = await new Promise((resolve, reject) => {
        if (this._buffered.length > 0) {
          resolve({ value: this._buffered.shift(), done: false });
          return;
        }
        if (this.closed) {
          resolve({ value: undefined, done: true });
          return;
        }
        this._waiters.push({ resolve, reject });
      });
      if (next.done) return;
      yield next.value;
    }
  }
}

async function bindTcpServer(server, { port = 0, host = "0.0.0.0", ipv6Only = false } = {}) {
  return await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    server.once("error", onErr);
    server.listen({ port, host, ...(host.includes(":") ? { ipv6Only } : {}) }, () => {
      server.removeListener("error", onErr);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    });
  });
}

async function bindUdpSocket(socket, port = 0, host = "0.0.0.0") {
  return await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    socket.once("error", onErr);
    socket.bind(port, host, () => {
      socket.removeListener("error", onErr);
      const addr = socket.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    });
  });
}

async function probeFreeTcpPort(host = "::") {
  const srv = net.createServer();
  srv.on("error", () => {});
  try {
    const port = await bindTcpServer(srv, { port: 0, host, ipv6Only: host.includes(":") });
    await new Promise((r) => srv.close(r));
    return port;
  } catch {
    try { srv.close(); } catch {}
    return 0;
  }
}

/**
 * Attempt TCP Simultaneous Open between local and remote IPv6 endpoints within a punch window.
 */
export async function attemptTcpSimultaneousOpen({
  localIp,
  localPort,
  remoteIp,
  remotePort,
  timeoutMs = 1800,
  retryIntervalMs = 80,
} = {}) {
  const deadline = Date.now() + Math.max(200, timeoutMs);
  while (Date.now() < deadline) {
    const attemptTimeout = Math.min(450, Math.max(100, deadline - Date.now()));
    const sock = await new Promise((resolve) => {
      let settled = false;
      const s = net.connect({
        host: remoteIp,
        port: remotePort,
        ...(localIp ? { localAddress: localIp } : {}),
        ...(localPort ? { localPort } : {}),
        family: 6,
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { s.destroy(); } catch {}
        resolve(null);
      }, attemptTimeout);
      timer.unref?.();

      s.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(s);
      });
      s.once("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { s.destroy(); } catch {}
        resolve(null);
      });
    });
    if (sock) return sock;
    if (Date.now() + retryIntervalMs >= deadline) break;
    await new Promise((r) => {
      const t = setTimeout(r, retryIntervalMs);
      t.unref?.();
    });
  }
  return null;
}

/**
 * 4-tier Happy Eyeballs peer transport engine with mutual HMAC auth, STUN/UDP hole punching,
 * IPv6 simultaneous open, LAN DHCP discovery, and capped-backoff NIC-recovery self-healing.
 */
export class PeerTransportManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.localDeviceId = String(options.localDeviceId || "").trim();
    if (!this.localDeviceId) {
      throw new Error("localDeviceId is required for PeerTransportManager");
    }
    this.hubId = String(options.hubId || this.localDeviceId).trim();
    this.resolvePeerFn = typeof options.resolvePeer === "function" ? options.resolvePeer : null;
    this.listInitialPeersFn = typeof options.listInitialPeers === "function" ? options.listInitialPeers : null;
    this.verifyInboundTokenFn = typeof options.verifyInboundToken === "function" ? options.verifyInboundToken : null;
    this.getLocalMetadataFn = typeof options.getLocalMetadata === "function" ? options.getLocalMetadata : null;

    this.directHost = String(options.directHost || "0.0.0.0");
    this.requestedDirectPort = Number(options.directPort ?? 0) || 0;
    this.directIpv6Host = String(options.directIpv6Host || "::");
    this.requestedDirectIpv6Port = Number(options.directIpv6Port ?? 0) || 0;
    this.requestedUdpPort = Number(options.udpPort ?? 0) || 0;
    this.requestedLanDiscoveryPort =
      options.lanDiscoveryPort === undefined ? DEFAULT_LAN_DISCOVERY_PORT : Number(options.lanDiscoveryPort) || 0;
    this.discoveryTargets = Array.isArray(options.discoveryTargets) ? options.discoveryTargets : null;

    this.enableDirectListener = options.enableDirectListener !== false;
    this.enableLanDiscovery = options.enableLanDiscovery !== false;
    this.enableIpv6 = options.enableIpv6 !== false;
    this.enableUdpPunch = options.enableUdpPunch !== false;

    this.stunServers = options.stunServers ?? DEFAULT_STUN_SERVERS;
    this.dnsLookup = options.dnsLookup;
    this.networkInterfacesFn =
      typeof options.networkInterfacesFn === "function" ? options.networkInterfacesFn : os.networkInterfaces;
    this.nicPollIntervalMs = Math.max(50, Number(options.nicPollIntervalMs ?? 1500) || 1500);
    this.lanHeadStartMs = Math.max(0, Number(options.lanHeadStartMs ?? 120));
    this.wsConnectTimeoutMs = Math.max(200, Number(options.wsConnectTimeoutMs ?? 4500));
    this.lanProbeTimeoutMs = Math.max(150, Number(options.lanProbeTimeoutMs ?? 1500));
    this.ipv6ProbeTimeoutMs = Math.max(200, Number(options.ipv6ProbeTimeoutMs ?? 2200));
    this.udpPunchTimeoutMs = Math.max(200, Number(options.udpPunchTimeoutMs ?? 3000));
    this.authTimeoutMs = Math.max(200, Number(options.authTimeoutMs ?? 3000));
    this.wsKeepaliveMs = Math.max(0, Number(options.wsKeepaliveMs ?? 25_000));
    this.heartbeatIntervalMs = Math.max(0, Number(options.heartbeatIntervalMs ?? 0));
    this.heartbeatTimeoutMs = Math.max(200, Number(options.heartbeatTimeoutMs ?? 3000) || 3000);
    this.heartbeatMaxMissed = Math.max(1, Number(options.heartbeatMaxMissed ?? 3) || 3);
    this.livenessTimeoutMs =
      options.livenessTimeoutMs !== undefined ? Math.max(0, Number(options.livenessTimeoutMs) || 0) : 0;
    this.directProbeIntervalMs =
      options.directProbeIntervalMs !== undefined ? Math.max(0, Number(options.directProbeIntervalMs) || 0) : 30_000;
    this.relayStandbyKeepaliveMs = Math.max(5_000, Number(options.relayStandbyKeepaliveMs ?? 60_000));
    this.relayStandbyMode = options.relayStandbyMode === "ondemand" ? "ondemand" : "lowfreq";
    this.udpKeepaliveMs = Math.max(0, Number(options.udpKeepaliveMs ?? 15_000));
    this.udpDeadTimeoutMs = Math.max(1_000, Number(options.udpDeadTimeoutMs ?? 45_000));
    this.backoffScheduleMs = options.backoffScheduleMs || DEFAULT_BACKOFF_SCHEDULE_MS;
    this.backoffCapMinMs = Number(options.backoffCapMinMs ?? DEFAULT_BACKOFF_CAP_MIN_MS);
    this.backoffCapMaxMs = Number(options.backoffCapMaxMs ?? DEFAULT_BACKOFF_CAP_MAX_MS);
    this.randomFn = typeof options.randomFn === "function" ? options.randomFn : Math.random;
    this.rejectUnauthorizedTls = options.rejectUnauthorizedTls !== false;
    this.cipher = selectAeadCipher(options.cipher || "aes-256-gcm");
    this.localIpv6Overrides = Array.isArray(options.localIpv6Overrides) ? options.localIpv6Overrides : null;

    this.directPort = 0;
    this.directIpv6Port = 0;
    this.udpPort = 0;
    this.lanDiscoveryPort = 0;

    this.directServer = null;
    this.directIpv6Server = null;
    this.udpSocket = null;
    this.udpRouter = null;
    this.lanDiscoverySocket = null;
    this.nicTimer = null;
    this.started = false;
    this.closed = false;
    this._startPromise = null;
    this._lastNicFingerprint = null;
    this._cachedLocalNic = { at: 0, snap: null };
    this._cachedStun = { at: 0, result: null };

    this.peers = new Map();
    this.rpcHandlers = [];
    this.streamHandlers = [];
    this.stateListeners = new Set();
    this.activeWsSet = new Set();
    this.drainTimers = new Set();
  }

  _getLocalCandidates({ force = false } = {}) {
    const canCache = this.networkInterfacesFn === os.networkInterfaces;
    const now = Date.now();
    if (
      canCache &&
      !force &&
      this._cachedLocalNic.snap &&
      now - this._cachedLocalNic.at < 2000 &&
      this._cachedLocalNic.directPort === this.directPort &&
      this._cachedLocalNic.directIpv6Port === this.directIpv6Port
    ) {
      return this._cachedLocalNic.snap;
    }
    const snap = collectLocalNetworkCandidates({
      networkInterfacesFn: this.networkInterfacesFn,
      directPort: this.directPort,
      directIpv6Port: this.directIpv6Port,
    });
    if (this.localIpv6Overrides) {
      snap.ipv6Addrs = this.localIpv6Overrides.slice();
      snap.ipv6Candidates = this.directIpv6Port > 0
        ? this.localIpv6Overrides.map((ip) => ({ ip, port: this.directIpv6Port }))
        : [];
    }
    if (canCache) {
      this._cachedLocalNic = {
        at: now,
        snap,
        directPort: this.directPort,
        directIpv6Port: this.directIpv6Port,
      };
    }
    return snap;
  }

  getLocalEndpoints() {
    const snap = this._getLocalCandidates();
    return {
      deviceId: this.localDeviceId,
      hubId: this.hubId,
      directPort: this.directPort,
      directIpv6Port: this.directIpv6Port,
      udpPort: this.udpPort,
      lanDiscoveryPort: this.lanDiscoveryPort,
      lanIps: snap.lanIps,
      ipv6Addrs: snap.ipv6Addrs,
      lanCandidates: snap.lanCandidates,
      ipv6Candidates: snap.ipv6Candidates,
    };
  }

  async start() {
    if (this.closed) return this.getLocalEndpoints();
    if (this.started) return this.getLocalEndpoints();
    if (this._startPromise) return this._startPromise;

    this._startPromise = (async () => {
      if (this.enableDirectListener && !this.directServer) {
        const server = createHttpServer((req, res) => {
          res.writeHead(404).end();
        });
        server.on("error", () => {});
        server.on("upgrade", (req, socket, head) => {
          let url;
          try {
            url = new URL(req.url || "/", "http://localhost");
          } catch {
            try { socket.destroy(); } catch {}
            return;
          }
          if (!this.handleUpgrade(req, socket, head, url, { defaultTier: "lan" })) {
            try {
              socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
              socket.destroy();
            } catch {}
          }
        });
        this.directPort = await bindTcpServer(server, {
          port: this.requestedDirectPort,
          host: this.directHost,
        });
        this.directServer = server;
      }

      if (this.enableDirectListener && this.enableIpv6 && !this.directIpv6Server) {
        try {
          const srv6 = createHttpServer((req, res) => {
            res.writeHead(404).end();
          });
          srv6.on("error", () => {});
          srv6.on("upgrade", (req, socket, head) => {
            let url;
            try {
              url = new URL(req.url || "/", "http://localhost");
            } catch {
              try { socket.destroy(); } catch {}
              return;
            }
            if (!this.handleUpgrade(req, socket, head, url, { defaultTier: "ipv6" })) {
              try {
                socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
                socket.destroy();
              } catch {}
            }
          });
          const targetPort = this.requestedDirectIpv6Port || this.directPort || 0;
          try {
            this.directIpv6Port = await bindTcpServer(srv6, {
              port: targetPort,
              host: this.directIpv6Host,
              ipv6Only: true,
            });
          } catch {
            this.directIpv6Port = await bindTcpServer(srv6, {
              port: 0,
              host: this.directIpv6Host,
              ipv6Only: true,
            });
          }
          this.directIpv6Server = srv6;
        } catch {
          this.directIpv6Port = 0;
        }
      }

      if (!this.udpSocket) {
        const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
        sock.on("error", () => {});
        this.udpPort = await bindUdpSocket(sock, this.requestedUdpPort, "0.0.0.0");
        try { sock.setBroadcast(true); } catch {}
        this.udpSocket = sock;
        this.udpRouter = createUdpSocketRouter(sock, {
          onDiscovery: (msg, rinfo) => this._handleDiscoveryPacket(msg, rinfo),
        });
      }

      if (this.enableLanDiscovery && !this.lanDiscoverySocket) {
        const discSock = dgram.createSocket({ type: "udp4", reuseAddr: true });
        discSock.on("error", () => {});
        try {
          this.lanDiscoveryPort = await bindUdpSocket(discSock, this.requestedLanDiscoveryPort, "0.0.0.0");
        } catch {
          this.lanDiscoveryPort = await bindUdpSocket(discSock, 0, "0.0.0.0");
        }
        try { discSock.setBroadcast(true); } catch {}
        discSock.on("message", (msg, rinfo) => this._handleDiscoveryPacket(msg, rinfo));
        this.lanDiscoverySocket = discSock;
      }

      this._lastNicFingerprint = this._getLocalCandidates().fingerprint;
      if (!this.nicTimer) {
        this.nicTimer = setInterval(() => this.notifyNetworkChange(), this.nicPollIntervalMs);
        this.nicTimer.unref?.();
      }

      if (this.listInitialPeersFn) {
        const initial = this.listInitialPeersFn();
        for (const item of Array.isArray(initial) ? initial : []) {
          if (item?.deviceId) this.upsertPeer(item);
        }
      }

      this.started = true;
      return this.getLocalEndpoints();
    })();

    try {
      return await this._startPromise;
    } finally {
      this._startPromise = null;
    }
  }

  async ensureStarted() {
    if (!this.started && !this.closed) {
      await this.start();
    }
  }

  _resolvePeerConfig(deviceId) {
    const cleanId = String(deviceId || "").trim();
    if (!cleanId) return null;
    const local = this.peers.get(cleanId);
    if (local) return local.config;
    if (this.resolvePeerFn) {
      const ext = this.resolvePeerFn(cleanId);
      if (ext && (ext.peerToken || ext.outboundToken || (this.verifyInboundTokenFn && ext.hasInboundAuth))) {
        return this._ensurePeerEntry({ ...ext, deviceId: cleanId }, { autoConnect: false }).config;
      }
    }
    return null;
  }

  _getPeerSharedSecret(peer) {
    return String(peer?.sessionSecret || peer?.config?.peerToken || peer?.config?.outboundToken || "").trim();
  }

  _normalizePeerConfig(raw) {
    const deviceId = String(raw?.deviceId || "").trim();
    if (!deviceId) throw new Error("Peer deviceId is required");
    const outboundToken = String(raw?.outboundToken || raw?.peerToken || "").trim();
    const peerToken = String(raw?.peerToken || outboundToken || "").trim();
    const hasInboundAuth = Boolean(raw?.hasInboundAuth);
    if (!peerToken && !(this.verifyInboundTokenFn && hasInboundAuth)) {
      throw new Error(`peerToken is required for peer ${deviceId}`);
    }
    const rawRelayUrl = String(raw?.relayUrl || "").trim();
    let relayUrl = "";
    if (rawRelayUrl) {
      try {
        const parsedRelay = new URL(rawRelayUrl);
        relayUrl = !parsedRelay.pathname || parsedRelay.pathname === "/" ? deriveRelayWsUrl(rawRelayUrl) : rawRelayUrl;
      } catch {
        relayUrl = rawRelayUrl;
      }
    } else {
      relayUrl = deriveRelayWsUrl(raw?.publicUrl);
    }
    return {
      deviceId,
      peerToken,
      outboundToken,
      hasInboundAuth,
      hubId: String(raw?.hubId || deviceId).trim(),
      role: String(raw?.role || "peer"),
      relayUrl,
      publicUrl: String(raw?.publicUrl || "").trim(),
      lanCandidates: normalizeCandidateList(raw?.lanCandidates, raw?.directPort || 0),
      ipv6Candidates: normalizeCandidateList(raw?.ipv6Candidates, raw?.directIpv6Port || 0),
      udpEndpoints: normalizeCandidateList(raw?.udpEndpoints, raw?.udpPort || 0),
      directPort: Number(raw?.directPort) || 0,
      directIpv6Port: Number(raw?.directIpv6Port) || 0,
      udpPort: Number(raw?.udpPort) || 0,
    };
  }

  _ensurePeerEntry(rawConfig, { autoConnect = true } = {}) {
    const cfg = this._normalizePeerConfig(rawConfig);
    let peer = this.peers.get(cfg.deviceId);
    if (!peer) {
      peer = {
        deviceId: cfg.deviceId,
        config: cfg,
        unpaired: false,
        sessionSecret: "",
        remoteMeta: {},
        pingSent: 0,
        pingAck: 0,
        hbSeq: 0,
        hbWindow: [],
        rttWindow: [],
        pendingHeartbeats: new Map(),
        heartbeatTimer: null,
        initialProbeTimer: null,
        directProbeTimer: null,
        trafficWindow: [],
        rpcCount: 0,
        links: new Map(),
        activeLink: null,
        lastTier: cfg.relayUrl ? "relay" : "lan",
        lastConnectedAt: null,
        lastError: null,
        reconnectAttempt: 0,
        reconnectTimer: null,
        nextRetryAt: null,
        nextRetryDelayMs: null,
        connecting: false,
        connectPromise: null,
        pendingRpcs: new Map(),
        streams: new Map(),
        connectWaiters: [],
        pendingDiscoveryNonces: new Map(),
        remoteLanCandidates: cfg.lanCandidates.slice(),
        remoteIpv6Candidates: cfg.ipv6Candidates.slice(),
        remoteUdpEndpoints: cfg.udpEndpoints.slice(),
        remoteSymmetricSuspected: false,
        udpChannel: null,
        punchAttemptedForSig: "",
        ipv6AttemptedForSig: "",
        pendingIpv6PunchPort: 0,
        lanProbePromise: null,
        relayProbePromise: null,
        ipv6ProbePromise: null,
        udpPunchPromise: null,
        stateSig: "",
      };
      this.peers.set(cfg.deviceId, peer);
    } else {
      const prevRelay = peer.config.relayUrl || "";
      const prevLanSig = (peer.remoteLanCandidates || []).map((c) => `${c.ip}:${c.port}`).join(",");
      const prevV6Sig = (peer.remoteIpv6Candidates || []).map((c) => `${c.ip}:${c.port}`).join(",");
      const prevUdpSig = (peer.remoteUdpEndpoints || []).map((c) => `${c.ip}:${c.port}`).join(",");
      peer.unpaired = false;
      peer.config = {
        ...peer.config,
        ...cfg,
        peerToken: cfg.peerToken || peer.config.peerToken,
        outboundToken: cfg.outboundToken || peer.config.outboundToken,
        hasInboundAuth: cfg.hasInboundAuth || peer.config.hasInboundAuth,
        relayUrl: cfg.relayUrl || peer.config.relayUrl,
        lanCandidates: cfg.lanCandidates.length > 0 ? cfg.lanCandidates : peer.config.lanCandidates,
        ipv6Candidates: cfg.ipv6Candidates.length > 0 ? cfg.ipv6Candidates : peer.config.ipv6Candidates,
        udpEndpoints: cfg.udpEndpoints.length > 0 ? cfg.udpEndpoints : peer.config.udpEndpoints,
      };
      if (cfg.lanCandidates.length > 0) peer.remoteLanCandidates = cfg.lanCandidates.slice();
      if (cfg.ipv6Candidates.length > 0) peer.remoteIpv6Candidates = cfg.ipv6Candidates.slice();
      if (cfg.udpEndpoints.length > 0) peer.remoteUdpEndpoints = cfg.udpEndpoints.slice();
      const nextLanSig = (peer.remoteLanCandidates || []).map((c) => `${c.ip}:${c.port}`).join(",");
      const nextV6Sig = (peer.remoteIpv6Candidates || []).map((c) => `${c.ip}:${c.port}`).join(",");
      const nextUdpSig = (peer.remoteUdpEndpoints || []).map((c) => `${c.ip}:${c.port}`).join(",");
      const endpointsChanged =
        (peer.config.relayUrl || "") !== prevRelay ||
        nextLanSig !== prevLanSig ||
        nextV6Sig !== prevV6Sig ||
        nextUdpSig !== prevUdpSig;
      if (endpointsChanged && !peer.activeLink && autoConnect && !this.closed) {
        this._resetReconnectBackoff(peer);
      }
    }
    if (autoConnect && !this.closed) {
      void this.ensureStarted().then(() => {
        if (!peer.unpaired && !this.closed) {
          void this.connectPeer(peer.deviceId);
        }
      });
    }
    return peer;
  }

  upsertPeer(peerConfig, { autoConnect = true } = {}) {
    const peer = this._ensurePeerEntry(peerConfig, { autoConnect });
    return this.getPeerLinkState(peer.deviceId);
  }

  addPeer(peerConfig, opts = {}) {
    return this.upsertPeer(peerConfig, opts);
  }

  removePeer(deviceId) {
    const cleanId = String(deviceId || "").trim();
    const peer = this.peers.get(cleanId);
    if (!peer) return false;
    peer.unpaired = true;
    if (peer.reconnectTimer) {
      clearTimeout(peer.reconnectTimer);
      peer.reconnectTimer = null;
    }
    if (peer.heartbeatTimer) {
      clearInterval(peer.heartbeatTimer);
      peer.heartbeatTimer = null;
    }
    if (peer.initialProbeTimer) {
      clearTimeout(peer.initialProbeTimer);
      peer.initialProbeTimer = null;
    }
    if (peer.directProbeTimer) {
      clearInterval(peer.directProbeTimer);
      peer.directProbeTimer = null;
    }
    for (const hb of peer.pendingHeartbeats.values()) {
      clearTimeout(hb.timer);
      hb.reject(new Error(`Peer ${cleanId} unpaired`));
    }
    peer.pendingHeartbeats.clear();
    for (const waiter of peer.connectWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`Peer ${cleanId} unpaired`));
    }
    for (const [, pending] of peer.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Peer ${cleanId} unpaired`));
    }
    peer.pendingRpcs.clear();
    for (const stream of peer.streams.values()) {
      stream._pushRemoteError(`Peer ${cleanId} unpaired`);
    }
    peer.streams.clear();
    for (const link of peer.links.values()) {
      try {
        if (typeof link.destroy === "function") link.destroy(WS_CLOSE_UNPAIRED, "unpaired");
        else link.close(WS_CLOSE_UNPAIRED, "unpaired");
      } catch {}
    }
    peer.links.clear();
    peer.activeLink = null;
    peer.udpChannel?.close("unpaired");
    peer.udpChannel = null;
    this.peers.delete(cleanId);
    return true;
  }

  unpairPeer(deviceId) {
    return this.removePeer(deviceId);
  }

  listPeers() {
    return Array.from(this.peers.keys());
  }

  getPeerLinkState(deviceId) {
    const peer = this.peers.get(String(deviceId || "").trim());
    if (!peer) {
      return {
        connected: false,
        status: "reconnecting",
        routeMode: "relay",
        tier: "relay",
        rttMs: null,
        remoteAddress: "",
        lastConnectedAt: null,
        reconnectAttempt: 0,
        nextRetryAt: null,
        nextRetryDelayMs: null,
      };
    }
    const active = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : null;
    const tier = active ? active.tier : peer.lastTier || "relay";
    const routeMode = tier === "relay" ? "relay" : "direct";
    const now = Date.now();
    let packetLossPct = null;
    const hbWindow = Array.isArray(peer.hbWindow) ? peer.hbWindow : [];
    const settledHb = hbWindow.filter((item) => item.acked || now - item.sentAt > 3500);
    if (settledHb.length > 0) {
      const lost = settledHb.filter((item) => !item.acked).length;
      packetLossPct = Math.max(0, Math.min(100, Number(((lost / settledHb.length) * 100).toFixed(1))));
    } else if (Number(peer.pingSent || 0) > 0) {
      const sent = Number(peer.pingSent || 0);
      const ack = Math.min(Number(peer.pingAck || 0), sent);
      packetLossPct = Math.max(0, Math.min(100, Number((((sent - ack) / sent) * 100).toFixed(1))));
    } else if (active) {
      packetLossPct = 0;
    }
    const rttWindow = Array.isArray(peer.rttWindow) ? peer.rttWindow : [];
    const activeSamples = active && Array.isArray(active.rttSamples) ? active.rttSamples : [];
    const displayedRttMs = active
      ? activeSamples.length > 0
        ? computeMedian(activeSamples)
        : active.rttMs ?? null
      : null;
    let jitterMs = null;
    const jitterSrc = rttWindow.slice(-10);
    if (jitterSrc.length >= 2) {
      const diffs = [];
      for (let i = 1; i < jitterSrc.length; i += 1) {
        diffs.push(Math.abs(jitterSrc[i] - jitterSrc[i - 1]));
      }
      const medDiff = computeMedian(diffs);
      jitterMs = medDiff !== null ? Math.round(medDiff) : 0;
    } else if (active && typeof displayedRttMs === "number") {
      jitterMs = 0;
    }
    const trafficCutoff = now - 5000;
    const trafficWindow = Array.isArray(peer.trafficWindow) ? peer.trafficWindow.filter((e) => e.ts >= trafficCutoff) : [];
    peer.trafficWindow = trafficWindow;
    const recentBytes = trafficWindow.reduce((sum, e) => sum + e.bytes, 0);
    const bandwidthBps = active ? Math.round(recentBytes / 5) : 0;
    return {
      connected: Boolean(active),
      status: active ? "online" : "reconnecting",
      routeMode,
      tier,
      rttMs: displayedRttMs,
      jitterMs: active ? jitterMs : null,
      bandwidthBps,
      rpcCount: Number(peer.rpcCount || 0),
      remoteAddress: active ? cleanIpAddr(active.remoteAddress) : "",
      localAddress: active ? cleanIpAddr(active.localAddress) : "",
      connectedAt: active ? active.connectedAt || peer.lastConnectedAt || null : null,
      lastConnectedAt: peer.lastConnectedAt,
      lastPongAt: active ? active.lastPongAt || null : null,
      lastActivityAt: active ? active.lastActivityAt || null : null,
      missedHeartbeats: active ? Number(active.missedHeartbeats || 0) : 0,
      packetLossPct,
      pingSent: Number(peer.pingSent || 0),
      pingAck: Number(peer.pingAck || 0),
      reconnectAttempt: peer.reconnectAttempt,
      nextRetryAt: active ? null : peer.nextRetryAt,
      nextRetryDelayMs: active ? null : peer.nextRetryDelayMs,
      ...(peer.remoteMeta?.version ? { version: peer.remoteMeta.version } : {}),
      ...(peer.remoteMeta?.hostname ? { hostname: peer.remoteMeta.hostname } : {}),
      ...(peer.remoteMeta?.platform ? { platform: peer.remoteMeta.platform } : {}),
      ...(peer.remoteMeta?.arch ? { arch: peer.remoteMeta.arch } : {}),
      ...(peer.remoteMeta?.osLabel ? { osLabel: peer.remoteMeta.osLabel } : {}),
      ...(peer.remoteMeta?.capabilities ? { capabilities: peer.remoteMeta.capabilities } : {}),
    };
  }

  listPeerLinkStates() {
    const out = {};
    for (const deviceId of this.peers.keys()) {
      out[deviceId] = this.getPeerLinkState(deviceId);
    }
    return out;
  }

  onRpc(handler) {
    if (typeof handler !== "function") return () => {};
    this.rpcHandlers.push(handler);
    return () => {
      const idx = this.rpcHandlers.indexOf(handler);
      if (idx >= 0) this.rpcHandlers.splice(idx, 1);
    };
  }

  onStream(handler) {
    if (typeof handler !== "function") return () => {};
    this.streamHandlers.push(handler);
    return () => {
      const idx = this.streamHandlers.indexOf(handler);
      if (idx >= 0) this.streamHandlers.splice(idx, 1);
    };
  }

  onStateChange(handler) {
    if (typeof handler !== "function") return () => {};
    this.stateListeners.add(handler);
    return () => this.stateListeners.delete(handler);
  }

  _emitPeerState(peer, { force = false } = {}) {
    const state = this.getPeerLinkState(peer.deviceId);
    const sig = `${state.connected}:${state.status}:${state.routeMode}:${state.tier}:${state.reconnectAttempt}`;
    if (!force && peer.stateSig === sig) return;
    peer.stateSig = sig;
    this.emit("state", peer.deviceId, state);
    for (const listener of this.stateListeners) {
      try {
        listener(peer.deviceId, state);
      } catch {}
    }
  }

  _recordTraffic(peer, bytes) {
    const n = Number(bytes || 0);
    if (!peer || !Number.isFinite(n) || n <= 0) return;
    const now = Date.now();
    peer.trafficWindow.push({ ts: now, bytes: n });
    if (peer.trafficWindow.length > 200) {
      const cutoff = now - 5000;
      peer.trafficWindow = peer.trafficWindow.filter((e) => e.ts >= cutoff);
    }
  }

  _recordRttSample(peer, link, rttMs) {
    const clean = Math.max(1, Math.round(Number(rttMs) || 1));
    if (clean >= 60_000) return;
    if (link) {
      if (!Array.isArray(link.rttSamples)) link.rttSamples = [];
      link.rttSamples.push(clean);
      if (link.rttSamples.length > 5) link.rttSamples.shift();
      link.rttMs = computeMedian(link.rttSamples) ?? clean;
    }
    peer.rttWindow.push(clean);
    if (peer.rttWindow.length > 20) peer.rttWindow.shift();
  }

  _resetReconnectBackoff(peer) {
    if (!peer) return;
    if (peer.reconnectTimer) {
      clearTimeout(peer.reconnectTimer);
      peer.reconnectTimer = null;
    }
    peer.reconnectAttempt = 0;
    peer.nextRetryAt = null;
    peer.nextRetryDelayMs = null;
  }

  _clearDirectProbeTimer(peer) {
    if (peer?.directProbeTimer) {
      clearInterval(peer.directProbeTimer);
      peer.directProbeTimer = null;
    }
  }

  _ensureDirectProbeTimer(peer) {
    if (this.directProbeIntervalMs <= 0 || this.closed || peer.unpaired) return;
    if (peer.directProbeTimer) return;
    peer.directProbeTimer = setInterval(() => {
      if (this.closed || peer.unpaired) {
        this._clearDirectProbeTimer(peer);
        return;
      }
      const active = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : null;
      if (!active || active.tier !== "relay") {
        this._clearDirectProbeTimer(peer);
        return;
      }
      if (!peer.links.get("lan")) {
        if (peer.remoteLanCandidates.length > 0) {
          void this._probeLanCandidates(peer);
        }
        if (this.enableLanDiscovery) {
          this._sendLanDiscovery(peer);
        }
      }
    }, this.directProbeIntervalMs);
    peer.directProbeTimer.unref?.();
  }

  _terminateStaleLink(peer, link, reason = "heartbeat_timeout") {
    if (!peer || !link || link.closed) return;
    peer.lastError = reason;
    try {
      if (typeof link.destroy === "function") {
        link.destroy(WS_CLOSE_HEARTBEAT_TIMEOUT, reason);
      } else {
        link.close(WS_CLOSE_HEARTBEAT_TIMEOUT, reason);
      }
    } catch {}
    if (peer.links.get(link.tier) === link || peer.activeLink === link) {
      this._onLinkClosed(peer, link, WS_CLOSE_HEARTBEAT_TIMEOUT, reason);
    }
  }

  async _runHeartbeatCheck(peer, link) {
    if (!peer || !link || link.closed || this.closed || peer.unpaired) return;
    if (link._heartbeatInFlight) {
      if (this.livenessTimeoutMs > 0) {
        const lastSeen = Math.max(link.lastPongAt || 0, link.lastActivityAt || 0, link.connectedAt || 0);
        if (Date.now() - lastSeen >= this.livenessTimeoutMs) {
          this._terminateStaleLink(peer, link, "liveness_timeout");
        }
      }
      return;
    }
    link._heartbeatInFlight = true;
    const timeoutMs = Math.min(this.heartbeatTimeoutMs, Math.max(250, this.heartbeatIntervalMs));
    try {
      await this._measureLinkRtt(peer, link, { timeoutMs });
      if (!link.closed) {
        const now = Date.now();
        link.missedHeartbeats = 0;
        link.lastPongAt = now;
        link.lastActivityAt = now;
      }
    } catch {
      if (link.closed || this.closed || peer.unpaired) return;
      link.missedHeartbeats = Number(link.missedHeartbeats || 0) + 1;
      this._emitPeerState(peer);
      const lastSeen = Math.max(link.lastPongAt || 0, link.lastActivityAt || 0, link.connectedAt || 0);
      const silentMs = Date.now() - lastSeen;
      if (
        link.missedHeartbeats >= this.heartbeatMaxMissed ||
        (this.livenessTimeoutMs > 0 && silentMs >= this.livenessTimeoutMs)
      ) {
        this._terminateStaleLink(peer, link, "heartbeat_timeout");
      }
    } finally {
      link._heartbeatInFlight = false;
    }
  }

  _ensureHeartbeatTimer(peer) {
    if (this.heartbeatIntervalMs <= 0 || this.closed || peer.unpaired) return;
    if (peer.heartbeatTimer) return;
    peer.heartbeatTimer = setInterval(() => {
      if (this.closed || peer.unpaired) {
        clearInterval(peer.heartbeatTimer);
        peer.heartbeatTimer = null;
        return;
      }
      const active = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : null;
      if (!active) return;
      void this._runHeartbeatCheck(peer, active);
    }, this.heartbeatIntervalMs);
    peer.heartbeatTimer.unref?.();
  }

  _sendLinkHeartbeat(peer, link, { timeoutMs = 2500, recordSample = true } = {}) {
    if (!peer || !link || link.closed) return Promise.reject(new Error("Link closed"));
    const seq = ++peer.hbSeq;
    const sentAt = Date.now();
    const hbEntry = { seq, sentAt, acked: false };
    peer.hbWindow.push(hbEntry);
    if (peer.hbWindow.length > 20) peer.hbWindow.shift();
    peer.pingSent = Number(peer.pingSent || 0) + 1;
    const payload = { kind: "link_ping", seq, ts: sentAt };
    const sent = link.sendJson(payload);
    if (!sent) return Promise.reject(new Error("Failed to send link_ping"));
    this._recordTraffic(peer, 48);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        peer.pendingHeartbeats.delete(seq);
        reject(new Error("Heartbeat timeout"));
      }, Math.max(300, timeoutMs));
      timer.unref?.();
      peer.pendingHeartbeats.set(seq, { resolve, reject, timer, sentAt, hbEntry, link, recordSample });
    });
  }

  async _measureLinkRtt(peer, link, { timeoutMs = 2500 } = {}) {
    const firstRtt = await this._sendLinkHeartbeat(peer, link, { timeoutMs, recordSample: false });
    let measured = firstRtt;
    if (
      link.tier === "lan" &&
      firstRtt > 50 &&
      !link.closed &&
      !this.closed &&
      !peer.unpaired &&
      peer.activeLink === link
    ) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 25);
        t.unref?.();
      });
      if (!link.closed && !this.closed && !peer.unpaired && peer.activeLink === link) {
        try {
          const warmRtt = await this._sendLinkHeartbeat(peer, link, {
            timeoutMs: Math.min(1500, timeoutMs),
            recordSample: false,
          });
          measured = Math.min(firstRtt, warmRtt);
        } catch {}
      }
    }
    this._recordRttSample(peer, link, measured);
    this._emitPeerState(peer);
    return measured;
  }

  async pingPeer(deviceId, { timeoutMs = 3000, reconnectIfOffline = true } = {}) {
    const cleanId = String(deviceId || "").trim();
    const peer = this.peers.get(cleanId);
    if (!peer || peer.unpaired) {
      return { ok: false, connected: false, error: `Unknown or unpaired peer: ${cleanId}`, state: this.getPeerLinkState(cleanId) };
    }
    let active = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : null;
    if (!active && reconnectIfOffline) {
      try {
        await Promise.race([
          this.connectPeer(cleanId, { force: true }),
          new Promise((r) => {
            const t = setTimeout(r, Math.max(400, timeoutMs));
            t.unref?.();
          }),
        ]);
      } catch {}
      active = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : null;
    }
    if (!active) {
      return {
        ok: false,
        connected: false,
        error: "Peer is currently reconnecting.",
        state: this.getPeerLinkState(cleanId),
      };
    }
    try {
      const measuredRtt = await this._measureLinkRtt(peer, active, { timeoutMs: Math.max(500, timeoutMs) });
      const state = this.getPeerLinkState(cleanId);
      return { ok: true, connected: true, rttMs: state.rttMs ?? measuredRtt, sampleRttMs: measuredRtt, state };
    } catch {
      const t0 = Date.now();
      try {
        await this.sendRpc(
          cleanId,
          { jsonrpc: "2.0", id: `ping_${randomBytes(4).toString("hex")}`, method: "ping" },
          Math.max(500, timeoutMs)
        );
        const measuredRtt = Math.max(1, Date.now() - t0);
        this._recordRttSample(peer, peer.activeLink || active, measuredRtt);
        peer.pingAck = Math.min(Number(peer.pingSent || 0), Number(peer.pingAck || 0) + 1);
        this._emitPeerState(peer);
        const state = this.getPeerLinkState(cleanId);
        return { ok: true, connected: true, rttMs: state.rttMs ?? measuredRtt, sampleRttMs: measuredRtt, state };
      } catch (err) {
        this._emitPeerState(peer);
        return {
          ok: false,
          connected: Boolean(peer.activeLink && !peer.activeLink.closed),
          error: err?.message || "Ping timed out.",
          state: this.getPeerLinkState(cleanId),
        };
      }
    }
  }

  async _waitForConnected(peer, timeoutMs) {
    if (peer.activeLink && !peer.activeLink.closed) return peer.activeLink;
    return await new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        const idx = peer.connectWaiters.indexOf(waiter);
        if (idx >= 0) peer.connectWaiters.splice(idx, 1);
        reject(new Error(`Peer ${peer.deviceId} is reconnecting (timeout after ${timeoutMs}ms)`));
      }, Math.max(50, timeoutMs));
      waiter.timer.unref?.();
      peer.connectWaiters.push(waiter);
      if (!peer.connecting && !this.closed && !peer.unpaired) {
        void this.connectPeer(peer.deviceId);
      }
    });
  }

  /**
   * Send an RPC payload over the peer's single active link and await its response.
   */
  async sendRpc(deviceId, rpcPayload, timeoutMs = 15_000) {
    const cleanId = String(deviceId || "").trim();
    const peer = this.peers.get(cleanId);
    if (!peer || peer.unpaired) {
      throw new Error(`Unknown or unpaired peer: ${cleanId}`);
    }
    const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 15_000);
    let link = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : null;
    if (!link) {
      link = await this._waitForConnected(peer, Math.max(50, deadline - Date.now()));
    }
    const remaining = Math.max(50, deadline - Date.now());
    const rpcId = randomUUID();

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        peer.pendingRpcs.delete(rpcId);
        reject(new Error(`RPC timeout after ${timeoutMs}ms to peer ${cleanId}`));
      }, remaining);
      timer.unref?.();

      const active = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : link;
      const envelope = {
        kind: "rpc_req",
        rpcId,
        payload: rpcPayload,
        ts: Date.now(),
      };
      const entry = {
        resolve,
        reject,
        timer,
        link: active,
        envelope,
        needsResend: false,
        idempotent: isIdempotentPeerRpc(rpcPayload),
        retried: false,
      };
      peer.pendingRpcs.set(rpcId, entry);
      let sent = active.sendJson(envelope);
      if (!sent) {
        if (peer.links.get(active.tier) === active) {
          peer.links.delete(active.tier);
        }
        if (peer.activeLink === active) {
          peer.activeLink = null;
        }
        this._recomputeActiveLink(peer);
        const fallback = peer.activeLink && !peer.activeLink.closed && peer.activeLink !== active ? peer.activeLink : null;
        if (fallback) {
          entry.link = fallback;
          entry.retried = true;
          sent = fallback.sendJson(envelope);
        }
      }
      if (!sent) {
        clearTimeout(timer);
        peer.pendingRpcs.delete(rpcId);
        reject(new Error(`Failed to send RPC to peer ${cleanId}`));
      }
    });
  }

  /**
   * Open a multiplexed bidirectional logical stream over the peer's active link.
   */
  async openStream(deviceId, meta = {}, timeoutMs = 8_000) {
    const cleanId = String(deviceId || "").trim();
    const peer = this.peers.get(cleanId);
    if (!peer || peer.unpaired) {
      throw new Error(`Unknown or unpaired peer: ${cleanId}`);
    }
    const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 8_000);
    let link = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : null;
    if (!link) {
      link = await this._waitForConnected(peer, Math.max(50, deadline - Date.now()));
    }

    const streamId = randomBytes(12).toString("hex");
    const stream = new PeerStream({
      streamId,
      deviceId: cleanId,
      meta,
      sendFrame: (subType, sid, payload) => this._sendStreamFrame(peer, subType, sid, payload),
      onDispose: (sid) => peer.streams.delete(sid),
    });
    peer.streams.set(streamId, stream);

    const remaining = Math.max(50, deadline - Date.now());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        peer.pendingRpcs.delete(`stream:${streamId}`);
        stream._finalize("open_timeout");
        reject(new Error(`openStream timeout after ${timeoutMs}ms to peer ${cleanId}`));
      }, remaining);
      timer.unref?.();

      const active = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : link;
      peer.pendingRpcs.set(`stream:${streamId}`, {
        resolve: () => resolve(stream),
        reject: (err) => {
          stream._finalize("open_rejected");
          reject(err);
        },
        timer,
        link: active,
      });

      const ok = active.sendJson({
        kind: "stream_open",
        streamId,
        meta,
        ts: Date.now(),
      });
      if (!ok) {
        clearTimeout(timer);
        peer.pendingRpcs.delete(`stream:${streamId}`);
        stream._finalize("send_failed");
        reject(new Error(`Failed to send stream_open to peer ${cleanId}`));
      }
    });

    return stream;
  }

  _sendStreamFrame(peer, subType, streamId, payload) {
    const active = peer.activeLink && !peer.activeLink.closed ? peer.activeLink : null;
    if (!active) return false;
    return active.sendBinary(encodeBinaryStreamFrame(subType, streamId, payload));
  }

  _buildHelloPayload({ stunResult = null } = {}) {
    const local = this._getLocalCandidates();
    let meta = null;
    if (this.getLocalMetadataFn) {
      try {
        meta = this.getLocalMetadataFn() || null;
      } catch {}
    }
    return {
      lanIps: local.lanIps,
      directPort: this.directPort,
      ipv6Addrs: local.ipv6Addrs,
      directIpv6Port: this.directIpv6Port,
      udpPort: this.udpPort,
      ...(meta?.version ? { version: String(meta.version) } : {}),
      ...(meta?.hostname ? { hostname: String(meta.hostname) } : {}),
      ...(meta?.platform ? { platform: String(meta.platform) } : {}),
      ...(meta?.arch ? { arch: String(meta.arch) } : {}),
      ...(meta?.osLabel ? { osLabel: String(meta.osLabel) } : {}),
      ...(meta?.capabilities && typeof meta.capabilities === "object" ? { capabilities: meta.capabilities } : {}),
      ...(stunResult
        ? {
            udpStunEndpoints: stunResult.mappedEndpoints || [],
            symmetricSuspected: Boolean(stunResult.symmetricSuspected),
          }
        : {}),
      ts: Date.now(),
    };
  }

  /**
   * Accept and mutually authenticate incoming WebSocket upgrade requests on /api/peers/ws.
   */
  handleUpgrade(req, socket, head, parsedUrl = null, { defaultTier = "" } = {}) {
    let url = parsedUrl;
    if (!url) {
      try {
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        try {
          socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
        return true;
      }
    }
    if (url.pathname !== "/api/peers/ws") return false;

    const rawTier = String(url.searchParams.get("tier") || defaultTier || "relay").trim().toLowerCase();
    const fallbackTier = PEER_TIERS.includes(rawTier) && rawTier !== "p2p_udp" ? rawTier : "relay";

    const hooks = { onText: null, onBinary: null, onPong: null, onClose: null };
    const ws = acceptWebSocketUpgrade(req, socket, head, {
      maxMessageBytes: 16 * 1024 * 1024,
      keepaliveMs: this.wsKeepaliveMs,
      onText: (t, ws) => hooks.onText?.(t, ws),
      onBinary: (b, ws) => hooks.onBinary?.(b, ws),
      onPong: (p, ws) => hooks.onPong?.(p, ws),
      onClose: (code, reason, ws) => hooks.onClose?.(code, reason, ws),
    });
    if (!ws) return true;

    this._attachServerPeerAuth(ws, socket, hooks, fallbackTier);
    return true;
  }

  _attachServerPeerAuth(ws, rawSocket, hooks, defaultTier, onAuthed = null, onAuthFailed = null) {
    const serverNonce = randomBytes(32).toString("hex");
    let authenticated = false;
    let peerLink = null;
    let peer = null;
    let lastPingSentAt = 0;
    this.activeWsSet.add(ws);

    const killUnauthenticated = (reason = "unauthorized") => {
      clearTimeout(authTimer);
      onAuthFailed?.(new Error(reason));
      onAuthFailed = null;
      try {
        ws.close(4001, reason);
      } catch {}
      try {
        rawSocket?.destroy();
      } catch {}
    };

    const authTimer = setTimeout(() => {
      if (!authenticated) killUnauthenticated();
    }, this.authTimeoutMs);
    authTimer.unref?.();

    const wrappedNow = Date.now();
    const wrapped = {
      ws,
      tier: defaultTier,
      direction: "inbound",
      connectedAt: wrappedNow,
      lastActivityAt: wrappedNow,
      lastPongAt: wrappedNow,
      missedHeartbeats: 0,
      _heartbeatInFlight: false,
      remoteAddress: cleanIpAddr(rawSocket?.remoteAddress || ""),
      localAddress: cleanIpAddr(rawSocket?.localAddress || ""),
      rttMs: null,
      get closed() {
        return ws.closed;
      },
      sendJson: (obj) => ws.sendJson(obj),
      sendBinary: (buf) => ws.sendBinary(buf),
      setKeepaliveMs: (ms) => ws.setKeepaliveMs?.(ms),
      ping: () => {
        if (peer) peer.pingSent = Number(peer.pingSent || 0) + 1;
        lastPingSentAt = Date.now();
        return ws.ping(String(lastPingSentAt));
      },
      close: (code = 1000, reason = "") => ws.close(code, reason),
      destroy: (code = 1006, reason = "") => {
        try { ws.close(code, reason); } catch {}
        try { rawSocket?.destroy(); } catch {}
      },
    };

    hooks.onText = (text) => {
      if (this.closed) {
        ws.close(1001, "shutdown");
        return;
      }
      if (!authenticated) {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          killUnauthenticated();
          return;
        }
        if (!msg || typeof msg !== "object" || msg.kind !== "auth_response") {
          killUnauthenticated();
          return;
        }
        const clientId = String(msg.clientDeviceId || "").trim();
        const targetServerId = String(msg.serverDeviceId || "").trim();
        const clientNonce = String(msg.clientNonce || "").trim();
        const providedMac = String(msg.clientMac || "").trim();
        const reqTier = String(msg.tier || defaultTier || "relay").trim().toLowerCase();
        const effectiveTier = reqTier === "lan" || reqTier === "ipv6" || reqTier === "relay" ? reqTier : defaultTier;

        const cfg = this._resolvePeerConfig(clientId);
        if (
          targetServerId !== this.localDeviceId ||
          msg.serverNonce !== serverNonce ||
          !clientNonce
        ) {
          killUnauthenticated();
          return;
        }

        let authedMode = "";
        let clientProvidedToken = "";
        if (cfg?.peerToken && providedMac) {
          const expectedMac = computePeerAuthMac({
            peerToken: cfg.peerToken,
            direction: "c2s",
            clientDeviceId: clientId,
            serverDeviceId: this.localDeviceId,
            clientNonce,
            serverNonce,
            tier: effectiveTier,
          });
          if (safeStrEqual(expectedMac, providedMac)) {
            authedMode = "hmac";
          }
        }
        if (!authedMode && this.verifyInboundTokenFn && typeof msg.clientToken === "string" && msg.clientToken.trim()) {
          const rawClientToken = msg.clientToken.trim();
          let verified = null;
          try {
            verified = this.verifyInboundTokenFn(clientId, rawClientToken);
          } catch {
            verified = null;
          }
          if (verified && verified.valid && (!verified.deviceId || verified.deviceId === clientId)) {
            authedMode = "directional";
            clientProvidedToken = rawClientToken;
          }
        }
        if (!authedMode) {
          killUnauthenticated();
          return;
        }

        authenticated = true;
        clearTimeout(authTimer);
        wrapped.tier = effectiveTier;
        const ensuredCfg = cfg || { deviceId: clientId, hasInboundAuth: true };
        peer = this._ensurePeerEntry(ensuredCfg, { autoConnect: false });

        const serverToken = String(peer.config.outboundToken || peer.config.peerToken || "").trim();
        if (authedMode === "directional" && clientProvidedToken) {
          peer.sessionSecret = deriveDirectionalSessionSecret(clientProvidedToken, serverToken);
        }

        const serverMac = peer.config.peerToken
          ? computePeerAuthMac({
              peerToken: peer.config.peerToken,
              direction: "s2c",
              clientDeviceId: clientId,
              serverDeviceId: this.localDeviceId,
              clientNonce,
              serverNonce,
              tier: effectiveTier,
            })
          : "";

        const hello = this._buildHelloPayload();
        ws.sendJson({
          kind: "auth_ok",
          serverDeviceId: this.localDeviceId,
          clientDeviceId: clientId,
          authMode: authedMode,
          ...(serverMac ? { serverMac } : {}),
          ...(authedMode === "directional" && serverToken ? { serverToken } : {}),
          ...hello,
        });

        this._ingestRemoteCandidates(peer, msg, rawSocket?.remoteAddress);
        peerLink = wrapped;
        this._onLinkAuthenticated(peer, peerLink);
        onAuthed?.(peerLink);
        onAuthed = null;
        return;
      }

      if (peer) {
        this._handlePeerJsonMessage(peer, peerLink, text);
      }
    };

    hooks.onBinary = (buf) => {
      if (!authenticated || !peer) {
        killUnauthenticated();
        return;
      }
      this._handlePeerBinaryMessage(peer, buf);
    };

    hooks.onPong = (payload) => {
      const pongNow = Date.now();
      wrapped.lastActivityAt = pongNow;
      wrapped.lastPongAt = pongNow;
      wrapped.missedHeartbeats = 0;
      const raw = payload?.toString?.("utf8")?.trim() || "";
      const ts = /^\d{12,15}$/.test(raw) ? Number(raw) : 0;
      let rtt = null;
      if (ts > 0) {
        const delta = Math.max(1, Date.now() - ts);
        if (delta < 60_000) rtt = delta;
        lastPingSentAt = 0;
      } else if (!raw && lastPingSentAt > 0) {
        const delta = Math.max(1, Date.now() - lastPingSentAt);
        lastPingSentAt = 0;
        if (delta < 10_000) rtt = delta;
      }
      if (rtt !== null) {
        if (peer) {
          this._recordRttSample(peer, wrapped, rtt);
          if (Number(peer.pingAck || 0) < Number(peer.pingSent || 0)) {
            peer.pingAck = Number(peer.pingAck || 0) + 1;
          } else {
            peer.pingSent = Number(peer.pingSent || 0) + 1;
            peer.pingAck = Number(peer.pingAck || 0) + 1;
          }
          this._emitPeerState(peer);
        } else {
          wrapped.rttMs = rtt;
        }
      }
    };

    hooks.onClose = (code, reason) => {
      clearTimeout(authTimer);
      this.activeWsSet.delete(ws);
      if (peer && peerLink) {
        this._onLinkClosed(peer, peerLink, code, reason);
      }
    };

    ws.sendJson({
      kind: "auth_challenge",
      serverDeviceId: this.localDeviceId,
      serverNonce,
      authModes: this.verifyInboundTokenFn ? ["hmac", "directional"] : ["hmac"],
      protocolVersion: 1,
      ts: Date.now(),
    });
  }

  async _authenticateClientWs(connectFn, peer, { tier, remoteAddressHint = "", timeoutMs = this.wsConnectTimeoutMs }) {
    const hooks = { onText: null, onBinary: null, onPong: null, onClose: null };
    let wsRef = null;

    return await new Promise((resolve, reject) => {
      let stage = "await_challenge";
      let settled = false;
      let peerLink = null;
      let clientNonce = "";
      let serverNonce = "";
      let sentAuthAt = 0;
      let lastPingSentAt = 0;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { wsRef?.close(4001, "client_auth_timeout"); } catch {}
        reject(new Error(`Peer auth timeout on ${tier}`));
      }, Math.max(200, Math.min(this.authTimeoutMs, timeoutMs)));
      timer.unref?.();

      const failAuth = (reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { wsRef?.close(4001, reason); } catch {}
        try { wsRef?.socket?.destroy(); } catch {}
        reject(new Error(`Peer auth failed (${reason})`));
      };

      hooks.onText = (text, wsArg) => {
        const ws = wsArg || wsRef;
        if (!wsRef && ws) wsRef = ws;
        if (stage === "ready") {
          this._handlePeerJsonMessage(peer, peerLink, text);
          return;
        }
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          failAuth("invalid_json");
          return;
        }
        if (stage === "await_challenge") {
          if (!msg || msg.kind !== "auth_challenge" || msg.serverDeviceId !== peer.deviceId || !msg.serverNonce) {
            failAuth("invalid_challenge");
            return;
          }
          serverNonce = String(msg.serverNonce);
          clientNonce = randomBytes(32).toString("hex");
          const outboundToken = String(peer.config.outboundToken || peer.config.peerToken || "").trim();
          const serverAuthModes = Array.isArray(msg.authModes) ? msg.authModes : [];
          const useDirectional = Boolean(outboundToken) && (serverAuthModes.includes("directional") || Boolean(this.verifyInboundTokenFn));
          const clientMac = peer.config.peerToken
            ? computePeerAuthMac({
                peerToken: peer.config.peerToken,
                direction: "c2s",
                clientDeviceId: this.localDeviceId,
                serverDeviceId: peer.deviceId,
                clientNonce,
                serverNonce,
                tier,
              })
            : "";
          stage = "await_ok";
          sentAuthAt = Date.now();
          ws.sendJson({
            kind: "auth_response",
            clientDeviceId: this.localDeviceId,
            serverDeviceId: peer.deviceId,
            clientNonce,
            serverNonce,
            tier,
            ...(clientMac ? { clientMac } : {}),
            ...(useDirectional ? { authMode: "directional", clientToken: outboundToken } : {}),
            ...this._buildHelloPayload(),
          });
          return;
        }
        if (stage === "await_ok") {
          if (!msg || msg.kind !== "auth_ok" || msg.serverDeviceId !== peer.deviceId) {
            failAuth("invalid_auth_ok");
            return;
          }
          let serverAuthed = false;
          if (msg.authMode === "directional" && this.verifyInboundTokenFn) {
            const rawServerToken = String(msg.serverToken || "").trim();
            let verified = null;
            try {
              verified = rawServerToken ? this.verifyInboundTokenFn(peer.deviceId, rawServerToken) : null;
            } catch {
              verified = null;
            }
            if (verified && verified.valid && (!verified.deviceId || verified.deviceId === peer.deviceId)) {
              serverAuthed = true;
              const outboundToken = String(peer.config.outboundToken || peer.config.peerToken || "").trim();
              peer.sessionSecret = deriveDirectionalSessionSecret(outboundToken, rawServerToken);
            }
          }
          if (!serverAuthed && peer.config.peerToken && msg.serverMac) {
            const expectedServerMac = computePeerAuthMac({
              peerToken: peer.config.peerToken,
              direction: "s2c",
              clientDeviceId: this.localDeviceId,
              serverDeviceId: peer.deviceId,
              clientNonce,
              serverNonce,
              tier,
            });
            if (safeStrEqual(expectedServerMac, String(msg.serverMac || ""))) {
              serverAuthed = true;
            }
          }
          if (!serverAuthed) {
            failAuth("bad_server_mac");
            return;
          }

          clearTimeout(timer);
          stage = "ready";
          settled = true;
          const rttMs = Math.max(1, Date.now() - sentAuthAt);
          this._ingestRemoteCandidates(peer, msg, remoteAddressHint || ws.socket?.remoteAddress || "");
          const linkNow = Date.now();
          peerLink = {
            ws,
            tier,
            direction: "outbound",
            connectedAt: linkNow,
            lastActivityAt: linkNow,
            lastPongAt: linkNow,
            missedHeartbeats: 0,
            _heartbeatInFlight: false,
            remoteAddress: cleanIpAddr(remoteAddressHint || ws.socket?.remoteAddress || ""),
            localAddress: cleanIpAddr(ws.socket?.localAddress || ""),
            rttMs,
            get closed() {
              return ws.closed;
            },
            sendJson: (obj) => ws.sendJson(obj),
            sendBinary: (buf) => ws.sendBinary(buf),
            setKeepaliveMs: (ms) => ws.setKeepaliveMs?.(ms),
            ping: () => {
              peer.pingSent = Number(peer.pingSent || 0) + 1;
              lastPingSentAt = Date.now();
              return ws.ping(String(lastPingSentAt));
            },
            close: (code = 1000, reason = "") => ws.close(code, reason),
            destroy: (code = 1006, reason = "") => {
              try { ws.close(code, reason); } catch {}
              try { ws.socket?.destroy(); } catch {}
            },
          };
          peer.pingSent = Number(peer.pingSent || 0) + 1;
          peer.pingAck = Number(peer.pingAck || 0) + 1;
          resolve(peerLink);
        }
      };

      hooks.onBinary = (buf) => {
        if (stage !== "ready") {
          failAuth("unexpected_binary_preauth");
          return;
        }
        if (peerLink) {
          peerLink.lastActivityAt = Date.now();
          peerLink.missedHeartbeats = 0;
        }
        this._handlePeerBinaryMessage(peer, buf);
      };

      hooks.onPong = (payload) => {
        if (!peerLink) return;
        const pongNow = Date.now();
        peerLink.lastActivityAt = pongNow;
        peerLink.lastPongAt = pongNow;
        peerLink.missedHeartbeats = 0;
        const raw = payload?.toString?.("utf8")?.trim() || "";
        const ts = /^\d{12,15}$/.test(raw) ? Number(raw) : 0;
        let rtt = null;
        if (ts > 0) {
          const delta = Math.max(1, Date.now() - ts);
          if (delta < 60_000) rtt = delta;
          lastPingSentAt = 0;
        } else if (!raw && lastPingSentAt > 0) {
          const delta = Math.max(1, Date.now() - lastPingSentAt);
          lastPingSentAt = 0;
          if (delta < 10_000) rtt = delta;
        }
        if (rtt !== null) {
          this._recordRttSample(peer, peerLink, rtt);
          if (Number(peer.pingAck || 0) < Number(peer.pingSent || 0)) {
            peer.pingAck = Number(peer.pingAck || 0) + 1;
          } else {
            peer.pingSent = Number(peer.pingSent || 0) + 1;
            peer.pingAck = Number(peer.pingAck || 0) + 1;
          }
          this._emitPeerState(peer);
        }
      };

      hooks.onClose = (code, reason, wsArg) => {
        const ws = wsArg || wsRef;
        if (ws) this.activeWsSet.delete(ws);
        if (!settled) {
          failAuth(`closed_preauth_${code || 1006}`);
          return;
        }
        if (peerLink) {
          this._onLinkClosed(peer, peerLink, code, reason);
        }
      };

      Promise.resolve()
        .then(() => connectFn(hooks))
        .then((ws) => {
          wsRef = ws;
          this.activeWsSet.add(ws);
        })
        .catch((err) => {
          failAuth(err?.message || "connect_failed");
        });
    });
  }

  async _dialPeerWs(targetUrl, peer, { tier, localAddress, localPort, family, timeoutMs, remoteAddressHint = "" }) {
    return await this._authenticateClientWs(
      (hooks) =>
        connectWebSocket(targetUrl, {
          timeoutMs,
          localAddress,
          localPort,
          family,
          rejectUnauthorized: this.rejectUnauthorizedTls,
          maxMessageBytes: 16 * 1024 * 1024,
          keepaliveMs: this.wsKeepaliveMs,
          onText: (t, ws) => hooks.onText?.(t, ws),
          onBinary: (b, ws) => hooks.onBinary?.(b, ws),
          onPong: (p, ws) => hooks.onPong?.(p, ws),
          onClose: (code, reason, ws) => hooks.onClose?.(code, reason, ws),
        }),
      peer,
      { tier, remoteAddressHint, timeoutMs }
    );
  }

  _ingestRemoteCandidates(peer, msg, observedRemoteIp = "") {
    if (!msg || typeof msg !== "object") return false;
    let lanUpdated = false;
    const port = Number(msg.directPort) || peer.config.directPort || 0;
    if (Array.isArray(msg.lanIps) && port > 0) {
      const next = normalizeCandidateList(
        msg.lanIps.map((ip) => ({ ip, port })),
        port
      );
      if (next.length > 0) {
        const cleanObserved = String(observedRemoteIp || "").trim().replace(/^::ffff:/i, "");
        const hadObserved =
          cleanObserved &&
          net.isIPv4(cleanObserved) &&
          peer.remoteLanCandidates.some((c) => c.ip === cleanObserved);
        if (hadObserved && !next.some((c) => c.ip === cleanObserved && c.port === port)) {
          next.push({ ip: cleanObserved, port });
        }
        const prevSig = peer.remoteLanCandidates.map((c) => `${c.ip}:${c.port}`).join(",");
        const nextSig = next.map((c) => `${c.ip}:${c.port}`).join(",");
        if (prevSig !== nextSig) lanUpdated = true;
        peer.remoteLanCandidates = next;
        peer.config.directPort = port;
      }
    } else if (observedRemoteIp && net.isIPv4(observedRemoteIp.replace(/^::ffff:/i, "")) && port > 0) {
      const cleanIp = observedRemoteIp.replace(/^::ffff:/i, "");
      if (cleanIp !== "127.0.0.1") {
        const exists = peer.remoteLanCandidates.some((c) => c.ip === cleanIp && c.port === port);
        if (!exists) {
          peer.remoteLanCandidates.unshift({ ip: cleanIp, port });
          lanUpdated = true;
        }
      }
    }

    const v6Port = Number(msg.directIpv6Port) || peer.config.directIpv6Port || 0;
    if (Array.isArray(msg.ipv6Addrs) && v6Port > 0) {
      peer.remoteIpv6Candidates = normalizeCandidateList(
        msg.ipv6Addrs.map((ip) => ({ ip, port: v6Port })),
        v6Port
      );
      peer.config.directIpv6Port = v6Port;
    }

    if (Number(msg.udpPort) > 0) {
      peer.config.udpPort = Number(msg.udpPort);
    }
    if (Array.isArray(msg.udpStunEndpoints) && msg.udpStunEndpoints.length > 0) {
      peer.remoteUdpEndpoints = normalizeCandidateList(msg.udpStunEndpoints);
    }
    if (typeof msg.symmetricSuspected === "boolean") {
      peer.remoteSymmetricSuspected = msg.symmetricSuspected;
    }
    if (!peer.remoteMeta) peer.remoteMeta = {};
    if (typeof msg.version === "string" && msg.version.trim()) {
      peer.remoteMeta.version = msg.version.trim();
    }
    if (typeof msg.hostname === "string" && msg.hostname.trim()) {
      peer.remoteMeta.hostname = msg.hostname.trim();
    }
    if (typeof msg.platform === "string" && msg.platform.trim()) {
      peer.remoteMeta.platform = msg.platform.trim();
    }
    if (typeof msg.arch === "string" && msg.arch.trim()) {
      peer.remoteMeta.arch = msg.arch.trim();
    }
    if (typeof msg.osLabel === "string" && msg.osLabel.trim()) {
      peer.remoteMeta.osLabel = msg.osLabel.trim();
    }
    if (msg.capabilities && typeof msg.capabilities === "object") {
      peer.remoteMeta.capabilities = msg.capabilities;
    }
    return lanUpdated;
  }

  _onLinkAuthenticated(peer, link) {
    if (peer.unpaired || this.closed) {
      try { link.close(WS_CLOSE_UNPAIRED, "unpaired"); } catch {}
      return;
    }

    const existing = peer.links.get(link.tier);
    if (existing === link) return;
    if (existing && existing !== link && !existing.closed) {
      const simultaneous =
        (link.tier === "lan" || link.tier === "ipv6") &&
        Math.abs(Date.now() - existing.connectedAt) < 4000;
      if (simultaneous) {
        const preferOutbound = this.localDeviceId < peer.deviceId;
        const keepExisting = preferOutbound ? existing.direction === "outbound" : existing.direction === "inbound";
        if (keepExisting) {
          try { link.close(WS_CLOSE_TIEBREAK, "duplicate_tiebreak"); } catch {}
          return;
        }
      }
      try { existing.close(WS_CLOSE_TIEBREAK, "replaced"); } catch {}
    }

    peer.links.set(link.tier, link);
    this._recomputeActiveLink(peer);
    if (this.heartbeatIntervalMs > 0 && peer.activeLink === link) {
      this._ensureHeartbeatTimer(peer);
      if (peer.initialProbeTimer) {
        clearTimeout(peer.initialProbeTimer);
        peer.initialProbeTimer = null;
      }
      peer.initialProbeTimer = setTimeout(() => {
        peer.initialProbeTimer = null;
        if (!this.closed && !peer.unpaired && !link.closed && peer.activeLink === link) {
          void this._runHeartbeatCheck(peer, link);
        }
      }, 250);
      peer.initialProbeTimer.unref?.();
    }
    void this._triggerRendezvousUpgrades(peer, link);
  }

  _recomputeActiveLink(peer) {
    let bestLink = null;
    let bestPriority = Infinity;
    for (const [tier, link] of peer.links.entries()) {
      if (!link || link.closed) {
        peer.links.delete(tier);
        continue;
      }
      const p = TIER_PRIORITY[tier] ?? 99;
      if (p < bestPriority) {
        bestPriority = p;
        bestLink = link;
      }
    }

    const prevLink = peer.activeLink;
    peer.activeLink = bestLink;

    if (bestLink) {
      if (prevLink && prevLink !== bestLink && prevLink.tier !== bestLink.tier) {
        peer.rttWindow = [];
      }
      peer.lastConnectedAt = Date.now();
      peer.lastTier = bestLink.tier;
      peer.reconnectAttempt = 0;
      peer.nextRetryAt = null;
      peer.nextRetryDelayMs = null;
      if (peer.reconnectTimer) {
        clearTimeout(peer.reconnectTimer);
        peer.reconnectTimer = null;
      }

      for (const waiter of peer.connectWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve(bestLink);
      }

      for (const pending of peer.pendingRpcs.values()) {
        if (pending.needsResend && pending.envelope) {
          pending.needsResend = false;
          pending.link = bestLink;
          bestLink.sendJson(pending.envelope);
        }
      }

      if (prevLink && prevLink !== bestLink && prevLink.tier === "relay" && bestLink.tier !== "relay") {
        if (this.relayStandbyMode === "ondemand") {
          this._drainAndCloseRelay(peer, prevLink);
        } else {
          prevLink.setKeepaliveMs?.(this.relayStandbyKeepaliveMs);
        }
      } else if (bestLink.tier === "relay") {
        bestLink.setKeepaliveMs?.(this.wsKeepaliveMs);
      }

      if (bestLink.tier === "relay") {
        this._ensureDirectProbeTimer(peer);
      } else {
        this._clearDirectProbeTimer(peer);
      }
    } else {
      this._clearDirectProbeTimer(peer);
    }

    this._emitPeerState(peer);
  }

  _drainAndCloseRelay(peer, relayLink) {
    const start = Date.now();
    const check = () => {
      this.drainTimers.delete(timer);
      if (relayLink.closed || peer.activeLink === relayLink) return;
      const stillPending = Array.from(peer.pendingRpcs.values()).some((p) => p.link === relayLink);
      if (!stillPending || Date.now() - start >= 2000) {
        if (peer.links.get("relay") === relayLink) {
          peer.links.delete("relay");
        }
        try { relayLink.close(WS_CLOSE_STANDBY_ONDEMAND, "standby_ondemand"); } catch {}
        return;
      }
      timer = setTimeout(check, 50);
      timer.unref?.();
      this.drainTimers.add(timer);
    };
    let timer = setTimeout(check, 25);
    timer.unref?.();
    this.drainTimers.add(timer);
  }

  _onLinkClosed(peer, link, code, reason) {
    if (peer.links.get(link.tier) === link) {
      peer.links.delete(link.tier);
    }
    const intentional =
      code === WS_CLOSE_TIEBREAK || code === WS_CLOSE_STANDBY_ONDEMAND || code === WS_CLOSE_UNPAIRED;

    const wasActive = peer.activeLink === link;
    if (wasActive) {
      peer.activeLink = null;
      this._recomputeActiveLink(peer);
    }

    if (peer.unpaired || this.closed) return;

    for (const [hbSeq, hb] of Array.from(peer.pendingHeartbeats.entries())) {
      if (hb.link !== link) continue;
      clearTimeout(hb.timer);
      peer.pendingHeartbeats.delete(hbSeq);
      hb.reject(new Error(`Peer link closed (${reason || code || "disconnected"})`));
    }

    if (link.tier === "lan" && !intentional) {
      this._sendLanDiscovery(peer);
    }

    for (const [key, pending] of Array.from(peer.pendingRpcs.entries())) {
      if (pending.link !== link) continue;
      if (intentional && pending.envelope) {
        if (peer.activeLink && !peer.activeLink.closed && peer.activeLink !== link) {
          pending.link = peer.activeLink;
          pending.needsResend = false;
          peer.activeLink.sendJson(pending.envelope);
        } else {
          pending.needsResend = true;
        }
        continue;
      }
      if (!intentional) {
        if (
          pending.idempotent &&
          !pending.retried &&
          pending.envelope &&
          peer.activeLink &&
          !peer.activeLink.closed &&
          peer.activeLink !== link
        ) {
          pending.retried = true;
          pending.link = peer.activeLink;
          pending.needsResend = false;
          const resent = peer.activeLink.sendJson(pending.envelope);
          if (resent) continue;
        }
        clearTimeout(pending.timer);
        peer.pendingRpcs.delete(key);
        pending.reject(new Error(`Peer link closed (${reason || code || "disconnected"})`));
      }
    }

    if (!peer.activeLink) {
      if (peer.heartbeatTimer) {
        clearInterval(peer.heartbeatTimer);
        peer.heartbeatTimer = null;
      }
      if (peer.initialProbeTimer) {
        clearTimeout(peer.initialProbeTimer);
        peer.initialProbeTimer = null;
      }
      this._clearDirectProbeTimer(peer);
    }

    if (!peer.activeLink && !intentional) {
      for (const stream of peer.streams.values()) {
        stream._pushRemoteError("Peer disconnected");
      }
      peer.streams.clear();
      this._scheduleReconnect(peer);
    } else if (!peer.activeLink && intentional && peer.links.size === 0) {
      this._scheduleReconnect(peer);
    }
  }

  _scheduleReconnect(peer) {
    if (this.closed || peer.unpaired || peer.activeLink || peer.reconnectTimer) return;
    const delayMs = computeReconnectDelayMs(peer.reconnectAttempt, {
      scheduleMs: this.backoffScheduleMs,
      capMinMs: this.backoffCapMinMs,
      capMaxMs: this.backoffCapMaxMs,
      randomFn: this.randomFn,
    });
    peer.reconnectAttempt += 1;
    peer.nextRetryDelayMs = delayMs;
    peer.nextRetryAt = Date.now() + delayMs;
    this._emitPeerState(peer);

    peer.reconnectTimer = setTimeout(() => {
      peer.reconnectTimer = null;
      if (this.closed || peer.unpaired || peer.activeLink) return;
      void this.connectPeer(peer.deviceId);
    }, delayMs);
    peer.reconnectTimer.unref?.();
  }

  /**
   * Immediately check network interfaces and reset reconnect backoff to 0ms when new NIC IPs appear.
   */
  notifyNetworkChange() {
    if (this.closed) return false;
    const snap = this._getLocalCandidates({ force: true });
    if (snap.fingerprint === this._lastNicFingerprint) return false;
    this._lastNicFingerprint = snap.fingerprint;
    this._cachedStun = { at: 0, result: null };

    const hasRoutableIp = snap.lanIps.length > 0 || snap.ipv6Addrs.length > 0;
    if (!hasRoutableIp) return false;

    for (const peer of this.peers.values()) {
      if (peer.unpaired) continue;
      if (!peer.activeLink) {
        if (peer.reconnectTimer) {
          clearTimeout(peer.reconnectTimer);
          peer.reconnectTimer = null;
        }
        peer.reconnectAttempt = 0;
        peer.nextRetryAt = null;
        peer.nextRetryDelayMs = null;
        this._emitPeerState(peer);
        void this.connectPeer(peer.deviceId, { force: true });
      } else {
        peer.activeLink.sendJson({
          kind: "candidates_sync",
          ...this._buildHelloPayload(),
        });
        if (peer.activeLink.tier !== "lan") {
          void this._probeLanCandidates(peer);
        }
      }
    }
    return true;
  }

  async connectPeer(deviceId, { force = false } = {}) {
    const cleanId = String(deviceId || "").trim();
    const peer = this.peers.get(cleanId);
    if (!peer || peer.unpaired || this.closed) return null;
    if (peer.activeLink && !peer.activeLink.closed && !force) return peer.activeLink;
    if (peer.connectPromise) return peer.connectPromise;

    if (peer.reconnectTimer) {
      clearTimeout(peer.reconnectTimer);
      peer.reconnectTimer = null;
    }

    peer.connecting = true;
    peer.connectPromise = (async () => {
      try {
        await this.ensureStarted();
        if (peer.unpaired || this.closed) return null;
        if (peer.activeLink && !peer.activeLink.closed && !force) return peer.activeLink;
        const lanPromise = this._probeLanCandidates(peer);

        let relayPromise = Promise.resolve(null);
        if (peer.config.relayUrl) {
          if (peer.remoteLanCandidates.length > 0 && this.lanHeadStartMs > 0) {
            await Promise.race([
              lanPromise.catch(() => null),
              new Promise((r) => {
                const t = setTimeout(r, this.lanHeadStartMs);
                t.unref?.();
              }),
            ]);
          }
          if (!peer.unpaired && !this.closed && !peer.links.get("lan")) {
            relayPromise = this._probeRelay(peer);
          }
        }

        if (peer.activeLink && !peer.activeLink.closed) {
          return peer.activeLink;
        }

        await Promise.race([
          Promise.allSettled([lanPromise, relayPromise]),
          new Promise((resolve) => {
            const check = () => {
              if (peer.activeLink && !peer.activeLink.closed) {
                resolve();
                return;
              }
              if (peer.unpaired || this.closed) {
                resolve();
                return;
              }
            };
            const onState = (id) => {
              if (id === peer.deviceId) {
                if (peer.activeLink && !peer.activeLink.closed) {
                  this.off("state", onState);
                  resolve();
                }
              }
            };
            this.on("state", onState);
            void Promise.allSettled([lanPromise, relayPromise]).finally(() => {
              this.off("state", onState);
              check();
              resolve();
            });
          }),
        ]);

        if (!peer.links.get("lan") && this.enableLanDiscovery) {
          this._sendLanDiscovery(peer);
        }

        if (!peer.activeLink && !peer.unpaired && !this.closed) {
          this._scheduleReconnect(peer);
        }
        return peer.activeLink;
      } finally {
        peer.connecting = false;
        peer.connectPromise = null;
      }
    })();

    return peer.connectPromise;
  }

  async _probeLanCandidates(peer) {
    if (peer.unpaired || this.closed) return null;
    const candidates = peer.remoteLanCandidates;
    if (!candidates || candidates.length === 0) return null;

    const existing = peer.links.get("lan");
    if (existing && !existing.closed) return existing;
    if (peer.lanProbePromise) return peer.lanProbePromise;

    const ac = new AbortController();
    peer.lanProbePromise = (async () => {
      try {
        const link = await Promise.any(
          candidates.map(async (c) => {
            if (ac.signal.aborted) throw new Error("aborted");
            const url = formatWsUrl(c.ip, c.port, "lan");
            const dialed = await this._dialPeerWs(url, peer, {
              tier: "lan",
              family: 4,
              timeoutMs: this.lanProbeTimeoutMs,
              remoteAddressHint: c.ip,
            });
            if (ac.signal.aborted) {
              try { dialed.close(WS_CLOSE_TIEBREAK, "race_lost"); } catch {}
              throw new Error("aborted");
            }
            return dialed;
          })
        );
        ac.abort();
        if (link) {
          this._onLinkAuthenticated(peer, link);
          return link;
        }
      } catch {} finally {
        ac.abort();
      }
      return null;
    })();

    try {
      return await peer.lanProbePromise;
    } finally {
      peer.lanProbePromise = null;
    }
  }

  async _probeRelay(peer) {
    if (peer.unpaired || this.closed || !peer.config.relayUrl) return null;
    const existing = peer.links.get("relay");
    if (existing && !existing.closed) return existing;
    if (peer.relayProbePromise) return peer.relayProbePromise;

    peer.relayProbePromise = (async () => {
      try {
        const targetUrl = new URL(peer.config.relayUrl);
        if (!targetUrl.searchParams.has("tier")) {
          targetUrl.searchParams.set("tier", "relay");
        }
        const link = await this._dialPeerWs(targetUrl.toString(), peer, {
          tier: "relay",
          timeoutMs: this.wsConnectTimeoutMs,
          remoteAddressHint: targetUrl.hostname,
        });
        this._onLinkAuthenticated(peer, link);
        return link;
      } catch (err) {
        peer.lastError = err?.message || "Relay connect failed";
        return null;
      }
    })();

    try {
      return await peer.relayProbePromise;
    } finally {
      peer.relayProbePromise = null;
    }
  }

  async _probeIpv6Candidates(peer, { punchPlan = null } = {}) {
    if (!this.enableIpv6 || peer.unpaired || this.closed) return null;
    if (peer.links.get("lan") && !peer.links.get("lan").closed) return null;
    const existing = peer.links.get("ipv6");
    if (existing && !existing.closed) return existing;
    if (peer.ipv6ProbePromise) return peer.ipv6ProbePromise;

    const remoteList = peer.remoteIpv6Candidates;
    if (!remoteList || remoteList.length === 0) return null;

    peer.ipv6ProbePromise = this._probeIpv6CandidatesImpl(peer, { punchPlan, remoteList });
    try {
      return await peer.ipv6ProbePromise;
    } finally {
      peer.ipv6ProbePromise = null;
    }
  }

  async _probeIpv6CandidatesImpl(peer, { punchPlan = null, remoteList = [] } = {}) {

    const localSnap = this._getLocalCandidates();
    const localIp = localSnap.ipv6Addrs[0] || "";
    const ac = new AbortController();
    const tasks = remoteList.map(async (c) => {
      if (ac.signal.aborted) throw new Error("aborted");
      const url = formatWsUrl(c.ip, c.port, "ipv6");
      const dialed = await this._dialPeerWs(url, peer, {
        tier: "ipv6",
        family: 6,
        timeoutMs: this.ipv6ProbeTimeoutMs,
        remoteAddressHint: c.ip,
      });
      if (ac.signal.aborted) {
        try { dialed.close(WS_CLOSE_TIEBREAK, "race_lost"); } catch {}
        throw new Error("aborted");
      }
      return dialed;
    });

    if (punchPlan && punchPlan.localPort && punchPlan.remoteIp && punchPlan.remotePort) {
      tasks.push(
        (async () => {
          if (punchPlan.startDelayMs > 0) {
            await new Promise((r) => {
              const t = setTimeout(r, Math.min(punchPlan.startDelayMs, 1500));
              t.unref?.();
            });
          }
          if (ac.signal.aborted || peer.links.get("ipv6")) throw new Error("aborted");
          const rawSock = await attemptTcpSimultaneousOpen({
            localIp: localIp || "::",
            localPort: punchPlan.localPort,
            remoteIp: punchPlan.remoteIp,
            remotePort: punchPlan.remotePort,
            timeoutMs: this.ipv6ProbeTimeoutMs,
          });
          if (!rawSock) throw new Error("Simultaneous open failed");
          if (ac.signal.aborted || peer.links.get("ipv6")) {
            try { rawSock.destroy(); } catch {}
            throw new Error("aborted");
          }
          if (this.localDeviceId < peer.deviceId) {
            const dialed = await this._authenticateClientWs(
              (hooks) =>
                upgradeRawSocketAsWsClient(rawSock, {
                  hostHeader: `[${punchPlan.remoteIp}]:${punchPlan.remotePort}`,
                  path: "/api/peers/ws?tier=ipv6",
                  keepaliveMs: this.wsKeepaliveMs,
                  onText: (t, ws) => hooks.onText?.(t, ws),
                  onBinary: (b, ws) => hooks.onBinary?.(b, ws),
                  onPong: (p, ws) => hooks.onPong?.(p, ws),
                  onClose: (code, reason, ws) => hooks.onClose?.(code, reason, ws),
                }),
              peer,
              { tier: "ipv6", remoteAddressHint: punchPlan.remoteIp, timeoutMs: this.ipv6ProbeTimeoutMs }
            );
            if (ac.signal.aborted) {
              try { dialed.close(WS_CLOSE_TIEBREAK, "race_lost"); } catch {}
              throw new Error("aborted");
            }
            return dialed;
          }
          const hooks = { onText: null, onBinary: null, onPong: null, onClose: null };
          const ws = await acceptRawSocketUpgrade(rawSock, {
            expectedPath: "/api/peers/ws",
            keepaliveMs: this.wsKeepaliveMs,
            onText: (t, wsConn) => hooks.onText?.(t, wsConn),
            onBinary: (b, wsConn) => hooks.onBinary?.(b, wsConn),
            onPong: (p, wsConn) => hooks.onPong?.(p, wsConn),
            onClose: (code, reason, wsConn) => hooks.onClose?.(code, reason, wsConn),
          });
          if (!ws) throw new Error("Raw upgrade rejected");
          if (ac.signal.aborted) {
            try { ws.close(WS_CLOSE_TIEBREAK, "race_lost"); } catch {}
            throw new Error("aborted");
          }
          return await new Promise((resolve, reject) => {
            this._attachServerPeerAuth(ws, rawSock, hooks, "ipv6", resolve, reject);
          });
        })()
      );
    }

    try {
      const link = await Promise.any(tasks);
      ac.abort();
      if (link) {
        this._onLinkAuthenticated(peer, link);
        return link;
      }
    } catch {} finally {
      ac.abort();
    }
    return null;
  }

  async _discoverStunCached() {
    if (!this.udpSocket || !this.enableUdpPunch) return null;
    const now = Date.now();
    if (this._cachedStun.result && now - this._cachedStun.at < 60_000) {
      return this._cachedStun.result;
    }
    const res = await discoverPublicEndpoints({
      socket: this.udpSocket,
      stunServers: this.stunServers,
      dnsLookup: this.dnsLookup,
      timeoutMs: 1800,
    });
    this._cachedStun = { at: Date.now(), result: res };
    return res;
  }

  async _runUdpPunchForPeer(peer, { endpoints, symmetricSuspected = false, startDelayMs = 0 }) {
    if (!this.enableUdpPunch || !this.udpSocket || peer.unpaired || this.closed) return null;
    if (peer.links.get("lan") || peer.links.get("ipv6")) return null;
    const existing = peer.links.get("p2p_udp");
    if (existing && !existing.closed) return existing;
    if (peer.udpPunchPromise) return peer.udpPunchPromise;

    peer.udpPunchPromise = (async () => {
      if (peer.udpChannel && !peer.udpChannel.closed) {
        peer.udpChannel.close("restart_punch");
      }

      const sharedSecret = this._getPeerSharedSecret(peer);
      if (!sharedSecret) return null;
      const channel = new UdpPeerChannel({
        socket: this.udpSocket,
        router: this.udpRouter,
        localDeviceId: this.localDeviceId,
        remoteDeviceId: peer.deviceId,
        peerToken: sharedSecret,
        cipher: this.cipher,
        keepaliveMs: this.udpKeepaliveMs,
        deadTimeoutMs: this.udpDeadTimeoutMs,
        onJson: (msg) => {
          if (peerLink) this._handlePeerParsedMessage(peer, peerLink, msg);
        },
        onBinary: (buf) => {
          if (peerLink) {
            peerLink.lastActivityAt = Date.now();
            peerLink.missedHeartbeats = 0;
            this._handlePeerBinaryMessage(peer, buf);
          }
        },
        onClose: (reason) => {
          if (peerLink) this._onLinkClosed(peer, peerLink, 1006, reason);
        },
      });
      peer.udpChannel = channel;

      const udpNow = Date.now();
      const peerLink = {
        channel,
        tier: "p2p_udp",
        direction: "p2p",
        connectedAt: udpNow,
        lastActivityAt: udpNow,
        lastPongAt: udpNow,
        missedHeartbeats: 0,
        _heartbeatInFlight: false,
        get remoteAddress() {
          return channel.remoteAddress || "";
        },
        get rttMs() {
          return channel.rttMs;
        },
        get closed() {
          return channel.closed;
        },
        sendJson: (obj) => channel.sendJson(obj),
        sendBinary: (buf) => channel.sendBinary(buf),
        ping: () => channel.ping(),
        close: (_code, reason) => channel.close(reason || "closed"),
        destroy: (_code, reason) => channel.close(reason || "closed"),
      };

      const res = await channel.punch({
        endpoints,
        startDelayMs,
        timeoutMs: this.udpPunchTimeoutMs,
        symmetricSuspected,
      });

      if (!res.ok) {
        channel.close("punch_timeout");
        if (peer.udpChannel === channel) peer.udpChannel = null;
        return null;
      }

      this._onLinkAuthenticated(peer, peerLink);
      return peerLink;
    })();

    try {
      return await peer.udpPunchPromise;
    } finally {
      peer.udpPunchPromise = null;
    }
  }

  async _triggerRendezvousUpgrades(peer, viaLink) {
    if (peer.unpaired || this.closed || !viaLink || viaLink.closed) return;

    if (viaLink.tier !== "lan" && peer.remoteLanCandidates.length > 0 && !peer.links.get("lan")) {
      void this._probeLanCandidates(peer);
    }

    if (viaLink.tier === "lan") return;

    if (this.enableIpv6 && !peer.links.get("ipv6") && peer.remoteIpv6Candidates.length > 0) {
      const v6Sig = peer.remoteIpv6Candidates.map((c) => `${c.ip}:${c.port}`).join(",");
      if (peer.ipv6AttemptedForSig !== v6Sig) {
        peer.ipv6AttemptedForSig = v6Sig;
        const localSnap = this._getLocalCandidates();
        if (localSnap.ipv6Addrs.length > 0) {
          if (this.localDeviceId < peer.deviceId) {
            const localPunchPort = await probeFreeTcpPort("::");
            peer.pendingIpv6PunchPort = localPunchPort;
            viaLink.sendJson({
              kind: "ipv6_punch_req",
              ip: localSnap.ipv6Addrs[0],
              punchPort: localPunchPort,
              startInMs: 80,
            });
          } else {
            void this._probeIpv6Candidates(peer);
          }
        }
      }
    }

    if (this.enableUdpPunch && !peer.links.get("ipv6") && !peer.links.get("p2p_udp")) {
      const stun = await this._discoverStunCached();
      if (peer.unpaired || this.closed || peer.links.get("lan") || peer.links.get("ipv6")) return;
      const myEndpoints = stun?.mappedEndpoints?.length
        ? stun.mappedEndpoints
        : this._getLocalCandidates().lanIps.map((ip) => ({ ip, port: this.udpPort }));

      if (peer.remoteUdpEndpoints.length > 0 && this.localDeviceId < peer.deviceId) {
        const sig = peer.remoteUdpEndpoints.map((e) => `${e.ip}:${e.port}`).join(",");
        if (peer.punchAttemptedForSig !== sig) {
          peer.punchAttemptedForSig = sig;
          viaLink.sendJson({
            kind: "udp_punch_req",
            endpoints: myEndpoints,
            symmetricSuspected: Boolean(stun?.symmetricSuspected),
            startInMs: 80,
          });
          void this._runUdpPunchForPeer(peer, {
            endpoints: peer.remoteUdpEndpoints,
            symmetricSuspected: peer.remoteSymmetricSuspected,
            startDelayMs: 60,
          });
        }
      } else if (myEndpoints.length > 0 && !viaLink.closed) {
        viaLink.sendJson({
          kind: "candidates_sync",
          ...this._buildHelloPayload({ stunResult: stun }),
        });
      }
    }
  }

  _sendLanDiscovery(peer) {
    if (!this.enableLanDiscovery || !this.udpSocket || peer.unpaired || this.closed) return false;
    const sharedSecret = this._getPeerSharedSecret(peer);
    if (!sharedSecret) return false;
    const hubId = peer.config.hubId || peer.deviceId;
    const { packet, nonce } = encodeLanDiscoveryQuery({
      hubId,
      peerToken: sharedSecret,
      replyPort: this.udpPort,
    });
    const nonceHex = nonce.toString("hex");
    peer.pendingDiscoveryNonces.set(nonceHex, Date.now());
    for (const [k, ts] of peer.pendingDiscoveryNonces.entries()) {
      if (Date.now() - ts > 15_000) peer.pendingDiscoveryNonces.delete(k);
    }

    const targets = this.discoveryTargets && this.discoveryTargets.length > 0
      ? this.discoveryTargets
      : this._getLocalCandidates().broadcastAddrs.map((ip) => ({
          ip,
          port: this.requestedLanDiscoveryPort || DEFAULT_LAN_DISCOVERY_PORT,
        }));

    for (const target of targets) {
      const ip = typeof target === "string" ? target : target?.ip;
      const port = typeof target === "string"
        ? this.requestedLanDiscoveryPort || DEFAULT_LAN_DISCOVERY_PORT
        : Number(target?.port) || this.requestedLanDiscoveryPort || DEFAULT_LAN_DISCOVERY_PORT;
      if (!ip || !port) continue;
      try {
        this.udpSocket.send(packet, port, ip, () => {});
      } catch {}
    }
    return true;
  }

  _handleDiscoveryPacket(msg, rinfo) {
    if (this.closed || !Buffer.isBuffer(msg) || msg.length < 5) return;
    try {
      if (msg[4] === DISCOVERY_TYPE_REQ) {
        for (const peer of this.peers.values()) {
          if (peer.unpaired) continue;
          const sharedSecret = this._getPeerSharedSecret(peer);
          if (!sharedSecret) continue;
          const verified = verifyLanDiscoveryQuery({
            packet: msg,
            hubId: this.hubId,
            peerToken: sharedSecret,
          });
          if (!verified) continue;
          const local = this._getLocalCandidates();
          const resBuf = encodeLanDiscoveryResponse({
            peerToken: sharedSecret,
            reqNonce: verified.nonce,
            deviceId: this.localDeviceId,
            hubId: this.hubId,
            directPort: this.directPort,
            directIpv6Port: this.directIpv6Port,
            lanIps: local.lanIps,
            cipher: this.cipher,
          });
          const replyPort = verified.replyPort || rinfo.port;
          const sender = this.lanDiscoverySocket || this.udpSocket;
          if (sender && rinfo.address && replyPort) {
            try { sender.send(resBuf, replyPort, rinfo.address, () => {}); } catch {}
          }
          return;
        }
        return;
      }

      if (msg[4] === DISCOVERY_TYPE_RES) {
        for (const peer of this.peers.values()) {
          if (peer.unpaired || peer.pendingDiscoveryNonces.size === 0) continue;
          const sharedSecret = this._getPeerSharedSecret(peer);
          if (!sharedSecret) continue;
          const data = decodeLanDiscoveryResponse({
            packet: msg,
            peerToken: sharedSecret,
            expectedDeviceId: peer.deviceId,
            cipher: this.cipher,
          });
          if (!data || !peer.pendingDiscoveryNonces.has(data.reqNonce)) continue;
          peer.pendingDiscoveryNonces.delete(data.reqNonce);
          const ips = Array.isArray(data.lanIps) ? data.lanIps.slice() : [];
          if (rinfo?.address && !ips.includes(rinfo.address)) {
            ips.push(rinfo.address);
          }
          const port = Number(data.directPort) || peer.config.directPort || 0;
          if (ips.length > 0 && port > 0) {
            peer.remoteLanCandidates = normalizeCandidateList(
              ips.map((ip) => ({ ip, port })),
              port
            );
            peer.config.directPort = port;
            if (!peer.activeLink) {
              this._resetReconnectBackoff(peer);
            }
            void this._probeLanCandidates(peer);
          }
          return;
        }
      }
    } catch {}
  }

  _handlePeerJsonMessage(peer, link, text) {
    if (link) {
      link.lastActivityAt = Date.now();
      link.missedHeartbeats = 0;
    }
    this._recordTraffic(peer, Buffer.byteLength(String(text || ""), "utf8"));
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    this._handlePeerParsedMessage(peer, link, msg);
  }

  _handlePeerParsedMessage(peer, link, msg) {
    if (!msg || typeof msg !== "object") return;
    if (link) {
      link.lastActivityAt = Date.now();
      link.missedHeartbeats = 0;
    }
    const kind = msg.kind;

    if (kind === "link_ping") {
      link.sendJson({ kind: "link_pong", seq: msg.seq ?? 0, ts: msg.ts ?? Date.now() });
      return;
    }

    if (kind === "link_pong") {
      if (link) {
        link.lastPongAt = Date.now();
        link.missedHeartbeats = 0;
      }
      const pending = peer.pendingHeartbeats.get(msg.seq);
      if (pending) {
        clearTimeout(pending.timer);
        peer.pendingHeartbeats.delete(msg.seq);
        const rtt = Math.max(1, Date.now() - pending.sentAt);
        pending.hbEntry.acked = true;
        peer.pingAck = Number(peer.pingAck || 0) + 1;
        if (pending.recordSample !== false) {
          this._recordRttSample(peer, pending.link || link, rtt);
          this._emitPeerState(peer);
        }
        pending.resolve(rtt);
      }
      return;
    }

    if (kind === "rpc_req" && msg.rpcId) {
      peer.rpcCount = Number(peer.rpcCount || 0) + 1;
      void this._dispatchIncomingRpc(peer, link, msg);
      return;
    }

    if (kind === "rpc_res" && msg.rpcId) {
      const pending = peer.pendingRpcs.get(msg.rpcId);
      if (!pending) return;
      peer.rpcCount = Number(peer.rpcCount || 0) + 1;
      clearTimeout(pending.timer);
      peer.pendingRpcs.delete(msg.rpcId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const err = new Error(msg.error?.message || "Remote RPC error");
        if (msg.error?.code !== undefined) err.code = msg.error.code;
        if (msg.error?.data !== undefined) err.data = msg.error.data;
        pending.reject(err);
      }
      return;
    }

    if (kind === "stream_open" && msg.streamId) {
      const stream = new PeerStream({
        streamId: msg.streamId,
        deviceId: peer.deviceId,
        meta: msg.meta || {},
        sendFrame: (subType, sid, payload) => this._sendStreamFrame(peer, subType, sid, payload),
        onDispose: (sid) => peer.streams.delete(sid),
      });
      peer.streams.set(msg.streamId, stream);
      const handler = this.streamHandlers[this.streamHandlers.length - 1];
      if (!handler && this.listenerCount("stream") === 0) {
        peer.streams.delete(msg.streamId);
        link.sendJson({ kind: "stream_open_ack", streamId: msg.streamId, ok: false, error: "No stream handler registered" });
        return;
      }
      link.sendJson({ kind: "stream_open_ack", streamId: msg.streamId, ok: true });
      this.emit("stream", stream, { deviceId: peer.deviceId, meta: msg.meta || {} });
      if (handler) {
        try { handler(stream, { deviceId: peer.deviceId, meta: msg.meta || {} }); } catch {}
      }
      return;
    }

    if (kind === "stream_open_ack" && msg.streamId) {
      const pending = peer.pendingRpcs.get(`stream:${msg.streamId}`);
      if (!pending) return;
      clearTimeout(pending.timer);
      peer.pendingRpcs.delete(`stream:${msg.streamId}`);
      if (msg.ok) pending.resolve();
      else pending.reject(new Error(msg.error || "Stream rejected"));
      return;
    }

    if (kind === "candidates_sync") {
      const lanUpdated = this._ingestRemoteCandidates(peer, msg, link.remoteAddress);
      if (lanUpdated && !peer.links.get("lan")) {
        void this._probeLanCandidates(peer);
      }
      if (!peer.links.get("lan") && !peer.links.get("ipv6") && !peer.links.get("p2p_udp")) {
        void this._triggerRendezvousUpgrades(peer, link);
      }
      return;
    }

    if (kind === "ipv6_punch_req" && this.enableIpv6) {
      if (peer.links.get("ipv6") && !peer.links.get("ipv6").closed) {
        link.sendJson({ kind: "ipv6_punch_ack", alreadyConnected: true });
        return;
      }
      void (async () => {
        const localSnap = this._getLocalCandidates();
        const localPunchPort = await probeFreeTcpPort("::");
        link.sendJson({
          kind: "ipv6_punch_ack",
          ip: localSnap.ipv6Addrs[0] || "",
          punchPort: localPunchPort,
          startInMs: 40,
        });
        if (msg.ip && msg.punchPort) {
          await this._probeIpv6Candidates(peer, {
            punchPlan: {
              localPort: localPunchPort,
              remoteIp: msg.ip,
              remotePort: Number(msg.punchPort),
              startDelayMs: Math.max(0, Number(msg.startInMs) || 40),
            },
          });
        }
      })();
      return;
    }

    if (kind === "ipv6_punch_ack" && this.enableIpv6) {
      if (msg.alreadyConnected) return;
      if (msg.ip && msg.punchPort) {
        const localPunchPort = peer.pendingIpv6PunchPort || 0;
        peer.pendingIpv6PunchPort = 0;
        void this._probeIpv6Candidates(peer, {
          punchPlan: {
            localPort: localPunchPort,
            remoteIp: msg.ip,
            remotePort: Number(msg.punchPort),
            startDelayMs: Math.max(0, Number(msg.startInMs) || 20),
          },
        });
      }
      return;
    }

    if (kind === "udp_punch_req" && this.enableUdpPunch) {
      void (async () => {
        const stun = await this._discoverStunCached();
        const myEndpoints = stun?.mappedEndpoints?.length
          ? stun.mappedEndpoints
          : this._getLocalCandidates().lanIps.map((ip) => ({ ip, port: this.udpPort }));
        link.sendJson({
          kind: "udp_punch_ack",
          endpoints: myEndpoints,
          symmetricSuspected: Boolean(stun?.symmetricSuspected),
          startInMs: 40,
        });
        await this._runUdpPunchForPeer(peer, {
          endpoints: normalizeCandidateList(msg.endpoints),
          symmetricSuspected: Boolean(msg.symmetricSuspected),
          startDelayMs: Math.max(0, Number(msg.startInMs) || 40),
        });
      })();
      return;
    }

    if (kind === "udp_punch_ack" && this.enableUdpPunch) {
      void this._runUdpPunchForPeer(peer, {
        endpoints: normalizeCandidateList(msg.endpoints),
        symmetricSuspected: Boolean(msg.symmetricSuspected),
        startDelayMs: Math.max(0, Number(msg.startInMs) || 20),
      });
    }
  }

  async _dispatchIncomingRpc(peer, link, msg) {
    const handler = this.rpcHandlers[this.rpcHandlers.length - 1];
    const replyLink = !link.closed ? link : peer.activeLink && !peer.activeLink.closed ? peer.activeLink : link;
    if (!handler) {
      replyLink.sendJson({
        kind: "rpc_res",
        rpcId: msg.rpcId,
        ok: false,
        error: { message: "No RPC handler registered", code: "NO_HANDLER" },
      });
      return;
    }
    try {
      const result = await handler(msg.payload, {
        deviceId: peer.deviceId,
        rpcId: msg.rpcId,
        tier: link.tier,
        routeMode: link.tier === "relay" ? "relay" : "direct",
      });
      const outLink = !link.closed ? link : peer.activeLink && !peer.activeLink.closed ? peer.activeLink : replyLink;
      outLink.sendJson({
        kind: "rpc_res",
        rpcId: msg.rpcId,
        ok: true,
        result,
      });
    } catch (err) {
      const outLink = !link.closed ? link : peer.activeLink && !peer.activeLink.closed ? peer.activeLink : replyLink;
      outLink.sendJson({
        kind: "rpc_res",
        rpcId: msg.rpcId,
        ok: false,
        error: {
          message: err?.message || "RPC handler error",
          ...(err?.code !== undefined ? { code: err.code } : {}),
          ...(err?.data !== undefined ? { data: err.data } : {}),
        },
      });
    }
  }

  _handlePeerBinaryMessage(peer, buf) {
    const frame = decodeBinaryStreamFrame(buf);
    if (!frame) return;
    const stream = peer.streams.get(frame.streamId);
    if (!stream) return;
    if (frame.subType === STREAM_FRAME_DATA) {
      stream._pushInboundData(frame.payload);
    } else if (frame.subType === STREAM_FRAME_END) {
      stream._pushRemoteEnd();
    } else if (frame.subType === STREAM_FRAME_ERR) {
      stream._pushRemoteError(frame.payload.toString("utf8"));
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;

    if (this.nicTimer) {
      clearInterval(this.nicTimer);
      this.nicTimer = null;
    }
    for (const timer of this.drainTimers) {
      clearTimeout(timer);
    }
    this.drainTimers.clear();

    for (const deviceId of Array.from(this.peers.keys())) {
      this.removePeer(deviceId);
    }

    for (const ws of Array.from(this.activeWsSet)) {
      try { ws.close(1001, "shutdown"); } catch {}
    }
    this.activeWsSet.clear();

    this.udpRouter?.dispose();
    this.udpRouter = null;

    const closers = [];
    if (this.directServer) {
      closers.push(new Promise((r) => this.directServer.close(r)));
      this.directServer = null;
    }
    if (this.directIpv6Server) {
      closers.push(new Promise((r) => this.directIpv6Server.close(r)));
      this.directIpv6Server = null;
    }
    if (this.udpSocket) {
      closers.push(new Promise((r) => {
        try { this.udpSocket.close(r); } catch { r(); }
      }));
      this.udpSocket = null;
    }
    if (this.lanDiscoverySocket) {
      closers.push(new Promise((r) => {
        try { this.lanDiscoverySocket.close(r); } catch { r(); }
      }));
      this.lanDiscoverySocket = null;
    }
    await Promise.allSettled(closers);
  }

  dispose() {
    return this.close();
  }
}

export function createPeerTransportManager(options = {}) {
  return new PeerTransportManager(options);
}
