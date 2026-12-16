import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isQuickTunnelMode, resolveDefaultServerName } from "../core/config.js";
import { generateRandomDeviceId, isValidDeviceId, resolveOrCreateDeviceId } from "../core/device-id.js";
import { normalizeHttpOrigin } from "../core/remote-links.js";

const DEFAULT_INVITE_TTL_MS = 10 * 60 * 1000;
const MIN_INVITE_TTL_MS = 15 * 1000;
const MAX_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_INVITES = 64;
const TEMP_TUNNEL_HOST_RE = /\.(?:trycloudflare\.com|tunnl\.gg|lhr\.life|localhost\.run)$/i;
const SHORT_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

let externalUriModule = null;
try {
  const uriModulePath = new URL("./uri.js", import.meta.url);
  if (existsSync(uriModulePath)) {
    externalUriModule = await import("./uri.js");
  }
} catch {
  externalUriModule = null;
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function sanitizeDisplayName(raw, fallback = "") {
  const clean = String(raw || "").replace(/[\r\n\t\x00-\x1f]/g, " ").trim().slice(0, 80);
  return clean || fallback;
}

function normalizePermission(raw, fallback = "readonly") {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "full" || clean === "readonly") return clean;
  return fallback;
}

function stripUrlCredentialsAndSecret(rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "ws:" && u.protocol !== "wss:") {
      return "";
    }
    if (!u.host || !u.hostname) return "";
    u.username = "";
    u.password = "";
    u.searchParams.delete("secret-key");
    u.searchParams.delete("k");
    u.hash = "";
    return u.origin;
  } catch {
    return "";
  }
}

export function httpOriginToWsUrl(rawOrigin) {
  const origin = normalizeHttpOrigin(rawOrigin) || stripUrlCredentialsAndSecret(rawOrigin);
  if (!origin) return "";
  if (origin.startsWith("https://")) return `wss://${origin.slice("https://".length)}`;
  if (origin.startsWith("http://")) return `ws://${origin.slice("http://".length)}`;
  if (origin.startsWith("wss://") || origin.startsWith("ws://")) return origin;
  return "";
}

export function wsUrlToHttpOrigin(rawWsUrl) {
  const origin = stripUrlCredentialsAndSecret(rawWsUrl);
  if (!origin) return "";
  if (origin.startsWith("wss://")) return `https://${origin.slice("wss://".length)}`;
  if (origin.startsWith("ws://")) return `http://${origin.slice("ws://".length)}`;
  if (origin.startsWith("https://") || origin.startsWith("http://")) return origin;
  return "";
}

export function detectTunnelInfo({ config = null, publicMcpUrl = "", tunnelMode = "", quickTunnel = null } = {}) {
  const rawPublic = String(publicMcpUrl || config?.state?.publicMcpUrl || "").trim();
  const publicOrigin = normalizeHttpOrigin(rawPublic) || stripUrlCredentialsAndSecret(rawPublic);
  const effectiveMode = String(tunnelMode || config?.state?.tunnelMode || "").trim().toLowerCase();
  const explicitQuick = typeof quickTunnel === "boolean" ? quickTunnel : Boolean(config?.state?.quickTunnel);

  let hostMatchesTemp = false;
  if (publicOrigin) {
    try {
      const host = new URL(publicOrigin).hostname.toLowerCase();
      hostMatchesTemp = TEMP_TUNNEL_HOST_RE.test(host);
    } catch {}
  }

  const hasPublicTunnel = Boolean(publicOrigin);
  const isTemporaryTunnel = hasPublicTunnel && (explicitQuick || isQuickTunnelMode(effectiveMode) || hostMatchesTemp);
  const tunnelKind = !hasPublicTunnel ? "local" : isTemporaryTunnel ? "temporary" : "fixed";

  return {
    hasPublicTunnel,
    publicHttpUrl: publicOrigin,
    publicWsUrl: httpOriginToWsUrl(publicOrigin),
    isTemporaryTunnel,
    tunnelKind,
  };
}

function isPrivateLanIpv4(ip) {
  const parts = String(ip || "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

function isLinkLocalIpv4(ip) {
  return /^169\.254\./.test(String(ip || ""));
}

function isExcludedTunnelOrReservedIpv4(ip) {
  const parts = String(ip || "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (parts[0] === 0 || parts[0] === 127 || parts[0] >= 224) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true;
  return false;
}

function isVirtualBridgeInterfaceName(name) {
  return /(?:vethernet|wsl|hyper-v|default switch|docker|br-|virbr|vmnet|vboxnet|clash|mihomo|sing-box|nekobox|flclash|meta\b|tun\d*|utun)/i.test(
    String(name || "")
  );
}

function isGlobalUnicastIpv6(rawIp) {
  const clean = String(rawIp || "").split("%")[0].trim().toLowerCase();
  if (!clean || clean === "::1" || clean === "::") return false;
  if (clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("ff")) {
    return false;
  }
  return /^[23][0-9a-f]{0,3}:/i.test(clean);
}

export function normalizeEndpointAddress(raw, defaultPort = 0, kind = "ipv4") {
  let clean = String(raw || "").trim();
  if (!clean) return "";
  if (/^(?:https?|wss?):\/\//i.test(clean)) {
    try {
      const u = new URL(clean);
      clean = u.port ? `${u.hostname}:${u.port}` : u.hostname;
    } catch {
      return "";
    }
  }
  if (kind === "ipv6") {
    clean = clean.split("%")[0];
    if (clean.startsWith("[")) {
      const m = clean.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (!m) return "";
      const host = m[1];
      const port = m[2] ? Number(m[2]) : Number(defaultPort || 0);
      return port > 0 && port <= 65535 ? `[${host}]:${port}` : `[${host}]`;
    }
    const port = Number(defaultPort || 0);
    return port > 0 && port <= 65535 ? `[${clean}]:${port}` : `[${clean}]`;
  }
  const m = clean.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?$/);
  if (!m) return "";
  const ip = m[1];
  const port = m[2] ? Number(m[2]) : Number(defaultPort || 0);
  return port > 0 && port <= 65535 ? `${ip}:${port}` : ip;
}

let cachedDefaultNicMap = { at: 0, map: null };

export function collectLocalNetworkCandidates({ port = 0, interfacesFn = os.networkInterfaces } = {}) {
  let map = {};
  try {
    if (interfacesFn === os.networkInterfaces) {
      const now = Date.now();
      if (cachedDefaultNicMap.map && now - cachedDefaultNicMap.at < 2000) {
        map = cachedDefaultNicMap.map;
      } else {
        map = os.networkInterfaces() || {};
        cachedDefaultNicMap = { at: now, map };
      }
    } else {
      map = interfacesFn() || {};
    }
  } catch {
    map = {};
  }

  const rfc1918PrimaryIpv4 = [];
  const rfc1918VirtualIpv4 = [];
  const otherIpv4 = [];
  const globalIpv6 = [];
  const lanBroadcasts = [];
  const seen4 = new Set();
  const seen6 = new Set();
  const seenBroadcast = new Set();

  for (const [ifaceName, entries] of Object.entries(map)) {
    if (!Array.isArray(entries)) continue;
    const virtualIface = isVirtualBridgeInterfaceName(ifaceName);
    for (const entry of entries) {
      if (!entry || entry.internal || !entry.address) continue;
      const fam = entry.family === 4 || entry.family === "IPv4" ? "IPv4" : entry.family === 6 || entry.family === "IPv6" ? "IPv6" : "";
      if (fam === "IPv4") {
        const ip = String(entry.address).trim();
        if (!ip || isLinkLocalIpv4(ip) || isExcludedTunnelOrReservedIpv4(ip)) continue;
        const formatted = normalizeEndpointAddress(ip, port, "ipv4");
        if (formatted && !seen4.has(formatted)) {
          seen4.add(formatted);
          if (isPrivateLanIpv4(ip)) {
            if (virtualIface) rfc1918VirtualIpv4.push(formatted);
            else rfc1918PrimaryIpv4.push(formatted);
          } else {
            otherIpv4.push(formatted);
          }
        }
        if (entry.netmask && !virtualIface) {
          const bcast = computeIpv4Broadcast(ip, entry.netmask);
          if (bcast && !seenBroadcast.has(bcast)) {
            seenBroadcast.add(bcast);
            lanBroadcasts.push(bcast);
          }
        }
      } else if (fam === "IPv6") {
        const ip = String(entry.address).split("%")[0].trim();
        if (!isGlobalUnicastIpv6(ip)) continue;
        const formatted = normalizeEndpointAddress(ip, port, "ipv6");
        if (formatted && !seen6.has(formatted)) {
          seen6.add(formatted);
          globalIpv6.push(formatted);
        }
      }
    }
  }

  return {
    lanAddresses: [...rfc1918PrimaryIpv4, ...rfc1918VirtualIpv4, ...otherIpv4].slice(0, 12),
    ipv6Addresses: globalIpv6.slice(0, 8),
    lanBroadcasts,
  };
}

function computeIpv4Broadcast(ip, netmask) {
  const ipParts = String(ip || "").split(".").map(Number);
  const maskParts = String(netmask || "").split(".").map(Number);
  if (
    ipParts.length !== 4 ||
    maskParts.length !== 4 ||
    ipParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255) ||
    maskParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return "";
  }
  const out = [];
  for (let i = 0; i < 4; i += 1) {
    out.push((ipParts[i] | (~maskParts[i] & 0xff)) & 0xff);
  }
  const bcast = out.join(".");
  if (bcast === "127.255.255.255" || bcast === "0.0.0.0") return "";
  return bcast;
}

export function normalizeEndpoints(rawEndpoints = {}, fallbackPort = 0) {
  const port = Number(rawEndpoints?.port || fallbackPort || 0) || 0;
  const directPort = Number(rawEndpoints?.directPort || 0) || 0;
  const directIpv6Port = Number(rawEndpoints?.directIpv6Port || 0) || 0;
  const publicWsUrl = httpOriginToWsUrl(rawEndpoints?.publicWsUrl || rawEndpoints?.publicHttpUrl || rawEndpoints?.publicUrl || "");
  const publicHttpUrl = wsUrlToHttpOrigin(publicWsUrl) || normalizeHttpOrigin(rawEndpoints?.publicHttpUrl || rawEndpoints?.publicUrl || "");
  const rawLan = Array.isArray(rawEndpoints?.lanAddresses) ? rawEndpoints.lanAddresses : [];
  const rawV6 = Array.isArray(rawEndpoints?.ipv6Addresses) ? rawEndpoints.ipv6Addresses : [];
  const rawDirectLan = Array.isArray(rawEndpoints?.directLanAddresses) ? rawEndpoints.directLanAddresses : [];
  const rawDirectV6 = Array.isArray(rawEndpoints?.directIpv6Addresses) ? rawEndpoints.directIpv6Addresses : [];
  const lanAddresses = Array.from(
    new Set(rawLan.map((item) => normalizeEndpointAddress(item, port, "ipv4")).filter(Boolean))
  ).slice(0, 12);
  const ipv6Addresses = Array.from(
    new Set(rawV6.map((item) => normalizeEndpointAddress(item, port, "ipv6")).filter(Boolean))
  ).slice(0, 8);
  const directLanAddresses = Array.from(
    new Set(rawDirectLan.map((item) => normalizeEndpointAddress(item, directPort, "ipv4")).filter(Boolean))
  ).slice(0, 12);
  const directIpv6Addresses = Array.from(
    new Set(rawDirectV6.map((item) => normalizeEndpointAddress(item, directIpv6Port, "ipv6")).filter(Boolean))
  ).slice(0, 8);
  return {
    publicWsUrl,
    ...(publicHttpUrl ? { publicHttpUrl } : {}),
    lanAddresses,
    ipv6Addresses,
    ...(directPort > 0 ? { directPort } : {}),
    ...(directIpv6Port > 0 ? { directIpv6Port } : {}),
    ...(directLanAddresses.length > 0 ? { directLanAddresses } : {}),
    ...(directIpv6Addresses.length > 0 ? { directIpv6Addresses } : {}),
  };
}

function buildFallbackPairingUri(payload) {
  const params = new URLSearchParams();
  params.set("v", "1");
  params.set("hubId", String(payload.hubId || ""));
  if (payload.name) params.set("name", String(payload.name));
  if (payload.platform) params.set("platform", String(payload.platform));
  if (payload.port) params.set("port", String(payload.port));
  if (payload.publicWsUrl) params.set("publicWsUrl", String(payload.publicWsUrl));
  if (Array.isArray(payload.lanAddresses) && payload.lanAddresses.length > 0) {
    params.set("lan", payload.lanAddresses.join(","));
  }
  if (Array.isArray(payload.ipv6Addresses) && payload.ipv6Addresses.length > 0) {
    params.set("ipv6", payload.ipv6Addresses.join(","));
  }
  params.set("token", String(payload.token || ""));
  if (payload.expiresAt) params.set("exp", String(payload.expiresAt));
  params.set("temp", payload.isTemporaryTunnel ? "1" : "0");
  return `localmcp://join?${params.toString()}`;
}

function parseFallbackPairingUri(rawInput) {
  const clean = String(rawInput || "").trim();
  if (!clean || /[\r\n]/.test(clean)) {
    throw new Error("Invalid pairing string: must be a single non-empty line.");
  }

  if (clean.startsWith("LMCP1:")) {
    const b64 = clean.slice("LMCP1:".length).trim();
    const decoded = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
    return normalizeParsedPairingPayload(decoded);
  }

  if (/^localmcp:\/\//i.test(clean)) {
    const u = new URL(clean);
    if (u.hostname.toLowerCase() !== "join" && u.pathname.replace(/^\/+/, "").toLowerCase() !== "join") {
      throw new Error("Unsupported localmcp URI action.");
    }
    const p = u.searchParams;
    const port = Number(p.get("port") || 0) || 0;
    const rawLan = (p.get("lan") || p.get("lanAddresses") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const rawV6 = (p.get("ipv6") || p.get("ipv6Addresses") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const rawPublic = p.get("publicWsUrl") || p.get("publicUrl") || p.get("public") || "";
    const tempRaw = String(p.get("temp") ?? p.get("isTemporaryTunnel") ?? "0").trim().toLowerCase();
    return normalizeParsedPairingPayload({
      v: Number(p.get("v") || 1) || 1,
      hubId: p.get("hubId") || p.get("deviceId") || "",
      name: p.get("name") || p.get("displayName") || "",
      platform: p.get("platform") || "",
      port,
      publicWsUrl: rawPublic,
      lanAddresses: rawLan,
      ipv6Addresses: rawV6,
      token: p.get("token") || p.get("inviteToken") || p.get("ticket") || "",
      expiresAt: Number(p.get("exp") || p.get("expiresAt") || 0) || 0,
      isTemporaryTunnel: tempRaw === "1" || tempRaw === "true",
    });
  }

  if (/^[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(clean)) {
    return {
      kind: "short-code",
      shortCode: clean.toUpperCase(),
      hubId: "",
      name: "",
      platform: "",
      port: 0,
      endpoints: { publicWsUrl: "", lanAddresses: [], ipv6Addresses: [] },
      token: "",
      expiresAt: 0,
      isTemporaryTunnel: false,
    };
  }

  throw new Error("Unsupported pairing URI or pairing code format.");
}

function normalizeParsedPairingPayload(raw) {
  const hubId = String(raw?.hubId || raw?.deviceId || "").trim();
  const token = String(raw?.token || raw?.inviteToken || raw?.ticket || "").trim();
  if (!hubId || !token) {
    throw new Error("Pairing payload missing hubId or pairing token.");
  }
  const port = Number(raw?.port || 0) || 0;
  const endpoints = normalizeEndpoints(
    {
      port,
      publicWsUrl: raw?.publicWsUrl || raw?.publicUrl || "",
      publicHttpUrl: raw?.publicHttpUrl || "",
      lanAddresses: Array.isArray(raw?.lanAddresses) ? raw.lanAddresses : [],
      ipv6Addresses: Array.isArray(raw?.ipv6Addresses) ? raw.ipv6Addresses : [],
    },
    port
  );
  return {
    kind: "uri",
    v: Number(raw?.v || 1) || 1,
    hubId,
    name: sanitizeDisplayName(raw?.name || raw?.displayName || "", hubId),
    platform: String(raw?.platform || "").trim(),
    port,
    endpoints,
    token,
    expiresAt: Number(raw?.expiresAt || raw?.exp || 0) || 0,
    isTemporaryTunnel: Boolean(raw?.isTemporaryTunnel),
  };
}

export function buildPairingUri(payload) {
  const fn =
    externalUriModule?.buildPairingUri ||
    externalUriModule?.formatPairingUri ||
    externalUriModule?.encodePairingUri ||
    externalUriModule?.createPairingUri;
  if (typeof fn === "function") {
    try {
      const candidate = String(fn(payload) || "").trim();
      if (candidate.startsWith("localmcp://") && !/[\r\n]/.test(candidate)) {
        const parsed = parseFallbackPairingUri(candidate);
        if (parsed.hubId && parsed.token && parsed.isTemporaryTunnel === Boolean(payload.isTemporaryTunnel)) {
          return candidate;
        }
      }
    } catch {}
  }
  return buildFallbackPairingUri(payload);
}

export function parsePairingUri(rawInput) {
  const clean = String(rawInput || "").trim();
  const fn =
    externalUriModule?.parsePairingUri ||
    externalUriModule?.decodePairingUri;
  if (typeof fn === "function" && /^localmcp:\/\//i.test(clean)) {
    try {
      const parsed = fn(clean);
      if (parsed && typeof parsed === "object" && (parsed.hubId || parsed.deviceId) && (parsed.token || parsed.inviteToken)) {
        return normalizeParsedPairingPayload(parsed);
      }
    } catch {}
  }
  return parseFallbackPairingUri(clean);
}

function encodePairingCode(payload) {
  const compact = {
    v: 1,
    hubId: payload.hubId,
    name: payload.name,
    platform: payload.platform,
    ...(payload.port ? { port: payload.port } : {}),
    ...(payload.publicWsUrl ? { publicWsUrl: payload.publicWsUrl } : {}),
    ...(payload.lanAddresses?.length ? { lanAddresses: payload.lanAddresses } : {}),
    ...(payload.ipv6Addresses?.length ? { ipv6Addresses: payload.ipv6Addresses } : {}),
    token: payload.token,
    ...(payload.expiresAt ? { exp: payload.expiresAt } : {}),
    ...(payload.isTemporaryTunnel ? { isTemporaryTunnel: true } : {}),
  };
  return `LMCP1:${Buffer.from(JSON.stringify(compact), "utf8").toString("base64url")}`;
}

function generateShortCode() {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += SHORT_CODE_ALPHABET[bytes[i] % SHORT_CODE_ALPHABET.length];
    if (i === 3) out += "-";
  }
  return out;
}

function writeJsonAtomic(targetPath, data) {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, targetPath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function generatePeerToken() {
  return `lmcp_pt_${randomBytes(24).toString("base64url")}`;
}

export function generateInviteToken() {
  return `lmcp_inv_${randomBytes(24).toString("base64url")}`;
}

export function createPeerStore({
  config = null,
  stateDir = "",
  artifactDir = "",
  filePath = "",
  allowMemoryFallback = false,
  hubId: explicitHubId = "",
  displayName: explicitDisplayName = "",
  platform = config?.state?.platform || process.platform,
  hostname = os.hostname(),
  interfacesFn = os.networkInterfaces,
  getDirectEndpoints = null,
} = {}) {
  const resolvedArtifactDir = artifactDir || stateDir || config?.state?.artifactDir || "";
  const inMemoryOnly = !filePath && !resolvedArtifactDir;
  if (inMemoryOnly && !allowMemoryFallback) {
    throw new Error("PeerStore requires config, stateDir, artifactDir, or filePath.");
  }
  const storePath = inMemoryOnly
    ? ""
    : filePath
      ? path.resolve(filePath)
      : path.join(path.resolve(resolvedArtifactDir), "peers.json");

  let lastStatKey = "";
  let storeData = null;
  let lastSeenWriteAt = 0;
  let directEndpointsProvider = typeof getDirectEndpoints === "function" ? getDirectEndpoints : null;
  const changeListeners = new Set();

  function emitChange(event = {}) {
    for (const fn of changeListeners) {
      try {
        fn(event);
      } catch {}
    }
  }

  function onChange(listener) {
    if (typeof listener !== "function") return () => {};
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  }

  function setDirectEndpointsProvider(fn) {
    directEndpointsProvider = typeof fn === "function" ? fn : null;
  }

  function hashWithSalt(salt, kind, rawToken) {
    const clean = String(rawToken || "").trim();
    if (!clean) return "";
    return createHmac("sha256", String(salt || ""))
      .update(`localmcp-${kind}-v1:${clean}`)
      .digest("hex");
  }

  function resolveDefaultDisplayName() {
    if (explicitDisplayName) return sanitizeDisplayName(explicitDisplayName);
    if (config?.state?.serverName) return sanitizeDisplayName(config.state.serverName);
    return sanitizeDisplayName(resolveDefaultServerName(platform));
  }

  function resolveDefaultHubId(existingHubId = "") {
    if (explicitHubId) return String(explicitHubId).trim();
    if (config?.state?.deviceId) return String(config.state.deviceId).trim();
    if (existingHubId && isValidDeviceId(existingHubId)) return existingHubId;
    if (existingHubId) return existingHubId;
    if (!inMemoryOnly && storePath) {
      const baseDir = path.dirname(storePath);
      if (config?.state?.artifactDir && path.resolve(config.state.artifactDir) === path.resolve(baseDir)) {
        return resolveOrCreateDeviceId({
          artifactDir: baseDir,
          platform,
          instanceId: config?.state?.instanceId || "",
        }).deviceId;
      }
    }
    return generateRandomDeviceId(platform);
  }

  function normalizeStoredPeer(raw) {
    if (!raw || typeof raw !== "object") return null;
    const deviceId = String(raw.deviceId || "").trim();
    if (!deviceId) return null;
    const nowIso = new Date().toISOString();
    return {
      deviceId,
      alias: sanitizeDisplayName(raw.alias || raw.name || raw.hostname || deviceId, deviceId),
      hostname: sanitizeDisplayName(raw.hostname || "", ""),
      platform: String(raw.platform || "linux").trim().slice(0, 24) || "linux",
      role: String(raw.role || "peer").trim().slice(0, 24) || "peer",
      permission: normalizePermission(raw.permission, "readonly"),
      peerTokenHash: String(raw.peerTokenHash || "").trim(),
      outboundToken: String(raw.outboundToken || "").trim(),
      endpoints: normalizeEndpoints(raw.endpoints || {}),
      pairedAt: String(raw.pairedAt || nowIso),
      lastSeenAt: String(raw.lastSeenAt || raw.pairedAt || nowIso),
    };
  }

  function prunePendingInvites(list = [], now = Date.now()) {
    const valid = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== "object" || !item.tokenHash) continue;
      if (item.usedAt) continue;
      if (Number(item.expiresAt || 0) <= now) continue;
      valid.push({
        inviteId: String(item.inviteId || `inv_${randomBytes(6).toString("hex")}`),
        tokenHash: String(item.tokenHash),
        shortCodeHash: String(item.shortCodeHash || ""),
        permission: normalizePermission(item.permission, "full"),
        createdAt: Number(item.createdAt || now),
        expiresAt: Number(item.expiresAt),
        usedAt: null,
      });
    }
    return valid.slice(-MAX_PENDING_INVITES);
  }

  function createEmptyStore(existing = null) {
    const hubId = resolveDefaultHubId(existing?.hubId || "");
    const displayNameCustomized = Boolean(existing?.displayNameCustomized);
    const displayName = displayNameCustomized
      ? sanitizeDisplayName(existing?.displayName || "", resolveDefaultDisplayName())
      : resolveDefaultDisplayName();
    return {
      version: 1,
      hubId,
      displayName,
      displayNameCustomized,
      hostname: sanitizeDisplayName(existing?.hostname || hostname || "", "localhost"),
      platform: String(platform || existing?.platform || process.platform),
      tokenSalt: String(existing?.tokenSalt || "") || randomBytes(16).toString("hex"),
      peers: Array.isArray(existing?.peers)
        ? existing.peers.map(normalizeStoredPeer).filter(Boolean)
        : [],
      pendingInvites: prunePendingInvites(existing?.pendingInvites),
    };
  }

  function saveStore(data = storeData) {
    if (!data) return;
    data.pendingInvites = prunePendingInvites(data.pendingInvites);
    if (inMemoryOnly || !storePath) return;
    writeJsonAtomic(storePath, data);
    try {
      const st = statSync(storePath);
      lastStatKey = `${st.mtimeMs}:${st.size}`;
    } catch {}
  }

  function loadStore({ force = false } = {}) {
    if (inMemoryOnly || !storePath) {
      if (!storeData || force) {
        storeData = createEmptyStore(storeData);
      }
      return storeData;
    }
    if (storeData && !force && existsSync(storePath)) {
      try {
        const st = statSync(storePath);
        const key = `${st.mtimeMs}:${st.size}`;
        if (key === lastStatKey) {
          if (!storeData.displayNameCustomized && config?.state?.serverName) {
            storeData.displayName = sanitizeDisplayName(config.state.serverName, storeData.displayName);
          }
          if (config?.state?.deviceId && !explicitHubId) {
            storeData.hubId = String(config.state.deviceId).trim();
          }
          return storeData;
        }
      } catch {}
    }

    let parsed = null;
    let fileExists = false;
    if (existsSync(storePath)) {
      fileExists = true;
      try {
        parsed = JSON.parse(readFileSync(storePath, "utf8").replace(/^\uFEFF/, ""));
      } catch {
        parsed = null;
      }
    }

    const next = createEmptyStore(parsed);
    storeData = next;

    if (!fileExists) {
      saveStore(storeData);
    } else {
      try {
        const st = statSync(storePath);
        lastStatKey = `${st.mtimeMs}:${st.size}`;
      } catch {}
    }
    return storeData;
  }

  loadStore({ force: true });

  function getSelfEndpoints() {
    const port = Number(config?.state?.port || 0) || 0;
    const tunnel = detectTunnelInfo({ config });
    const net = collectLocalNetworkCandidates({ port, interfacesFn });
    let direct = null;
    if (directEndpointsProvider) {
      try {
        direct = directEndpointsProvider() || null;
      } catch {}
    }
    const directPort = Number(direct?.directPort || 0) || 0;
    const directIpv6Port = Number(direct?.directIpv6Port || 0) || 0;
    const directLanAddresses =
      directPort > 0
        ? Array.isArray(direct?.lanCandidates) && direct.lanCandidates.length > 0
          ? direct.lanCandidates
              .map((c) => normalizeEndpointAddress(c?.ip ? `${c.ip}:${c.port || directPort}` : c, directPort, "ipv4"))
              .filter(Boolean)
          : collectLocalNetworkCandidates({ port: directPort, interfacesFn }).lanAddresses
        : [];
    const directIpv6Addresses =
      directIpv6Port > 0
        ? Array.isArray(direct?.ipv6Candidates) && direct.ipv6Candidates.length > 0
          ? direct.ipv6Candidates
              .map((c) => normalizeEndpointAddress(c?.ip ? `[${c.ip}]:${c.port || directIpv6Port}` : c, directIpv6Port, "ipv6"))
              .filter(Boolean)
          : collectLocalNetworkCandidates({ port: directIpv6Port, interfacesFn }).ipv6Addresses
        : [];
    return {
      tunnel,
      port,
      directPort,
      directIpv6Port,
      lanBroadcasts: net.lanBroadcasts,
      endpoints: {
        publicWsUrl: tunnel.publicWsUrl,
        ...(tunnel.publicHttpUrl ? { publicHttpUrl: tunnel.publicHttpUrl } : {}),
        lanAddresses: net.lanAddresses,
        ipv6Addresses: net.ipv6Addresses,
        ...(directPort > 0 ? { directPort } : {}),
        ...(directIpv6Port > 0 ? { directIpv6Port } : {}),
        ...(directLanAddresses.length > 0 ? { directLanAddresses } : {}),
        ...(directIpv6Addresses.length > 0 ? { directIpv6Addresses } : {}),
      },
    };
  }

  function getSelfInfo() {
    const data = loadStore();
    const { tunnel, port, endpoints } = getSelfEndpoints();
    return {
      hubId: data.hubId,
      deviceId: data.hubId,
      displayName: data.displayName,
      displayNameCustomized: Boolean(data.displayNameCustomized),
      hostname: data.hostname,
      platform: data.platform,
      port,
      version: String(config?.state?.version || ""),
      connectionMode: String(config?.state?.connectionMode || (tunnel.hasPublicTunnel ? "tunnel" : "local")),
      tunnelKind: tunnel.tunnelKind,
      isTemporaryTunnel: tunnel.isTemporaryTunnel,
      endpoints,
    };
  }

  function setLocalDeviceName(rawName) {
    const data = loadStore();
    const clean = sanitizeDisplayName(rawName, "");
    if (!clean) {
      throw new Error("Device display name must not be empty.");
    }
    data.displayName = clean;
    data.displayNameCustomized = true;
    saveStore(data);
    emitChange({ action: "self_name", deviceId: data.hubId });
    return getSelfInfo();
  }

  function sanitizePeerForUi(peer, presenceMap = null) {
    if (!peer) return null;
    const presence = presenceMap && typeof presenceMap.get === "function" ? presenceMap.get(peer.deviceId) : null;
    return {
      deviceId: peer.deviceId,
      alias: peer.alias,
      hostname: peer.hostname,
      platform: peer.platform,
      role: peer.role,
      permission: peer.permission,
      endpoints: {
        publicWsUrl: peer.endpoints?.publicWsUrl || "",
        ...(peer.endpoints?.publicHttpUrl ? { publicHttpUrl: peer.endpoints.publicHttpUrl } : {}),
        lanAddresses: Array.isArray(peer.endpoints?.lanAddresses) ? [...peer.endpoints.lanAddresses] : [],
        ipv6Addresses: Array.isArray(peer.endpoints?.ipv6Addresses) ? [...peer.endpoints.ipv6Addresses] : [],
        ...(Number(peer.endpoints?.directPort) > 0 ? { directPort: Number(peer.endpoints.directPort) } : {}),
        ...(Number(peer.endpoints?.directIpv6Port) > 0 ? { directIpv6Port: Number(peer.endpoints.directIpv6Port) } : {}),
        ...(Array.isArray(peer.endpoints?.directLanAddresses) && peer.endpoints.directLanAddresses.length > 0
          ? { directLanAddresses: [...peer.endpoints.directLanAddresses] }
          : {}),
        ...(Array.isArray(peer.endpoints?.directIpv6Addresses) && peer.endpoints.directIpv6Addresses.length > 0
          ? { directIpv6Addresses: [...peer.endpoints.directIpv6Addresses] }
          : {}),
      },
      pairedAt: peer.pairedAt,
      lastSeenAt: peer.lastSeenAt,
      online: Boolean(presence?.online),
      directLan: Boolean(presence?.directLan),
      ...(presence?.transportMode ? { transportMode: String(presence.transportMode) } : {}),
      ...(presence?.tier ? { tier: String(presence.tier) } : {}),
      ...(typeof presence?.rttMs === "number" ? { rttMs: presence.rttMs } : {}),
      ...(typeof presence?.jitterMs === "number" ? { jitterMs: presence.jitterMs } : {}),
      ...(typeof presence?.bandwidthBps === "number" ? { bandwidthBps: presence.bandwidthBps } : {}),
      ...(typeof presence?.rpcCount === "number" ? { rpcCount: presence.rpcCount } : {}),
      ...(presence?.remoteAddress ? { remoteAddress: String(presence.remoteAddress) } : {}),
      ...(presence?.localAddress ? { localAddress: String(presence.localAddress) } : {}),
      ...(typeof presence?.connectedAt === "number" ? { connectedAt: presence.connectedAt } : {}),
      ...(typeof presence?.packetLossPct === "number" ? { packetLossPct: presence.packetLossPct } : {}),
      ...(presence?.version ? { version: String(presence.version) } : {}),
      ...(presence?.arch ? { arch: String(presence.arch) } : {}),
      ...(presence?.osLabel ? { osLabel: String(presence.osLabel) } : {}),
      hasOutboundToken: Boolean(peer.outboundToken),
      hasInboundAuth: Boolean(peer.peerTokenHash),
    };
  }

  function listPeers({ sanitize = true, presenceMap = null } = {}) {
    const data = loadStore();
    return data.peers.map((p) => (sanitize ? sanitizePeerForUi(p, presenceMap) : { ...p }));
  }

  function getPeer(deviceId, { sanitize = true } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) return null;
    const data = loadStore();
    const found = data.peers.find((p) => p.deviceId === id);
    if (!found) return null;
    return sanitize ? sanitizePeerForUi(found) : { ...found };
  }

  function getPeerCredentials(deviceId) {
    const id = String(deviceId || "").trim();
    if (!id) return null;
    const data = loadStore();
    const found = data.peers.find((p) => p.deviceId === id);
    if (!found) return null;
    return {
      deviceId: found.deviceId,
      alias: found.alias,
      permission: found.permission,
      outboundToken: found.outboundToken || "",
      hasInboundAuth: Boolean(found.peerTokenHash),
      endpoints: { ...found.endpoints },
    };
  }

  function upsertPeer({
    deviceId,
    alias = "",
    hostname: peerHostname = "",
    platform: peerPlatform = "linux",
    role = "peer",
    permission = "readonly",
    peerToken = "",
    peerTokenHash = "",
    outboundToken = "",
    endpoints = {},
  }) {
    const data = loadStore();
    const cleanId = String(deviceId || "").trim();
    if (!cleanId) throw new Error("deviceId is required.");
    if (cleanId === data.hubId) throw new Error("Cannot pair a device with itself.");

    const existingIdx = data.peers.findIndex((p) => p.deviceId === cleanId);
    const prev = existingIdx >= 0 ? data.peers[existingIdx] : null;
    const nowIso = new Date().toISOString();

    const nextHash = peerToken
      ? hashWithSalt(data.tokenSalt, "peer", peerToken)
      : peerTokenHash || prev?.peerTokenHash || "";

    const mergedEndpoints = normalizeEndpoints(
      {
        publicWsUrl: endpoints?.publicWsUrl ?? prev?.endpoints?.publicWsUrl ?? "",
        publicHttpUrl: endpoints?.publicHttpUrl ?? prev?.endpoints?.publicHttpUrl ?? "",
        lanAddresses: endpoints?.lanAddresses ?? prev?.endpoints?.lanAddresses ?? [],
        ipv6Addresses: endpoints?.ipv6Addresses ?? prev?.endpoints?.ipv6Addresses ?? [],
        directPort: endpoints?.directPort ?? prev?.endpoints?.directPort ?? 0,
        directIpv6Port: endpoints?.directIpv6Port ?? prev?.endpoints?.directIpv6Port ?? 0,
        directLanAddresses: endpoints?.directLanAddresses ?? prev?.endpoints?.directLanAddresses ?? [],
        directIpv6Addresses: endpoints?.directIpv6Addresses ?? prev?.endpoints?.directIpv6Addresses ?? [],
      },
      endpoints?.port || 0
    );

    const record = {
      deviceId: cleanId,
      alias: sanitizeDisplayName(alias || prev?.alias || peerHostname || cleanId, cleanId),
      hostname: sanitizeDisplayName(peerHostname || prev?.hostname || "", ""),
      platform: String(peerPlatform || prev?.platform || "linux").trim().slice(0, 24) || "linux",
      role: String(role || prev?.role || "peer").trim().slice(0, 24) || "peer",
      permission: normalizePermission(permission, prev?.permission || "readonly"),
      peerTokenHash: nextHash,
      outboundToken: String(outboundToken || prev?.outboundToken || "").trim(),
      endpoints: mergedEndpoints,
      pairedAt: prev?.pairedAt || nowIso,
      lastSeenAt: nowIso,
    };

    if (existingIdx >= 0) {
      data.peers[existingIdx] = record;
    } else {
      data.peers.push(record);
    }
    saveStore(data);
    const sanitized = sanitizePeerForUi(record);
    emitChange({ action: "upsert", deviceId: cleanId, peer: sanitized });
    return sanitized;
  }

  function updatePeer(deviceId, patch = {}) {
    const data = loadStore();
    const cleanId = String(deviceId || "").trim();
    const idx = data.peers.findIndex((p) => p.deviceId === cleanId);
    if (idx < 0) return null;
    const current = data.peers[idx];

    if (patch.permission !== undefined) {
      const perm = String(patch.permission || "").trim().toLowerCase();
      if (perm !== "full" && perm !== "readonly") {
        throw new Error("permission must be 'full' or 'readonly'.");
      }
      current.permission = perm;
    }
    if (patch.alias !== undefined || patch.name !== undefined) {
      const nextAlias = sanitizeDisplayName(patch.alias ?? patch.name, "");
      if (!nextAlias) throw new Error("alias must not be empty.");
      current.alias = nextAlias;
    }
    if (patch.endpoints && typeof patch.endpoints === "object") {
      current.endpoints = normalizeEndpoints({
        ...current.endpoints,
        ...patch.endpoints,
      });
    }
    if (patch.outboundToken !== undefined) {
      current.outboundToken = String(patch.outboundToken || "").trim();
    }
    if (patch.lastSeenAt) {
      current.lastSeenAt = String(patch.lastSeenAt);
    }
    saveStore(data);
    const sanitized = sanitizePeerForUi(current);
    emitChange({ action: "update", deviceId: cleanId, peer: sanitized });
    return sanitized;
  }

  function removePeer(deviceId) {
    const data = loadStore();
    const cleanId = String(deviceId || "").trim();
    const idx = data.peers.findIndex((p) => p.deviceId === cleanId);
    if (idx < 0) return false;
    data.peers.splice(idx, 1);
    saveStore(data);
    emitChange({ action: "remove", deviceId: cleanId });
    return true;
  }

  function verifyPeerToken(rawToken) {
    const clean = String(rawToken || "").trim();
    if (!clean || !clean.startsWith("lmcp_pt_")) return null;
    const data = loadStore();
    if (!Array.isArray(data.peers) || data.peers.length === 0) return null;
    const candidateHash = hashWithSalt(data.tokenSalt, "peer", clean);
    let matched = null;
    for (const peer of data.peers) {
      if (!peer.peerTokenHash) continue;
      if (safeEqual(candidateHash, peer.peerTokenHash)) {
        matched = peer;
      }
    }
    if (!matched) return null;
    const nowMs = Date.now();
    matched.lastSeenAt = new Date(nowMs).toISOString();
    if (nowMs - lastSeenWriteAt > 30_000) {
      lastSeenWriteAt = nowMs;
      try { saveStore(data); } catch {}
    }
    return {
      valid: true,
      deviceId: matched.deviceId,
      alias: matched.alias,
      platform: matched.platform,
      permission: matched.permission,
      peer: sanitizePeerForUi(matched),
    };
  }

  function createPairingInvite({ ttlMs = DEFAULT_INVITE_TTL_MS, permission = "full" } = {}) {
    const data = loadStore();
    const now = Date.now();
    const clampedTtl = Math.max(MIN_INVITE_TTL_MS, Math.min(MAX_INVITE_TTL_MS, Number(ttlMs) || DEFAULT_INVITE_TTL_MS));
    const expiresAt = now + clampedTtl;
    const perm = normalizePermission(permission, "full");
    const inviteId = `inv_${randomBytes(8).toString("hex")}`;
    const inviteToken = generateInviteToken();
    const shortCode = generateShortCode();

    data.pendingInvites = prunePendingInvites(data.pendingInvites, now);
    data.pendingInvites.push({
      inviteId,
      tokenHash: hashWithSalt(data.tokenSalt, "invite", inviteToken),
      shortCodeHash: hashWithSalt(data.tokenSalt, "shortcode", shortCode),
      permission: perm,
      createdAt: now,
      expiresAt,
      usedAt: null,
    });
    saveStore(data);

    const { tunnel, port, endpoints } = getSelfEndpoints();
    const payload = {
      hubId: data.hubId,
      name: data.displayName,
      platform: data.platform,
      port,
      publicWsUrl: endpoints.publicWsUrl,
      lanAddresses: endpoints.lanAddresses,
      ipv6Addresses: endpoints.ipv6Addresses,
      token: inviteToken,
      expiresAt,
      isTemporaryTunnel: tunnel.isTemporaryTunnel,
    };
    const uri = buildPairingUri(payload);
    const pairingCode = encodePairingCode(payload);

    return {
      inviteId,
      uri,
      pairingCode,
      shortCode,
      hubId: data.hubId,
      displayName: data.displayName,
      platform: data.platform,
      permission: perm,
      isTemporaryTunnel: tunnel.isTemporaryTunnel,
      tunnelKind: tunnel.tunnelKind,
      endpoints,
      expiresAt,
      ttlMs: clampedTtl,
    };
  }

  function consumePairingInvite(rawTokenOrShortCode) {
    const clean = String(rawTokenOrShortCode || "").trim();
    if (!clean) return null;
    const data = loadStore();
    const now = Date.now();
    const tokenHash = hashWithSalt(data.tokenSalt, "invite", clean);
    const shortHash = hashWithSalt(data.tokenSalt, "shortcode", clean.toUpperCase());
    let matchedIdx = -1;
    for (let i = 0; i < data.pendingInvites.length; i += 1) {
      const inv = data.pendingInvites[i];
      if (!inv || inv.usedAt || Number(inv.expiresAt || 0) <= now) continue;
      if (safeEqual(tokenHash, inv.tokenHash) || (inv.shortCodeHash && safeEqual(shortHash, inv.shortCodeHash))) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx < 0) return null;
    const matched = data.pendingInvites[matchedIdx];
    data.pendingInvites.splice(matchedIdx, 1);
    saveStore(data);
    return {
      inviteId: matched.inviteId,
      permission: normalizePermission(matched.permission, "full"),
      expiresAt: matched.expiresAt,
    };
  }

  function acceptIncomingInvite({
    token,
    deviceId,
    alias = "",
    name = "",
    hostname: peerHostname = "",
    platform: peerPlatform = "linux",
    role = "peer",
    endpoints = {},
    outboundTokenForHub = "",
  }) {
    const data = loadStore();
    const cleanPeerId = String(deviceId || "").trim();
    if (!cleanPeerId) {
      throw new Error("Peer deviceId is required.");
    }
    if (cleanPeerId === data.hubId) {
      throw new Error("Cannot pair a device with itself.");
    }
    const invite = consumePairingInvite(token);
    if (!invite) {
      return null;
    }
    const issuedPeerToken = generatePeerToken();
    const peer = upsertPeer({
      deviceId: cleanPeerId,
      alias: alias || name || peerHostname || cleanPeerId,
      hostname: peerHostname,
      platform: peerPlatform,
      role,
      permission: invite.permission,
      peerToken: issuedPeerToken,
      outboundToken: outboundTokenForHub,
      endpoints,
    });
    return {
      peer,
      peerToken: issuedPeerToken,
      permission: invite.permission,
      hub: getSelfInfo(),
    };
  }

  return {
    storePath,
    loadStore,
    getSelfInfo,
    getSelfEndpoints,
    setLocalDeviceName,
    listPeers,
    getPeer,
    getPeerCredentials,
    upsertPeer,
    updatePeer,
    removePeer,
    verifyPeerToken,
    createPairingInvite,
    consumePairingInvite,
    acceptIncomingInvite,
    parsePairingInput: parsePairingUri,
    buildPairingUri,
    onChange,
    setDirectEndpointsProvider,
  };
}
