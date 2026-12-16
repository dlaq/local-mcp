import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import {
  createAuthService,
  isTrustedMobileOrigin,
  signUiSessionToken,
  UI_SESSION_RENEW_INTERVAL_MS,
  UI_SESSION_TTL_MS,
  UI_SESSION_TTL_SECONDS,
  verifyUiSessionToken,
} from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MOBILE_ORIGIN = "https://appassets.androidplatform.net";

function parseCookiePair(setCookieHeader) {
  return String(setCookieHeader || "").split(";", 1)[0].trim();
}

function extractCookieToken(setCookieHeader) {
  const pair = parseCookiePair(setCookieHeader);
  const idx = pair.indexOf("=");
  return idx > 0 ? decodeURIComponent(pair.slice(idx + 1)) : "";
}

function decodeWsFrames(buf) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskBytes = masked ? 4 : 0;
    if (pos + maskBytes + len > buf.length) break;
    const payload = buf.subarray(pos + maskBytes, pos + maskBytes + len);
    if (opcode === 0x1) {
      messages.push(payload.toString("utf8"));
    }
    offset = pos + maskBytes + len;
  }
  return messages;
}

function rawWebSocketUpgradeWithFirstFrame(port, reqPath, headers = {}, { waitForFrame = false } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let rawBuf = Buffer.alloc(0);
    let headParsed = false;
    let statusCode = 0;
    let headText = "";
    const parsedHeaders = {};
    const timer = setTimeout(() => {
      sock.destroy();
      if (headParsed) {
        resolve({ statusCode, headText, headers: parsedHeaders, messages: [] });
        return;
      }
      reject(new Error("WebSocket upgrade timed out"));
    }, 5000);

    const finish = (messages = []) => {
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {}
      resolve({ statusCode, headText, headers: parsedHeaders, messages });
    };

    sock.on("connect", () => {
      const wsKey = randomBytes(16).toString("base64");
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      sock.write(`${lines.join("\r\n")}\r\n\r\n`);
    });

    sock.on("data", (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!headParsed) {
        const sep = rawBuf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        headParsed = true;
        headText = rawBuf.subarray(0, sep).toString("utf8");
        const lines = headText.split("\r\n");
        const m = lines[0].match(/^HTTP\/1\.1\s+(\d{3})/);
        statusCode = m ? Number(m[1]) : 0;
        for (const line of lines.slice(1)) {
          const idx = line.indexOf(":");
          if (idx > 0) {
            parsedHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
        }
        rawBuf = rawBuf.subarray(sep + 4);
        if (!waitForFrame || statusCode !== 101) {
          finish([]);
          return;
        }
      }
      if (headParsed && waitForFrame && rawBuf.length > 0) {
        const msgs = decodeWsFrames(rawBuf);
        if (msgs.length > 0) {
          finish(msgs);
        }
      }
    });

    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function startSlidingAuthServer(
  t,
  {
    secret = "sliding-session-secret-2026",
    initialNowMs = Date.UTC(2026, 0, 1, 0, 0, 0),
    peerMap = null,
  } = {}
) {
  let clockMs = initialNowMs;
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-sliding-auth-30d-"));
  const home = path.join(dir, "home");
  const workspace = path.join(dir, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      MCP_SERVER_NAME: "SlidingAuth-Test-Host",
      LOCAL_CONTROL_ROOTS: workspace,
    },
  });
  config.state.deviceId = "dev-sliding-1";

  const auth = createAuthService({ config, now: () => clockMs });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspace, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });

  const resolvePeerCredential = peerMap
    ? (peerDeviceId, rawPeerToken) => {
        if (peerDeviceId && peerMap.has(peerDeviceId)) {
          return peerMap.get(peerDeviceId);
        }
        if (rawPeerToken) {
          for (const entry of peerMap.values()) {
            if (entry.peerToken === rawPeerToken) return entry;
          }
        }
        return null;
      }
    : null;

  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(dir, "ui.db"),
    imgCacheDir: path.join(dir, "img-cache"),
    attachmentsDir: path.join(dir, "attachments"),
    now: () => clockMs,
    resolvePeerCredential,
  });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await uiRouter.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  srv.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (!uiRouter.handleUpgrade(req, socket, head, url)) {
      socket.destroy();
    }
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    try {
      uiRouter.close();
    } catch {}
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  const port = srv.address().port;
  return {
    dir,
    port,
    origin: `http://127.0.0.1:${port}`,
    config,
    uiRouter,
    getNow: () => clockMs,
    setNow: (ms) => {
      clockMs = ms;
    },
    advanceMs: (delta) => {
      clockMs += delta;
      return clockMs;
    },
  };
}

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py"
        ? ["-3", "-c", "import playwright; print('ok')"]
        : ["-c", "import playwright; print('ok')"];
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

test("Pure UI session token supports 30-day TTL, 24h renewal throttle, strict 30d expiry, secret/peer revocation, and v2 upgrade", () => {
  assert.equal(UI_SESSION_TTL_SECONDS, 30 * 86400);
  assert.equal(UI_SESSION_TTL_MS, 30 * DAY_MS);
  assert.equal(UI_SESSION_RENEW_INTERVAL_MS, DAY_MS);
  assert.equal(isTrustedMobileOrigin("https://appassets.androidplatform.net"), true);
  assert.equal(isTrustedMobileOrigin("http://appassets.androidplatform.net/"), true);
  assert.equal(isTrustedMobileOrigin("https://evil.example"), false);

  const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  const sk = "unit-secret-key-abc";
  const issued = signUiSessionToken({ secretKey: sk, nowMs: t0 });
  assert.ok(issued && issued.token.startsWith("lmcp_ui_v3."));
  assert.equal(issued.issuedAt, t0);
  assert.equal(issued.expiresAt, t0 + 30 * DAY_MS);
  assert.equal(issued.ttlSeconds, 30 * 86400);

  // Within 24h -> valid, no renewal needed
  for (const offset of [0, 60_000, 12 * HOUR_MS, 24 * HOUR_MS - 1]) {
    const v = verifyUiSessionToken(issued.token, { secretKey: sk, nowMs: t0 + offset });
    assert.ok(v, `token should be valid at offset ${offset}`);
    assert.equal(v.needsRenewal, false, `should not renew at offset ${offset}`);
  }

  // At/after 24h (day 1, day 2, day 25, day 29.99) -> valid, triggers sliding renewal
  for (const offset of [DAY_MS, 2 * DAY_MS, 25 * DAY_MS, 30 * DAY_MS - 1000]) {
    const v = verifyUiSessionToken(issued.token, { secretKey: sk, nowMs: t0 + offset });
    assert.ok(v, `token should be valid at offset ${offset}`);
    assert.equal(v.needsRenewal, true, `should trigger renewal at offset ${offset}`);
  }

  // At/after 30d -> strictly expired
  assert.equal(verifyUiSessionToken(issued.token, { secretKey: sk, nowMs: t0 + 30 * DAY_MS }), null);
  assert.equal(verifyUiSessionToken(issued.token, { secretKey: sk, nowMs: t0 + 30 * DAY_MS + 1000 }), null);

  // Rotating secretKey immediately invalidates token
  assert.equal(verifyUiSessionToken(issued.token, { secretKey: "rotated-secret-key", nowMs: t0 + HOUR_MS }), null);

  // Peer token binding + revocation
  const peerCreds = new Map([
    ["peer-phone-1", { deviceId: "peer-phone-1", peerToken: "lmcp_pt_active_1", permission: "full" }],
  ]);
  const peerIssued = signUiSessionToken({
    peerToken: "lmcp_pt_active_1",
    peerDeviceId: "peer-phone-1",
    permission: "full",
    nowMs: t0,
  });
  const peerVerified = verifyUiSessionToken(peerIssued.token, {
    secretKey: sk,
    resolvePeerCredential: (pid) => peerCreds.get(pid) || null,
    nowMs: t0 + 2 * DAY_MS,
  });
  assert.ok(peerVerified);
  assert.equal(peerVerified.kind, "peer");
  assert.equal(peerVerified.peerDeviceId, "peer-phone-1");
  assert.equal(peerVerified.needsRenewal, true);

  peerCreds.delete("peer-phone-1");
  assert.equal(
    verifyUiSessionToken(peerIssued.token, {
      secretKey: sk,
      resolvePeerCredential: (pid) => peerCreds.get(pid) || null,
      nowMs: t0 + 2 * DAY_MS,
    }),
    null
  );

  // Legacy v2 token upgrades immediately
  const legacyExp = String(t0 + 10 * DAY_MS);
  const legacySig = createHmac("sha256", `lmcp-ui-session-v2:${sk}`).update(legacyExp).digest("base64url");
  const legacyRes = verifyUiSessionToken(`${legacyExp}.${legacySig}`, { secretKey: sk, nowMs: t0 + 1000 });
  assert.ok(legacyRes);
  assert.equal(legacyRes.isLegacy, true);
  assert.equal(legacyRes.needsRenewal, true);
});

test("Web Cookie 30-day sliding session throttles within 24h, auto-renews on day 2/25/last-7d across HTML & API, expires after 30d idle, and dies on SECRET_KEY rotation", async (t) => {
  const srv = await startSlidingAuthServer(t);
  const { origin, config } = srv;
  const secret = config.state.secretKey;

  // Day 0: login
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.ok, true);
  assert.ok(loginJson.token.startsWith("lmcp_ui_v3."));
  assert.equal(loginJson.expiresAt, srv.getNow() + 30 * DAY_MS);
  assert.equal(loginJson.ttlSeconds, 30 * 86400);

  const day0SetCookie = loginRes.headers.get("set-cookie") || "";
  assert.match(day0SetCookie, /Max-Age=2592000\b/i);
  assert.match(day0SetCookie, /SameSite=Lax\b/i);
  assert.match(day0SetCookie, /HttpOnly\b/i);
  let activeCookie = parseCookiePair(day0SetCookie);
  const day0Token = extractCookieToken(day0SetCookie);
  assert.equal(day0Token, loginJson.token);

  // Within 24h (+1h and +23h): no redundant Set-Cookie on API or HTML
  srv.advanceMs(HOUR_MS);
  const ping1h = await fetch(`${origin}/api/ui/ping`, { headers: { cookie: activeCookie } });
  assert.equal(ping1h.status, 200);
  assert.equal(ping1h.headers.get("set-cookie"), null);

  srv.advanceMs(22 * HOUR_MS); // total +23h
  const html23h = await fetch(`${origin}/remote/chat`, { headers: { cookie: activeCookie } });
  assert.equal(html23h.status, 200);
  assert.equal(html23h.headers.get("set-cookie"), null);

  // Day 2 (+48h from login): API call triggers silent sliding renewal to Day 2 + 30d
  srv.advanceMs(25 * HOUR_MS); // total +48h (Day 2)
  const day2Now = srv.getNow();
  const pingDay2 = await fetch(`${origin}/api/ui/ping`, { headers: { cookie: activeCookie } });
  assert.equal(pingDay2.status, 200);
  const day2SetCookie = pingDay2.headers.get("set-cookie") || "";
  assert.match(day2SetCookie, /Max-Age=2592000\b/i);
  assert.match(day2SetCookie, /SameSite=Lax\b/i);
  const day2Token = extractCookieToken(day2SetCookie);
  assert.notEqual(day2Token, day0Token);
  const day2Verified = verifyUiSessionToken(day2Token, { secretKey: secret, nowMs: day2Now });
  assert.equal(day2Verified.expiresAt, day2Now + 30 * DAY_MS);
  activeCookie = parseCookiePair(day2SetCookie);

  // 12h after Day 2 renewal: throttled again (no Set-Cookie)
  srv.advanceMs(12 * HOUR_MS);
  const pingDay2Half = await fetch(`${origin}/api/ui/ping`, { headers: { cookie: activeCookie } });
  assert.equal(pingDay2Half.status, 200);
  assert.equal(pingDay2Half.headers.get("set-cookie"), null);

  // Day 25 (+23d since Day 2, remaining 7d): HTML visit (including 304) silently renews to Day 25 + 30d
  srv.advanceMs(22.5 * DAY_MS); // total Day 25
  const day25Now = srv.getNow();
  const htmlDay25 = await fetch(`${origin}/remote/chat`, { headers: { cookie: activeCookie } });
  assert.equal(htmlDay25.status, 200);
  const day25SetCookie = htmlDay25.headers.get("set-cookie") || "";
  assert.match(day25SetCookie, /Max-Age=2592000\b/i);
  const day25Token = extractCookieToken(day25SetCookie);
  assert.equal(
    verifyUiSessionToken(day25Token, { secretKey: secret, nowMs: day25Now }).expiresAt,
    day25Now + 30 * DAY_MS
  );
  activeCookie = parseCookiePair(day25SetCookie);

  // Last 7 days (+27d since Day 25 -> Day 52, only 3 days left): visit renews to Day 52 + 30d (Day 82)
  srv.advanceMs(27 * DAY_MS);
  const day52Now = srv.getNow();
  const sessDay52 = await fetch(`${origin}/api/ui/session`, { headers: { cookie: activeCookie } });
  assert.equal(sessDay52.status, 200);
  const sessDay52Json = await sessDay52.json();
  assert.equal(sessDay52Json.authenticated, true);
  assert.equal(sessDay52Json.renewed, true);
  assert.equal(sessDay52Json.expiresAt, day52Now + 30 * DAY_MS);
  const day52SetCookie = sessDay52.headers.get("set-cookie") || "";
  assert.match(day52SetCookie, /Max-Age=2592000\b/i);
  activeCookie = parseCookiePair(day52SetCookie);

  // Exceed 30 days of complete inactivity (Day 82 + 1s): strictly expired, no renewal
  srv.advanceMs(30 * DAY_MS + 1000);
  const expiredPing = await fetch(`${origin}/api/ui/ping`, { headers: { cookie: activeCookie } });
  assert.equal(expiredPing.status, 401);
  assert.equal(expiredPing.headers.get("set-cookie"), null);
  const expiredSession = await fetch(`${origin}/api/ui/session`, { headers: { cookie: activeCookie } });
  assert.equal(expiredSession.status, 401);
  const expiredHtml = await fetch(`${origin}/remote/chat`, { headers: { cookie: activeCookie } });
  assert.equal(expiredHtml.status, 200);
  assert.equal(expiredHtml.headers.get("set-cookie"), null);
  assert.ok((await expiredHtml.text()).includes('id="js-auth-form"'));

  // Re-login and then rotate SECRET_KEY -> immediately 100% invalidated, never resurrected
  const reloginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(reloginRes.status, 200);
  const freshCookie = parseCookiePair(reloginRes.headers.get("set-cookie"));
  const freshBearer = (await reloginRes.json()).token;

  config.state.secretKey = "brand-new-rotated-secret-2026";
  srv.advanceMs(2 * DAY_MS); // Even past renewal window, old token must never resurrect

  const rotatedCookieRes = await fetch(`${origin}/api/ui/ping`, { headers: { cookie: freshCookie } });
  assert.equal(rotatedCookieRes.status, 401);
  assert.equal(rotatedCookieRes.headers.get("set-cookie"), null);

  const rotatedBearerRes = await fetch(`${origin}/api/ui/session`, {
    headers: {
      origin: MOBILE_ORIGIN,
      authorization: `Bearer ${freshBearer}`,
    },
  });
  assert.equal(rotatedBearerRes.status, 401);
  assert.equal(rotatedBearerRes.headers.get("x-localmcp-renewed-token"), null);
});

test("Android APK appassets.androidplatform.net CORS, Bearer login, throttled renewal, WS subprotocol/ticket, WebRTC signal, and strict browser Cookie CSRF", async (t) => {
  const peerMap = new Map([
    ["android-peer-1", { deviceId: "android-peer-1", peerToken: "lmcp_pt_mobile_001", permission: "full" }],
  ]);
  const srv = await startSlidingAuthServer(t, { peerMap });
  const { port, origin, config } = srv;
  const secret = config.state.secretKey;

  // 1. CORS preflight OPTIONS for trusted mobile origin (including Private Network Access for LAN/loopback)
  const preflightOk = await fetch(`${origin}/api/ui/login`, {
    method: "OPTIONS",
    headers: {
      origin: MOBILE_ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-localmcp-client, authorization",
      "access-control-request-private-network": "true",
    },
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get("access-control-allow-origin"), MOBILE_ORIGIN);
  assert.equal(preflightOk.headers.get("access-control-allow-credentials"), null);
  assert.equal(preflightOk.headers.get("access-control-allow-private-network"), "true");
  assert.match(preflightOk.headers.get("access-control-expose-headers") || "", /X-LocalMCP-Renewed-Token/i);
  assert.match(preflightOk.headers.get("access-control-allow-headers") || "", /Authorization/i);

  // Untrusted origin OPTIONS without Authorization preflight rejected
  const preflightEvil = await fetch(`${origin}/api/ui/login`, {
    method: "OPTIONS",
    headers: {
      origin: "https://evil.example",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflightEvil.status, 403);
  assert.equal(preflightEvil.headers.get("access-control-allow-origin"), null);

  // Untrusted origin POST /api/ui/login rejected even with X-LocalMCP-Client header
  const evilLogin = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
      "x-localmcp-client": "mobile-app",
      "content-type": "application/json",
    },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(evilLogin.status, 403);

  // 2. Trusted mobile APK cross-origin login returns 30-day Bearer token + expiresAt + CORS
  const mobileLoginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      origin: MOBILE_ORIGIN,
      "sec-fetch-site": "cross-site",
      "x-localmcp-client": "mobile-app",
      "content-type": "application/json",
    },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(mobileLoginRes.status, 200);
  assert.equal(mobileLoginRes.headers.get("access-control-allow-origin"), MOBILE_ORIGIN);
  assert.match(mobileLoginRes.headers.get("access-control-expose-headers") || "", /X-LocalMCP-Renewed-Token/i);
  const mobileLoginJson = await mobileLoginRes.json();
  assert.equal(mobileLoginJson.ok, true);
  assert.ok(mobileLoginJson.token.startsWith("lmcp_ui_v3."));
  assert.equal(mobileLoginJson.expiresAt, srv.getNow() + 30 * DAY_MS);
  let mobileToken = mobileLoginJson.token;

  // Same-day Bearer request (+2h): succeeds with CORS, NO renewal header spam
  srv.advanceMs(2 * HOUR_MS);
  const mobileSession2h = await fetch(`${origin}/api/ui/session`, {
    headers: {
      origin: MOBILE_ORIGIN,
      "sec-fetch-site": "cross-site",
      "x-localmcp-client": "mobile-app",
      authorization: `Bearer ${mobileToken}`,
    },
  });
  assert.equal(mobileSession2h.status, 200);
  assert.equal(mobileSession2h.headers.get("access-control-allow-origin"), MOBILE_ORIGIN);
  assert.equal(mobileSession2h.headers.get("x-localmcp-renewed-token"), null);
  const ms2hJson = await mobileSession2h.json();
  assert.equal(ms2hJson.authenticated, true);
  assert.equal(ms2hJson.authMode, "bearer");
  assert.equal(ms2hJson.token, mobileToken);
  assert.equal(ms2hJson.renewed, false);

  // Cross-origin WebRTC signaling with Bearer token passes origin/auth checks (returns 400 for empty SDP, NOT 403/401)
  const webrtcRes = await fetch(`${origin}/api/ui/webrtc/signal`, {
    method: "POST",
    headers: {
      origin: MOBILE_ORIGIN,
      "sec-fetch-site": "cross-site",
      "x-localmcp-client": "mobile-app",
      "content-type": "application/json",
      authorization: `Bearer ${mobileToken}`,
    },
    body: JSON.stringify({ action: "close", peerId: "nonexistent-peer" }),
  });
  assert.equal(webrtcRes.status, 200);
  assert.equal(webrtcRes.headers.get("access-control-allow-origin"), MOBILE_ORIGIN);

  // 3. Day 25 (+25d): Bearer API call auto-renews via X-LocalMCP-Renewed-Token & X-LocalMCP-Token-Expires-At
  srv.advanceMs(25 * DAY_MS - 2 * HOUR_MS);
  const day25Now = srv.getNow();
  const mobilePing25 = await fetch(`${origin}/api/ui/ping`, {
    headers: {
      origin: MOBILE_ORIGIN,
      "sec-fetch-site": "cross-site",
      "x-localmcp-client": "mobile-app",
      authorization: `Bearer ${mobileToken}`,
    },
  });
  assert.equal(mobilePing25.status, 200);
  assert.equal(mobilePing25.headers.get("access-control-allow-origin"), MOBILE_ORIGIN);
  const renewed25 = mobilePing25.headers.get("x-localmcp-renewed-token") || "";
  const renewedExp25 = Number(mobilePing25.headers.get("x-localmcp-token-expires-at") || 0);
  assert.ok(renewed25.startsWith("lmcp_ui_v3."));
  assert.notEqual(renewed25, mobileToken);
  assert.equal(renewedExp25, day25Now + 30 * DAY_MS);
  mobileToken = renewed25;

  // 4. Day 26 (+24h since Day 25): WebSocket /api/ui/ws via Sec-WebSocket-Protocol subprotocol renews token in 101 headers + connected frame
  srv.advanceMs(DAY_MS + 1000);
  const day26Now = srv.getNow();
  const wsSubRes = await rawWebSocketUpgradeWithFirstFrame(
    port,
    "/api/ui/ws",
    {
      Origin: MOBILE_ORIGIN,
      "Sec-Fetch-Site": "cross-site",
      "Sec-WebSocket-Protocol": `lmcp-ui-v1, lmcp-bearer.${mobileToken}`,
    },
    { waitForFrame: true }
  );
  assert.equal(wsSubRes.statusCode, 101);
  assert.equal(wsSubRes.headers["sec-websocket-protocol"], "lmcp-ui-v1");
  const wsHeaderRenewed = wsSubRes.headers["x-localmcp-renewed-token"] || "";
  assert.ok(wsHeaderRenewed.startsWith("lmcp_ui_v3."));
  assert.notEqual(wsHeaderRenewed, mobileToken);
  assert.ok(wsSubRes.messages.length >= 1);
  const connectedMsg = JSON.parse(wsSubRes.messages[0]);
  assert.equal(connectedMsg.type, "connected");
  assert.equal(connectedMsg.renewedToken, wsHeaderRenewed);
  assert.equal(connectedMsg.expiresAt, day26Now + 30 * DAY_MS);
  mobileToken = wsHeaderRenewed;

  // Direct Authorization: Bearer WS upgrade also succeeds
  const wsBearerRes = await rawWebSocketUpgradeWithFirstFrame(port, "/api/ui/ws", {
    Origin: MOBILE_ORIGIN,
    "Sec-Fetch-Site": "cross-site",
    Authorization: `Bearer ${mobileToken}`,
  });
  assert.equal(wsBearerRes.statusCode, 101);
  assert.equal(wsBearerRes.headers["x-localmcp-renewed-token"], undefined);

  // Single-use /api/ui/ws-ticket works once and rejects replay
  const ticketRes = await fetch(`${origin}/api/ui/ws-ticket`, {
    method: "POST",
    headers: {
      origin: MOBILE_ORIGIN,
      "sec-fetch-site": "cross-site",
      authorization: `Bearer ${mobileToken}`,
    },
  });
  assert.equal(ticketRes.status, 200);
  const ticketJson = await ticketRes.json();
  assert.ok(ticketJson.ticket.startsWith("lmcp_wst_"));
  const wsTicket1 = await rawWebSocketUpgradeWithFirstFrame(port, `/api/ui/ws?ticket=${encodeURIComponent(ticketJson.ticket)}`, {
    Origin: MOBILE_ORIGIN,
    "Sec-Fetch-Site": "cross-site",
  });
  assert.equal(wsTicket1.statusCode, 101);
  const wsTicketReplay = await rawWebSocketUpgradeWithFirstFrame(
    port,
    `/api/ui/ws?ticket=${encodeURIComponent(ticketJson.ticket)}`,
    {
      Origin: MOBILE_ORIGIN,
      "Sec-Fetch-Site": "cross-site",
    }
  );
  assert.equal(wsTicketReplay.statusCode, 401);

  // 5. Strict browser Cookie CSRF remains enforced on mutations, WebRTC signal, and WS Upgrade
  const webLogin = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  const webCookie = parseCookiePair(webLogin.headers.get("set-cookie"));

  const csrfMutation = await fetch(`${origin}/api/ui/sessions/rename`, {
    method: "POST",
    headers: {
      cookie: webCookie,
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: "codex:1", title: "csrf" }),
  });
  assert.equal(csrfMutation.status, 403);

  const csrfWebRtc = await fetch(`${origin}/api/ui/webrtc/signal`, {
    method: "POST",
    headers: {
      cookie: webCookie,
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
      "content-type": "application/json",
    },
    body: JSON.stringify({ action: "close", peerId: "x" }),
  });
  assert.equal(csrfWebRtc.status, 403);

  const csrfWs = await rawWebSocketUpgradeWithFirstFrame(port, "/api/ui/ws", {
    Cookie: webCookie,
    Origin: "https://evil.example",
    "Sec-Fetch-Site": "cross-site",
  });
  assert.equal(csrfWs.statusCode, 403);

  // 6. Peer-token bound 30-day session auto-renews and immediately dies upon peer revocation
  const peerLoginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      origin: MOBILE_ORIGIN,
      "x-localmcp-client": "mobile-app",
      "content-type": "application/json",
    },
    body: JSON.stringify({ peerDeviceId: "android-peer-1", peerToken: "lmcp_pt_mobile_001" }),
  });
  assert.equal(peerLoginRes.status, 200);
  const peerLoginJson = await peerLoginRes.json();
  assert.ok(peerLoginJson.token.startsWith("lmcp_ui_v3."));

  srv.advanceMs(5 * DAY_MS);
  const peerRenewRes = await fetch(`${origin}/api/ui/ping`, {
    headers: { origin: MOBILE_ORIGIN, authorization: `Bearer ${peerLoginJson.token}` },
  });
  assert.equal(peerRenewRes.status, 200);
  const renewedPeerToken = peerRenewRes.headers.get("x-localmcp-renewed-token") || "";
  assert.ok(renewedPeerToken.startsWith("lmcp_ui_v3."));

  peerMap.delete("android-peer-1");
  const revokedPeerRes = await fetch(`${origin}/api/ui/ping`, {
    headers: { origin: MOBILE_ORIGIN, authorization: `Bearer ${renewedPeerToken}` },
  });
  assert.equal(revokedPeerRes.status, 401);
});

test("Frontend app.js window.mcpMobile unified layer routes cross-origin fetch/WS/WebRTC and invokes onTokenRenewed in real browser WebViewAssetLoader simulation", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python Playwright not available in this environment");
    return;
  }

  const srv = await startSlidingAuthServer(t);
  const { origin, config, dir } = srv;
  const secret = config.state.secretKey;

  // Issue a Day-0 token, then advance server clock by 25 days so first request from browser triggers auto-renewal
  const day0Token = signUiSessionToken({ secretKey: secret, nowMs: srv.getNow() }).token;
  srv.advanceMs(25 * DAY_MS);
  const expectedMinExp = srv.getNow() + 29 * DAY_MS;

  const scriptPath = path.join(dir, "verify_mobile_webview_auth.py");
  const publicDistDir = path.resolve("src/ui/public-dist");
  const publicDir = path.resolve("src/ui/public");

  const pyScript = `
import json, os, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

api_base = sys.argv[1]
initial_token = sys.argv[2]
public_dist_dir = sys.argv[3]
public_dir = sys.argv[4]

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
}

def serve_local_asset(route):
    url = urlparse(route.request.url)
    rel = url.path.lstrip("/")
    if rel == "" or rel == "remote/chat" or rel == "index.html":
        rel = "index.html"
    elif rel.startswith("assets/"):
        rel = rel[len("assets/"):]
    cand = os.path.join(public_dist_dir, rel)
    if not os.path.isfile(cand):
        cand = os.path.join(public_dir, rel)
    if not os.path.isfile(cand):
        route.fulfill(status=404, body="Not found")
        return
    ext = os.path.splitext(cand)[1].lower()
    with open(cand, "rb") as f:
        data = f.read()
    route.fulfill(status=200, content_type=MIME.get(ext, "application/octet-stream"), body=data)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, args=["--disable-features=LocalNetworkAccessChecks"])
    ctx = browser.new_context(viewport={"width": 390, "height": 844})
    page = ctx.new_page()
    errors = []
    logs = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda m: logs.append(f"{m.type}: {m.text}"))
    page.on("requestfailed", lambda r: logs.append(f"reqfail: {r.method} {r.url} -> {r.failure}"))
    page.route("https://appassets.androidplatform.net/**", serve_local_asset)

    page.add_init_script(f"""
      window.__renewedEvents = [];
      window.mcpMobile = {{
        apiBaseUrl: {json.dumps(api_base)},
        authToken: {json.dumps(initial_token)},
        onTokenRenewed(newToken, expiresAt) {{
          window.__renewedEvents.push({{ token: newToken, expiresAt }});
          this.authToken = newToken;
        }},
        onAuthExpired(reason) {{
          window.__authExpired = reason;
        }},
      }};
    """)

    page.goto("https://appassets.androidplatform.net/index.html", wait_until="domcontentloaded")
    try:
        page.wait_for_function("() => window.__lmcpMobileClient && window.__renewedEvents.length >= 1", timeout=15000)
    except Exception as ex:
        diag = page.evaluate("() => ({ hasClient: Boolean(window.__lmcpMobileClient), renewed: window.__renewedEvents, authExpired: window.__authExpired || null })")
        print(json.dumps({"diag": diag, "errors": errors, "logs": logs}), file=sys.stderr)
        raise ex

    result = page.evaluate("""async () => {
      const client = window.__lmcpMobileClient;
      const wsUrl = client.buildWsStreamUrl();
      const wsProtos = client.buildWsProtocols();
      const signalRes = await client.sendWebRtcSignalHttp({ action: "close", peerId: "p-test" });
      const sessRes = await client.apiFetch("/api/ui/session");
      return {
        wsUrl,
        wsProtos,
        signalOk: signalRes.ok,
        sessOk: sessRes.ok,
        sessAuth: sessRes.data?.authenticated,
        sessAuthMode: sessRes.data?.authMode,
        renewedEvents: window.__renewedEvents,
        currentToken: client.getMobileAuthToken(),
        authExpired: window.__authExpired || null,
      };
    }""")
    result["pageErrors"] = errors
    print(json.dumps(result))
    browser.close()
`;
  writeFileSync(scriptPath, pyScript, "utf8");

  const run = await runPythonAsync(pyBin, [scriptPath, origin, day0Token, publicDistDir, publicDir], 60000);
  assert.equal(run.status, 0, `Playwright script failed:\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split(/\r?\n/).pop());
  assert.deepEqual(out.pageErrors, []);
  assert.equal(out.authExpired, null);
  assert.ok(out.renewedEvents.length >= 1, "Expected window.mcpMobile.onTokenRenewed to fire");
  assert.ok(out.renewedEvents[0].token.startsWith("lmcp_ui_v3."));
  assert.notEqual(out.renewedEvents[0].token, day0Token);
  assert.ok(out.renewedEvents[0].expiresAt >= expectedMinExp);
  assert.equal(out.currentToken, out.renewedEvents[0].token);
  assert.ok(out.wsUrl.startsWith(origin.replace("http://", "ws://") + "/api/ui/ws"));
  assert.equal(out.wsProtos[0], "lmcp-ui-v1");
  assert.equal(out.wsProtos[1], `lmcp-bearer.${out.currentToken}`);
  assert.equal(out.signalOk, true);
  assert.equal(out.sessOk, true);
  assert.equal(out.sessAuth, true);
  assert.equal(out.sessAuthMode, "bearer");
});
