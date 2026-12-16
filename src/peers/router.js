import { createHmac, timingSafeEqual } from "node:crypto";
import { isTrustedMobileOrigin } from "../core/auth.js";
import { normalizeHttpOrigin } from "../core/remote-links.js";
import { generatePeerToken, wsUrlToHttpOrigin } from "./store.js";

const UI_COOKIE_NAME = "lmcp_ui_sess";
const ACCEPT_INVITE_WINDOW_MS = 15 * 60 * 1000;
const ACCEPT_INVITE_MAX_FAILURES = 10;

const SECURITY_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

function peerCorsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, Accept, x-secret-key, x-peer-token, X-LocalMCP-Caller, X-LocalMCP-Client",
    "Access-Control-Expose-Headers": "X-LocalMCP-Renewed-Token, X-LocalMCP-Token-Expires-At",
    "Access-Control-Allow-Private-Network": "true",
  };
}

function sendPeerJson(res, statusCode, payload, extraHeaders = {}) {
  const buf = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    ...peerCorsHeaders(),
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "Content-Length": String(buf.length),
    ...extraHeaders,
  });
  res.end(buf);
}

function safeEqualStr(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== "string" || !header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function verifyUiSessionCookie(req, config) {
  const cookies = parseCookies(req?.headers?.cookie);
  const raw = cookies[UI_COOKIE_NAME];
  if (!raw || !raw.includes(".")) return false;
  const [expStr, sig] = raw.split(".", 2);
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  const secretKey = String(config?.state?.secretKey || "");
  if (!secretKey) return false;
  const expected = createHmac("sha256", `lmcp-ui-session-v2:${secretKey}`)
    .update(expStr)
    .digest("base64url");
  return safeEqualStr(sig, expected);
}

function checkSameOriginMutation(req, url, config, isBearerOwnerOk = false) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return true;
  const origin = req.headers?.origin;
  if (!origin) return true;
  if (isBearerOwnerOk) return true;
  if (isTrustedMobileOrigin(origin) && !req.headers?.cookie) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const fwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
    const reqHost = String(req.headers.host || "").trim().toLowerCase();
    if (originHost && (originHost === fwdHost || originHost === reqHost)) return true;
    if (config?.state?.publicMcpUrl && new URL(config.state.publicMcpUrl).origin === origin) return true;
  } catch {}
  return false;
}

function clientIp(req) {
  const fwd = String(req?.headers?.["cf-connecting-ip"] || req?.headers?.["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();
  return fwd || String(req?.socket?.remoteAddress || "unknown");
}

async function readJsonBody(req, maxBytes = 65536) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new RangeError("Request payload too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

async function probeReachableOrigin(origin, expectedHubId = "", timeoutMs = 1500) {
  try {
    const res = await fetch(`${origin}/health`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => "");
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {}
    if (expectedHubId && parsed?.deviceId && parsed.deviceId !== expectedHubId) {
      return null;
    }
    return { origin, status: res.status, deviceId: parsed?.deviceId || "" };
  } catch {
    return null;
  }
}

async function resolveBestRemoteJoinOrigin({ parsed, targetOrigin = "", nearbyPeers = [] }) {
  const explicit = normalizeHttpOrigin(targetOrigin);
  if (explicit) return [explicit];

  const lanCandidates = [];
  const ipv6Candidates = [];
  const publicCandidates = [];
  const seen = new Set();

  const addUnique = (arr, rawOrigin) => {
    const norm = normalizeHttpOrigin(rawOrigin);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      arr.push(norm);
    }
  };

  for (const addr of parsed?.endpoints?.lanAddresses || []) {
    addUnique(lanCandidates, /^https?:\/\//i.test(addr) ? addr : `http://${addr}`);
  }
  for (const addr of parsed?.endpoints?.ipv6Addresses || []) {
    addUnique(ipv6Candidates, /^https?:\/\//i.test(addr) ? addr : `http://${addr}`);
  }
  const pubOrigin =
    normalizeHttpOrigin(parsed?.endpoints?.publicHttpUrl || "") ||
    wsUrlToHttpOrigin(parsed?.endpoints?.publicWsUrl || "");
  if (pubOrigin) {
    addUnique(publicCandidates, pubOrigin);
  }

  if (parsed?.kind === "short-code" && Array.isArray(nearbyPeers)) {
    for (const peer of nearbyPeers) {
      if (peer?.address && peer?.httpPort) {
        addUnique(lanCandidates, `http://${peer.address}:${peer.httpPort}`);
      }
      for (const addr of peer?.endpoints?.lanAddresses || []) {
        addUnique(lanCandidates, /^https?:\/\//i.test(addr) ? addr : `http://${addr}`);
      }
    }
  }

  const probePool = [...lanCandidates, ...ipv6Candidates, ...publicCandidates];
  if (probePool.length > 0) {
    const results = await Promise.all(
      probePool.map((origin) => probeReachableOrigin(origin, parsed?.hubId || "", 1500))
    );
    const reachable = results.filter(Boolean).map((r) => r.origin);
    if (reachable.length > 0) {
      return reachable;
    }
  }

  if (parsed?.port > 0) {
    const loopback = `http://127.0.0.1:${parsed.port}`;
    const lbProbe = await probeReachableOrigin(loopback, parsed?.hubId || "", 1200);
    if (lbProbe) {
      return [loopback];
    }
  }

  return [...lanCandidates, ...ipv6Candidates, ...publicCandidates];
}

export function createPeersRouter({
  config,
  auth,
  audit = null,
  peerStore,
  lanDiscovery,
  isOwnerAuthenticated = null,
  broadcastUiEvent = null,
  getPeerPresence = null,
  pingPeer = null,
} = {}) {
  if (!config || !auth || !peerStore || !lanDiscovery) {
    throw new Error("createPeersRouter requires config, auth, peerStore, and lanDiscovery.");
  }

  const acceptInviteFailures = new Map();

  function ownerAuthenticated(req, url) {
    if (typeof isOwnerAuthenticated === "function") {
      return Boolean(isOwnerAuthenticated(req, url));
    }
    if (config.state.connectionMode === "local" && auth.isDirectLoopback(req)) return true;
    if (auth.hasValidSecretKey(req, url)) return true;
    return verifyUiSessionCookie(req, config);
  }

  function emitUi(event) {
    if (typeof broadcastUiEvent === "function") {
      try {
        broadcastUiEvent(event);
      } catch {}
    }
  }

  function buildPresenceMap() {
    const map = new Map();
    for (const item of lanDiscovery.getNearbyPeers()) {
      map.set(item.deviceId, { online: true, directLan: true });
    }
    if (typeof getPeerPresence === "function") {
      try {
        const extra = getPeerPresence();
        if (extra && typeof extra.entries === "function") {
          for (const [deviceId, info] of extra.entries()) {
            const prev = map.get(deviceId) || { online: false, directLan: false };
            map.set(deviceId, {
              online: Boolean(prev.online || info?.online),
              directLan: Boolean(prev.directLan || info?.directLan),
              ...(info?.transportMode ? { transportMode: info.transportMode } : {}),
              ...(info?.tier ? { tier: info.tier } : {}),
              ...(typeof info?.rttMs === "number" ? { rttMs: info.rttMs } : {}),
              ...(typeof info?.jitterMs === "number" ? { jitterMs: info.jitterMs } : {}),
              ...(typeof info?.bandwidthBps === "number" ? { bandwidthBps: info.bandwidthBps } : {}),
              ...(typeof info?.rpcCount === "number" ? { rpcCount: info.rpcCount } : {}),
              ...(info?.remoteAddress ? { remoteAddress: info.remoteAddress } : {}),
              ...(info?.localAddress ? { localAddress: info.localAddress } : {}),
              ...(typeof info?.connectedAt === "number" ? { connectedAt: info.connectedAt } : {}),
              ...(typeof info?.packetLossPct === "number" ? { packetLossPct: info.packetLossPct } : {}),
              ...(info?.version ? { version: info.version } : {}),
              ...(info?.arch ? { arch: info.arch } : {}),
              ...(info?.osLabel ? { osLabel: info.osLabel } : {}),
            });
          }
        }
      } catch {}
    }
    return map;
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== "/api/peers" && !pathname.startsWith("/api/peers/")) {
      return false;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...peerCorsHeaders(), ...SECURITY_HEADERS });
      res.end();
      return true;
    }

    const hasBearerHeader = /^Bearer\s+\S+/i.test(String(req.headers?.authorization || "").trim());
    const isBearerOwnerOk = hasBearerHeader && ownerAuthenticated(req, url);
    if (!checkSameOriginMutation(req, url, config, isBearerOwnerOk)) {
      sendPeerJson(res, 403, { ok: false, error: "Invalid origin" });
      return true;
    }

    // 1. Remote pairing handshake endpoint (single-use inviteToken auth, allowed over quickTunnel)
    if (req.method === "POST" && pathname === "/api/peers/accept-invite") {
      const ip = clientIp(req);
      const now = Date.now();
      const bucket = acceptInviteFailures.get(ip);
      if (bucket && bucket.resetAt > now && bucket.count >= ACCEPT_INVITE_MAX_FAILURES) {
        sendPeerJson(res, 429, {
          ok: false,
          error: "Too many invalid pairing attempts.",
          retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000),
        });
        return true;
      }

      let body;
      try {
        body = await readJsonBody(req, 32 * 1024);
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return true;
      }

      try {
        const result = peerStore.acceptIncomingInvite({
          token: body.token,
          deviceId: body.deviceId || body.hubId,
          alias: body.alias,
          name: body.name,
          hostname: body.hostname,
          platform: body.platform,
          role: body.role,
          endpoints: body.endpoints,
          outboundTokenForHub: body.outboundTokenForHub,
        });
        if (!result) {
          const nextCount = bucket && bucket.resetAt > now ? bucket.count + 1 : 1;
          acceptInviteFailures.set(ip, { count: nextCount, resetAt: now + ACCEPT_INVITE_WINDOW_MS });
          sendPeerJson(res, 401, { ok: false, error: "Invalid, expired, or already used pairing invite." });
          return true;
        }
        acceptInviteFailures.delete(ip);
        await audit?.record?.({
          tool: "peer_accept_invite",
          peerDeviceId: result.peer.deviceId,
          permission: result.permission,
          ok: true,
          authKind: "invite-token",
        });
        emitUi({ type: "peer_paired", peer: result.peer, time: new Date().toISOString() });
        sendPeerJson(res, 200, {
          ok: true,
          hub: result.hub,
          peer: result.peer,
          peerToken: result.peerToken,
          permission: result.permission,
        });
      } catch (err) {
        sendPeerJson(res, 400, { ok: false, error: err?.message || "Failed to accept pairing invite." });
      }
      return true;
    }

    // 2. Peer token or owner health/identity verification endpoint
    if (req.method === "GET" && pathname === "/api/peers/ping") {
      const isOwner = ownerAuthenticated(req, url);
      const peerAuth = isOwner ? null : auth.authenticatePeer?.(req, url);
      if (!isOwner && !peerAuth) {
        sendPeerJson(res, 401, { ok: false, error: "Authorization required." });
        return true;
      }
      const self = peerStore.getSelfInfo();
      sendPeerJson(res, 200, {
        ok: true,
        hubId: self.hubId,
        deviceId: self.deviceId,
        displayName: self.displayName,
        hostname: self.hostname,
        platform: self.platform,
        version: self.version,
        authKind: isOwner ? "owner" : "peer",
        ...(peerAuth ? { peerDeviceId: peerAuth.deviceId, permission: peerAuth.permission } : {}),
      });
      return true;
    }

    // 3. All management routes below require strict local owner authentication
    if (!ownerAuthenticated(req, url)) {
      sendPeerJson(res, 401, { ok: false, error: "Owner authorization required." });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/peers") {
      const self = peerStore.getSelfInfo();
      const presenceMap = buildPresenceMap();
      const peers = peerStore.listPeers({ sanitize: true, presenceMap });
      const discovery = lanDiscovery.getStatus();
      sendPeerJson(res, 200, {
        ok: true,
        self,
        isTemporaryTunnel: self.isTemporaryTunnel,
        tunnelKind: self.tunnelKind,
        peers,
        discovery,
      });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/peers/invite") {
      let body = {};
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return true;
      }
      const invite = peerStore.createPairingInvite({
        ttlMs: body.ttlMs,
        permission: body.permission,
      });
      await audit?.record?.({
        tool: "peer_invite_create",
        inviteId: invite.inviteId,
        permission: invite.permission,
        ok: true,
        authKind: "owner",
      });
      sendPeerJson(res, 200, { ok: true, ...invite });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/peers/join") {
      let body;
      try {
        body = await readJsonBody(req, 32 * 1024);
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return true;
      }

      const rawInput = String(body.uri || body.code || body.input || "").trim();
      if (!rawInput) {
        sendPeerJson(res, 400, { ok: false, error: "Missing pairing URI or pairing code." });
        return true;
      }

      let parsed;
      try {
        parsed = peerStore.parsePairingInput(rawInput);
      } catch (err) {
        sendPeerJson(res, 400, { ok: false, error: err?.message || "Invalid pairing URI or code." });
        return true;
      }

      const self = peerStore.getSelfInfo();
      if (parsed.hubId && parsed.hubId === self.hubId) {
        sendPeerJson(res, 400, { ok: false, error: "Cannot pair a device with itself." });
        return true;
      }
      if (parsed.expiresAt && parsed.expiresAt <= Date.now()) {
        sendPeerJson(res, 400, { ok: false, error: "Pairing invite has expired." });
        return true;
      }

      const candidates = await resolveBestRemoteJoinOrigin({
        parsed,
        targetOrigin: body.targetOrigin || "",
        nearbyPeers: lanDiscovery.getNearbyPeers(),
      });
      if (candidates.length === 0) {
        sendPeerJson(res, 400, {
          ok: false,
          error:
            parsed.kind === "short-code"
              ? "Short pairing code requires targetOrigin or a nearby LAN device in discovery mode."
              : "No reachable network endpoint found in pairing invite.",
        });
        return true;
      }

      const inboundTokenForRemote = generatePeerToken();
      const localPermission = body.permission === "readonly" ? "readonly" : "full";
      const reqBody = JSON.stringify({
        token: parsed.token || parsed.shortCode,
        deviceId: self.hubId,
        alias: self.displayName,
        name: self.displayName,
        hostname: self.hostname,
        platform: self.platform,
        role: "peer",
        endpoints: self.endpoints,
        outboundTokenForHub: inboundTokenForRemote,
      });

      let remoteResp = null;
      let lastStatus = 502;
      let lastError = "Failed to reach peer hub.";

      for (const origin of candidates) {
        try {
          const resRemote = await fetch(`${origin}/api/peers/accept-invite`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: reqBody,
            redirect: "error",
            signal: AbortSignal.timeout(4000),
          });
          const data = await resRemote.json().catch(() => null);
          if (resRemote.ok && data?.ok && data?.peerToken && data?.hub?.hubId) {
            if (parsed.hubId && data.hub.hubId !== parsed.hubId) {
              lastStatus = 409;
              lastError = "Remote hubId mismatch.";
              continue;
            }
            remoteResp = data;
            break;
          }
          if (resRemote.status === 400 || resRemote.status === 401 || resRemote.status === 403 || resRemote.status === 429) {
            sendPeerJson(res, resRemote.status, {
              ok: false,
              error: data?.error || `Peer rejected pairing (${resRemote.status}).`,
            });
            return true;
          }
          lastStatus = resRemote.status || 502;
          lastError = data?.error || `HTTP ${resRemote.status}`;
        } catch (err) {
          lastError = err?.message || "Connection failed";
        }
      }

      if (!remoteResp) {
        sendPeerJson(res, lastStatus >= 400 ? lastStatus : 502, { ok: false, error: lastError });
        return true;
      }

      const remoteHub = remoteResp.hub;
      const savedPeer = peerStore.upsertPeer({
        deviceId: remoteHub.hubId,
        alias: body.alias || remoteHub.displayName || parsed.name || remoteHub.hubId,
        hostname: remoteHub.hostname || "",
        platform: remoteHub.platform || parsed.platform || "linux",
        role: "peer",
        permission: localPermission,
        peerToken: inboundTokenForRemote,
        outboundToken: remoteResp.peerToken,
        endpoints: remoteHub.endpoints || parsed.endpoints || {},
      });

      await audit?.record?.({
        tool: "peer_join",
        peerDeviceId: savedPeer.deviceId,
        ok: true,
        authKind: "owner",
      });
      emitUi({ type: "peer_paired", peer: savedPeer, time: new Date().toISOString() });
      sendPeerJson(res, 200, {
        ok: true,
        peer: savedPeer,
        remotePermission: remoteResp.permission || "full",
        isTemporaryTunnel: Boolean(parsed.isTemporaryTunnel),
      });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/peers/discovery/lease") {
      let body = {};
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return true;
      }
      const status = await lanDiscovery.lease({
        ttlMs: body.ttlMs,
        probeTargets: body.probeTargets,
      });
      sendPeerJson(res, 200, { ok: true, ...status });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/peers/discovery/stop") {
      const status = lanDiscovery.stop({ sendBye: true, clearNearby: true });
      sendPeerJson(res, 200, { ok: true, ...status });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/peers/lan-request") {
      let body;
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return true;
      }
      try {
        const result = await lanDiscovery.requestPairing({
          deviceId: body.deviceId,
          targetDeviceId: body.targetDeviceId,
          hubId: body.hubId,
          permission: body.permission,
        });
        await audit?.record?.({
          tool: "peer_lan_request",
          targetDeviceId: result.targetDeviceId,
          requestId: result.requestId,
          ok: true,
          authKind: "owner",
        });
        sendPeerJson(res, 200, { ok: true, ...result });
      } catch (err) {
        const msg = err?.message || "Failed to send LAN pairing request.";
        const status = /not found/i.test(msg) ? 404 : 400;
        sendPeerJson(res, status, { ok: false, error: msg });
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/peers/lan-approve") {
      let body;
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return true;
      }
      try {
        const result = await lanDiscovery.approvePairing({
          requestId: body.requestId,
          approve: body.approve,
          reject: body.reject,
          permission: body.permission,
        });
        await audit?.record?.({
          tool: "peer_lan_approve",
          requestId: result.requestId,
          approved: Boolean(result.approved),
          ok: true,
          authKind: "owner",
        });
        if (result.approved && result.peer) {
          emitUi({ type: "peer_paired", peer: result.peer, time: new Date().toISOString() });
        }
        sendPeerJson(res, 200, { ok: true, ...result });
      } catch (err) {
        const msg = err?.message || "Failed to process LAN approval.";
        const status = /not found|expired/i.test(msg) ? 404 : 400;
        sendPeerJson(res, status, { ok: false, error: msg });
      }
      return true;
    }

    if (req.method === "PATCH" && pathname === "/api/peers/self") {
      let body;
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return true;
      }
      try {
        const self = peerStore.setLocalDeviceName(body.displayName ?? body.alias ?? body.name);
        sendPeerJson(res, 200, { ok: true, self });
      } catch (err) {
        sendPeerJson(res, 400, { ok: false, error: err?.message || "Invalid displayName" });
      }
      return true;
    }

    // Active telemetry probe / instant reconnect: POST /api/peers/:deviceId/ping
    const pingMatch = pathname.match(/^\/api\/peers\/([^/]+)\/ping$/);
    if (pingMatch && req.method === "POST") {
      let deviceId = "";
      try {
        deviceId = decodeURIComponent(pingMatch[1]).trim();
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid deviceId" });
        return true;
      }
      const existingPeer = peerStore.getPeer(deviceId, { sanitize: true });
      if (!existingPeer) {
        sendPeerJson(res, 404, { ok: false, error: "Peer device not found." });
        return true;
      }
      if (typeof pingPeer !== "function") {
        sendPeerJson(res, 200, { ok: true, connected: false, peer: existingPeer });
        return true;
      }
      try {
        const probe = await pingPeer(deviceId);
        const presenceMap = buildPresenceMap();
        const refreshed = peerStore.listPeers({ sanitize: true, presenceMap }).find((p) => p.deviceId === deviceId) || existingPeer;
        sendPeerJson(res, 200, {
          ok: Boolean(probe?.ok),
          connected: Boolean(probe?.connected ?? refreshed?.online),
          rttMs: probe?.rttMs ?? refreshed?.rttMs ?? null,
          error: probe?.error || "",
          peer: refreshed,
        });
      } catch (err) {
        sendPeerJson(res, 502, { ok: false, error: err?.message || "Failed to probe peer." });
      }
      return true;
    }

    // Dynamic :deviceId routes
    const devMatch = pathname.match(/^\/api\/peers\/([^/]+)$/);
    if (devMatch) {
      let deviceId = "";
      try {
        deviceId = decodeURIComponent(devMatch[1]).trim();
      } catch {
        sendPeerJson(res, 400, { ok: false, error: "Invalid deviceId" });
        return true;
      }

      if (req.method === "PATCH") {
        let body;
        try {
          body = await readJsonBody(req, 16 * 1024);
        } catch {
          sendPeerJson(res, 400, { ok: false, error: "Invalid JSON payload" });
          return true;
        }
        const self = peerStore.getSelfInfo();
        if (deviceId === "self" || deviceId === self.hubId) {
          try {
            const nextSelf = peerStore.setLocalDeviceName(body.displayName ?? body.alias ?? body.name);
            sendPeerJson(res, 200, { ok: true, self: nextSelf });
          } catch (err) {
            sendPeerJson(res, 400, { ok: false, error: err?.message || "Invalid displayName" });
          }
          return true;
        }
        try {
          const updated = peerStore.updatePeer(deviceId, {
            ...(body.alias !== undefined ? { alias: body.alias } : {}),
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.permission !== undefined ? { permission: body.permission } : {}),
            ...(body.endpoints !== undefined ? { endpoints: body.endpoints } : {}),
          });
          if (!updated) {
            sendPeerJson(res, 404, { ok: false, error: "Peer device not found." });
            return true;
          }
          await audit?.record?.({
            tool: "peer_update",
            peerDeviceId: deviceId,
            permission: updated.permission,
            ok: true,
            authKind: "owner",
          });
          emitUi({ type: "peer_updated", peer: updated, time: new Date().toISOString() });
          sendPeerJson(res, 200, { ok: true, peer: updated });
        } catch (err) {
          sendPeerJson(res, 400, { ok: false, error: err?.message || "Failed to update peer." });
        }
        return true;
      }

      if (req.method === "DELETE") {
        const removed = peerStore.removePeer(deviceId);
        if (!removed) {
          sendPeerJson(res, 404, { ok: false, error: "Peer device not found." });
          return true;
        }
        await audit?.record?.({
          tool: "peer_revoke",
          peerDeviceId: deviceId,
          ok: true,
          authKind: "owner",
        });
        emitUi({ type: "peer_revoked", deviceId, time: new Date().toISOString() });
        sendPeerJson(res, 200, { ok: true, deleted: true, deviceId });
        return true;
      }
    }

    sendPeerJson(res, 404, { ok: false, error: "Not Found" });
    return true;
  }

  return {
    handle,
  };
}
