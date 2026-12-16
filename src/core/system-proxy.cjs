"use strict";

const { execFile } = require("node:child_process");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");
const { Readable } = require("node:stream");
const tls = require("node:tls");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const NATIVE_FETCH = typeof globalThis.fetch === "function" ? globalThis.fetch : null;
const DEFAULT_NO_PROXY_ENTRIES = ["127.0.0.1", "localhost", "::1"];
const DEFAULT_CF_EDGE_TARGETS = [
  { host: "region1.v2.argotunnel.com", port: 7844 },
  { host: "region2.v2.argotunnel.com", port: 7844 },
];
const SYSTEM_PROXY_CACHE_TTL_MS = 5000;

let cachedSystemProxy = {
  at: 0,
  key: "",
  value: null,
};

function normalizeProxyUrl(raw, defaultProtocol = "http:") {
  const text = String(raw || "").trim();
  if (!text) return "";
  let candidate = text;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    candidate = `${defaultProtocol}//${candidate}`;
  }
  candidate = candidate.replace(/^socks5h:\/\//i, "socks5://").replace(/^socks:\/\//i, "socks5://");
  try {
    const parsed = new URL(candidate);
    if (!["http:", "https:", "socks5:", "socks4:"].includes(parsed.protocol)) {
      return "";
    }
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : parsed.protocol === "http:" ? 80 : 1080));
    if (!parsed.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      return "";
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function parseProxyEndpoint(proxyUrl) {
  const normalized = normalizeProxyUrl(proxyUrl);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    const protocol = parsed.protocol.toLowerCase();
    const defaultPort = protocol === "https:" ? 443 : protocol === "http:" ? 80 : 1080;
    const port = Number(parsed.port || defaultPort);
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      url: normalized,
      protocol,
      host,
      port,
      username: parsed.username ? decodeURIComponent(parsed.username) : "",
      password: parsed.password ? decodeURIComponent(parsed.password) : "",
    };
  } catch {
    return null;
  }
}

function finalizeProxyInfo({ httpUrl = "", httpsUrl = "", socksUrl = "", bypass = [], source = "" }) {
  const normHttp = normalizeProxyUrl(httpUrl, "http:");
  const normHttps = normalizeProxyUrl(httpsUrl, "http:");
  const normSocks = normalizeProxyUrl(socksUrl, "socks5:");
  const preferredHttpUrl = normHttps || normHttp || "";
  const primaryUrl = preferredHttpUrl || normSocks || "";
  if (!primaryUrl) return null;
  const cleanBypass = Array.from(
    new Set(
      (Array.isArray(bypass) ? bypass : [])
        .map((item) => String(item || "").trim())
        .filter(Boolean)
    )
  );
  return {
    httpUrl: normHttp || normHttps || "",
    httpsUrl: normHttps || normHttp || "",
    socksUrl: normSocks || "",
    preferredHttpUrl,
    primaryUrl,
    bypass: cleanBypass,
    source: String(source || "unknown"),
  };
}

function parseElectronProxyString(proxyString) {
  const raw = String(proxyString || "").trim();
  if (!raw || /^DIRECT$/i.test(raw)) return null;
  let httpUrl = "";
  let socksUrl = "";
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed || /^DIRECT$/i.test(trimmed)) continue;
    const m = trimmed.match(/^(PROXY|HTTP|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+([^\s;]+)$/i);
    if (!m) continue;
    const scheme = m[1].toUpperCase();
    const target = m[2].trim();
    if ((scheme === "PROXY" || scheme === "HTTP") && !httpUrl) {
      httpUrl = normalizeProxyUrl(target, "http:");
    } else if (scheme === "HTTPS" && !httpUrl) {
      httpUrl = normalizeProxyUrl(target, "https:");
    } else if ((scheme === "SOCKS5" || scheme === "SOCKS" || scheme === "SOCKS4") && !socksUrl) {
      socksUrl = normalizeProxyUrl(target, scheme === "SOCKS4" ? "socks4:" : "socks5:");
    }
  }
  return finalizeProxyInfo({
    httpUrl,
    httpsUrl: httpUrl,
    socksUrl,
    source: "electron",
  });
}

function parseMacScutilProxy(stdout) {
  const text = String(stdout || "");
  if (!text.trim()) return null;
  const fields = new Map();
  const bypass = [];
  let inExceptions = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*ExceptionsList\s*:\s*<array>/i.test(line)) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (/^\s*\}/.test(line)) {
        inExceptions = false;
        continue;
      }
      const itemMatch = line.match(/^\s*\d+\s*:\s*(.+?)\s*$/);
      if (itemMatch && itemMatch[1]) {
        bypass.push(itemMatch[1].trim());
      }
      continue;
    }
    const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/);
    if (kv) {
      fields.set(kv[1], kv[2].trim());
    }
  }

  const formatHostPort = (host, port, proto) => {
    const h = String(host || "").trim();
    const p = Number(port);
    if (!h || !Number.isInteger(p) || p < 1 || p > 65535) return "";
    const wrapped = h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
    return normalizeProxyUrl(`${proto}//${wrapped}:${p}`, proto);
  };

  const httpUrl =
    fields.get("HTTPEnable") === "1"
      ? formatHostPort(fields.get("HTTPProxy"), fields.get("HTTPPort"), "http:")
      : "";
  const httpsUrl =
    fields.get("HTTPSEnable") === "1"
      ? formatHostPort(fields.get("HTTPSProxy"), fields.get("HTTPSPort"), "http:")
      : "";
  const socksUrl =
    fields.get("SOCKSEnable") === "1"
      ? formatHostPort(fields.get("SOCKSProxy"), fields.get("SOCKSPort"), "socks5:")
      : "";

  return finalizeProxyInfo({
    httpUrl,
    httpsUrl,
    socksUrl,
    bypass,
    source: "macos_scutil",
  });
}

function parseWindowsRegProxy(stdout) {
  const text = String(stdout || "");
  if (!text.trim()) return null;
  let proxyEnable = false;
  let proxyServer = "";
  let proxyOverride = "";

  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "proxyenable") {
      const parsed = val.startsWith("0x") || val.startsWith("0X") ? Number.parseInt(val, 16) : Number.parseInt(val, 10);
      proxyEnable = parsed === 1;
    } else if (key === "proxyserver") {
      proxyServer = val;
    } else if (key === "proxyoverride") {
      proxyOverride = val;
    }
  }

  if (!proxyEnable || !proxyServer) return null;

  let httpUrl = "";
  let httpsUrl = "";
  let socksUrl = "";

  if (proxyServer.includes("=")) {
    for (const entry of proxyServer.split(";")) {
      const idx = entry.indexOf("=");
      if (idx <= 0) continue;
      const proto = entry.slice(0, idx).trim().toLowerCase();
      const addr = entry.slice(idx + 1).trim();
      if (proto === "http" && !httpUrl) {
        httpUrl = normalizeProxyUrl(addr, "http:");
      } else if (proto === "https" && !httpsUrl) {
        httpsUrl = normalizeProxyUrl(addr, "http:");
      } else if ((proto === "socks" || proto === "socks5") && !socksUrl) {
        socksUrl = normalizeProxyUrl(addr, "socks5:");
      }
    }
  } else {
    const normalized = normalizeProxyUrl(proxyServer, "http:");
    if (normalized.startsWith("socks")) {
      socksUrl = normalized;
    } else {
      httpUrl = normalized;
      httpsUrl = normalized;
    }
  }

  const bypass = proxyOverride
    ? proxyOverride
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return finalizeProxyInfo({
    httpUrl,
    httpsUrl,
    socksUrl,
    bypass,
    source: "win_registry",
  });
}

function parseEnvProxy(env = process.env) {
  if (!env || typeof env !== "object") return null;
  const rawHttps = String(env.HTTPS_PROXY || env.https_proxy || "").trim();
  const rawHttp = String(env.HTTP_PROXY || env.http_proxy || "").trim();
  const rawAll = String(env.ALL_PROXY || env.all_proxy || "").trim();
  const rawNoProxy = String(env.NO_PROXY || env.no_proxy || "").trim();

  let httpUrl = "";
  let httpsUrl = "";
  let socksUrl = "";

  for (const [val, kind] of [
    [rawHttps, "https"],
    [rawHttp, "http"],
    [rawAll, "all"],
  ]) {
    if (!val) continue;
    const norm = normalizeProxyUrl(val, "http:");
    if (!norm) continue;
    if (norm.startsWith("socks")) {
      if (!socksUrl) socksUrl = norm;
    } else if (kind === "https" && !httpsUrl) {
      httpsUrl = norm;
    } else if (kind === "http" && !httpUrl) {
      httpUrl = norm;
    } else if (kind === "all") {
      if (!httpUrl) httpUrl = norm;
      if (!httpsUrl) httpsUrl = norm;
    }
  }

  const bypass = rawNoProxy
    ? rawNoProxy
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return finalizeProxyInfo({
    httpUrl,
    httpsUrl,
    socksUrl,
    bypass,
    source: "env",
  });
}

async function detectSystemProxy(options = {}) {
  const targetUrl = String(options.targetUrl || "https://api.cloudflare.com").trim();
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const force = Boolean(options.force);
  const useCache = !force && !options.env && !options.platform && !options.execFileFn;
  const cacheKey = `${platform}|${targetUrl}|${Boolean(options.electronResolveProxy)}`;
  const now = Date.now();
  if (useCache && cachedSystemProxy.key === cacheKey && now - cachedSystemProxy.at < SYSTEM_PROXY_CACHE_TTL_MS) {
    return cachedSystemProxy.value;
  }

  let detected = null;

  // 1. Electron native resolver (handles OS settings + PAC scripts across macOS/Windows/Linux)
  if (typeof options.electronResolveProxy === "function") {
    try {
      const resolved = await options.electronResolveProxy(targetUrl);
      detected = parseElectronProxyString(resolved);
    } catch {
      detected = null;
    }
  }

  // 2. Standard proxy env vars
  if (!detected) {
    detected = parseEnvProxy(env);
  }

  // 3. OS-level system proxy settings (macOS scutil / Windows WinINET registry)
  const execFn = typeof options.execFileFn === "function" ? options.execFileFn : execFileAsync;
  if (!detected && platform === "darwin") {
    try {
      const { stdout } = await execFn("scutil", ["--proxy"], { timeout: 2500, windowsHide: true });
      detected = parseMacScutilProxy(stdout);
    } catch {
      detected = null;
    }
  } else if (!detected && platform === "win32") {
    try {
      const sysRoot = String(env.SystemRoot || env.SYSTEMROOT || process.env.SystemRoot || "C:\\Windows").trim() || "C:\\Windows";
      const regExe = path.win32.join(sysRoot, "System32", "reg.exe");
      const { stdout } = await execFn(
        regExe,
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        { timeout: 2500, windowsHide: true }
      );
      detected = parseWindowsRegProxy(stdout);
    } catch {
      detected = null;
    }
  }

  if (useCache) {
    cachedSystemProxy = { at: now, key: cacheKey, value: detected };
  }
  return detected;
}

function clearSystemProxyCache() {
  cachedSystemProxy = { at: 0, key: "", value: null };
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h === "0.0.0.0" || h.endsWith(".localhost")) {
    return true;
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) {
    return true;
  }
  return false;
}

function shouldBypassProxy(urlStr, proxyInfo = null) {
  let hostname = "";
  try {
    hostname = new URL(String(urlStr || "")).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return true;
  }
  if (!hostname || isLoopbackHost(hostname)) return true;
  const rules = Array.isArray(proxyInfo?.bypass) ? proxyInfo.bypass : [];
  for (const rawRule of rules) {
    const rule = String(rawRule || "").trim().toLowerCase();
    if (!rule || rule === "<local>") continue;
    if (rule === "*") return true;
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(1);
      if (hostname.endsWith(suffix) || hostname === rule.slice(2)) return true;
    } else if (rule.startsWith(".")) {
      if (hostname.endsWith(rule) || hostname === rule.slice(1)) return true;
    } else if (rule.endsWith("*")) {
      const prefix = rule.slice(0, -1);
      if (prefix && hostname.startsWith(prefix)) return true;
    } else if (hostname === rule) {
      return true;
    }
  }
  return false;
}

function buildProxyTunnelEnv(proxyInfo, baseEnv = process.env, options = {}) {
  const platform = options.platform || process.platform;
  const isWin = platform === "win32";
  const env = { ...baseEnv };
  const existingNoProxyParts = [];
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === "HTTP_PROXY" || upper === "HTTPS_PROXY" || upper === "ALL_PROXY") {
      delete env[key];
    } else if (upper === "NO_PROXY") {
      const val = String(env[key] || "").trim();
      if (val) existingNoProxyParts.push(val);
      delete env[key];
    }
  }
  const mergedNoProxy = Array.from(
    new Set([
      ...existingNoProxyParts
        .join(",")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      ...DEFAULT_NO_PROXY_ENTRIES,
    ])
  ).join(",");
  env.NO_PROXY = mergedNoProxy;
  if (!isWin) {
    env.no_proxy = mergedNoProxy;
  }

  if (!proxyInfo) return env;
  const httpUrl = proxyInfo.httpUrl || proxyInfo.httpsUrl || "";
  const httpsUrl = proxyInfo.httpsUrl || proxyInfo.httpUrl || "";
  const socksUrl = proxyInfo.socksUrl || "";

  if (httpUrl) {
    env.HTTP_PROXY = httpUrl;
    if (!isWin) env.http_proxy = httpUrl;
  }
  if (httpsUrl) {
    env.HTTPS_PROXY = httpsUrl;
    if (!isWin) env.https_proxy = httpsUrl;
  }
  if (!httpUrl && !httpsUrl && socksUrl) {
    env.ALL_PROXY = socksUrl;
    env.HTTP_PROXY = socksUrl;
    env.HTTPS_PROXY = socksUrl;
    if (!isWin) {
      env.all_proxy = socksUrl;
      env.http_proxy = socksUrl;
      env.https_proxy = socksUrl;
    }
  }
  return env;
}

function openHttpConnectSocket({ proxyEndpoint, targetHost, targetPort, timeoutMs = 10000, signal = null }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket = null;
    const finish = (err, sock, leftover) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      if (err) {
        if (sock) {
          try {
            sock.destroy();
          } catch {}
        }
        reject(err);
        return;
      }
      resolve({ socket: sock, leftover: leftover || Buffer.alloc(0) });
    };

    const onAbort = () => {
      const abortErr = new Error("Proxy CONNECT aborted");
      abortErr.name = "AbortError";
      finish(abortErr, socket);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      const err = new Error(`Proxy CONNECT timeout (${proxyEndpoint.host}:${proxyEndpoint.port})`);
      err.code = "ETIMEDOUT";
      finish(err, socket);
    }, timeoutMs);

    const connectOpts = { host: proxyEndpoint.host, port: proxyEndpoint.port };
    const onConnect = () => {
      const authority = targetHost.includes(":") ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        "Proxy-Connection: Keep-Alive",
      ];
      if (proxyEndpoint.username || proxyEndpoint.password) {
        const token = Buffer.from(`${proxyEndpoint.username}:${proxyEndpoint.password}`).toString("base64");
        lines.push(`Proxy-Authorization: Basic ${token}`);
      }
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    };

    socket =
      proxyEndpoint.protocol === "https:"
        ? tls.connect({ ...connectOpts, servername: proxyEndpoint.host }, onConnect)
        : net.connect(connectOpts, onConnect);

    let headerBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) {
        if (headerBuf.length > 16384) {
          finish(new Error("Proxy CONNECT response header too large"), socket);
        }
        return;
      }
      socket.removeListener("data", onData);
      const head = headerBuf.subarray(0, sepIdx).toString("latin1");
      const leftover = headerBuf.subarray(sepIdx + 4);
      const statusLine = head.split("\r\n")[0] || "";
      const match = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})\b/i);
      const statusCode = match ? Number(match[1]) : 0;
      if (statusCode !== 200) {
        const err = new Error(`Proxy CONNECT rejected (${statusLine || "invalid response"})`);
        err.code = "EPROXYCONNECT";
        err.proxyStatus = statusCode;
        finish(err, socket);
        return;
      }
      finish(null, socket, leftover);
    };

    socket.on("data", onData);
    socket.once("error", (err) => {
      err.isProxyDialError = true;
      finish(err, socket);
    });
    socket.once("close", () => {
      if (!settled) {
        const err = new Error("Proxy socket closed during CONNECT handshake");
        err.code = "ECONNRESET";
        err.isProxyDialError = true;
        finish(err, socket);
      }
    });
  });
}

function openSocks5Socket({ proxyEndpoint, targetHost, targetPort, timeoutMs = 10000, signal = null }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket = null;
    const finish = (err, sock, leftover) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      if (err) {
        if (sock) {
          try {
            sock.destroy();
          } catch {}
        }
        reject(err);
        return;
      }
      resolve({ socket: sock, leftover: leftover || Buffer.alloc(0) });
    };

    const onAbort = () => {
      const abortErr = new Error("SOCKS5 CONNECT aborted");
      abortErr.name = "AbortError";
      finish(abortErr, socket);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      const err = new Error(`SOCKS5 CONNECT timeout (${proxyEndpoint.host}:${proxyEndpoint.port})`);
      err.code = "ETIMEDOUT";
      finish(err, socket);
    }, timeoutMs);

    const hasAuth = Boolean(proxyEndpoint.username || proxyEndpoint.password);
    socket = net.connect({ host: proxyEndpoint.host, port: proxyEndpoint.port }, () => {
      const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
      socket.write(methods);
    });

    const sendConnectRequest = () => {
      const hostBuf = Buffer.from(targetHost, "utf8");
      if (hostBuf.length > 255) {
        finish(new Error("SOCKS5 target hostname too long"), socket);
        return;
      }
      const req = Buffer.alloc(4 + 1 + hostBuf.length + 2);
      req[0] = 0x05;
      req[1] = 0x01; // CONNECT
      req[2] = 0x00;
      req[3] = 0x03; // DOMAINNAME (remote DNS)
      req[4] = hostBuf.length;
      hostBuf.copy(req, 5);
      req.writeUInt16BE(targetPort, 5 + hostBuf.length);
      socket.write(req);
    };

    let stage = "greeting";
    let buf = Buffer.alloc(0);

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0 && !settled) {
        if (stage === "greeting") {
          if (buf.length < 2) return;
          const ver = buf[0];
          const method = buf[1];
          buf = buf.subarray(2);
          if (ver !== 0x05 || method === 0xff) {
            finish(new Error(`SOCKS5 auth negotiation rejected (method=${method})`), socket);
            return;
          }
          if (method === 0x02) {
            stage = "auth";
            const uBuf = Buffer.from(proxyEndpoint.username || "", "utf8");
            const pBuf = Buffer.from(proxyEndpoint.password || "", "utf8");
            const authReq = Buffer.alloc(3 + uBuf.length + pBuf.length);
            authReq[0] = 0x01;
            authReq[1] = uBuf.length;
            uBuf.copy(authReq, 2);
            authReq[2 + uBuf.length] = pBuf.length;
            pBuf.copy(authReq, 3 + uBuf.length);
            socket.write(authReq);
          } else if (method === 0x00) {
            stage = "connect";
            sendConnectRequest();
          } else {
            finish(new Error(`Unsupported SOCKS5 auth method (${method})`), socket);
            return;
          }
        } else if (stage === "auth") {
          if (buf.length < 2) return;
          const status = buf[1];
          buf = buf.subarray(2);
          if (status !== 0x00) {
            finish(new Error(`SOCKS5 username/password auth failed (status=${status})`), socket);
            return;
          }
          stage = "connect";
          sendConnectRequest();
        } else if (stage === "connect") {
          if (buf.length < 4) return;
          const ver = buf[0];
          const rep = buf[1];
          const atyp = buf[3];
          let needed = 0;
          if (atyp === 0x01) {
            needed = 4 + 4 + 2;
          } else if (atyp === 0x04) {
            needed = 4 + 16 + 2;
          } else if (atyp === 0x03) {
            if (buf.length < 5) return;
            needed = 4 + 1 + buf[4] + 2;
          } else {
            finish(new Error(`Invalid SOCKS5 reply ATYP (${atyp})`), socket);
            return;
          }
          if (buf.length < needed) return;
          const leftover = buf.subarray(needed);
          if (ver !== 0x05 || rep !== 0x00) {
            const err = new Error(`SOCKS5 CONNECT failed (reply=0x${rep.toString(16)})`);
            err.code = "ESOCKS5CONNECT";
            finish(err, socket);
            return;
          }
          socket.removeListener("data", onData);
          finish(null, socket, leftover);
          return;
        }
      }
    };

    socket.on("data", onData);
    socket.once("error", (err) => {
      err.isProxyDialError = true;
      finish(err, socket);
    });
    socket.once("close", () => {
      if (!settled) {
        const err = new Error("SOCKS5 socket closed during handshake");
        err.code = "ECONNRESET";
        err.isProxyDialError = true;
        finish(err, socket);
      }
    });
  });
}

async function openProxyTunnelSocket({ proxyInfo, targetHost, targetPort, timeoutMs = 10000, signal = null }) {
  const endpoint = parseProxyEndpoint(
    proxyInfo?.preferredHttpUrl || proxyInfo?.httpsUrl || proxyInfo?.httpUrl || proxyInfo?.socksUrl || proxyInfo?.primaryUrl || proxyInfo
  );
  if (!endpoint) {
    throw new Error("Invalid system proxy configuration");
  }
  if (endpoint.protocol === "socks5:") {
    return await openSocks5Socket({ proxyEndpoint: endpoint, targetHost, targetPort, timeoutMs, signal });
  }
  return await openHttpConnectSocket({ proxyEndpoint: endpoint, targetHost, targetPort, timeoutMs, signal });
}

function normalizeFetchHeaders(headersInput) {
  const out = {};
  if (!headersInput) return out;
  if (typeof headersInput.forEach === "function") {
    headersInput.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headersInput)) {
    for (const pair of headersInput) {
      if (Array.isArray(pair) && pair.length >= 2) {
        out[String(pair[0])] = String(pair[1]);
      }
    }
    return out;
  }
  if (typeof headersInput === "object") {
    for (const [k, v] of Object.entries(headersInput)) {
      if (v !== undefined) out[k] = String(v);
    }
  }
  return out;
}

async function normalizeFetchBody(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (typeof body.arrayBuffer === "function") {
    return Buffer.from(await body.arrayBuffer());
  }
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body), "utf8");
}

function buildWebHeaders(rawHeaders = {}) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, String(item));
      }
    } else {
      headers.set(key, String(value));
    }
  }
  return headers;
}

async function fetchViaProxy(input, init = {}, proxyInfo = null, depth = 0) {
  let urlStr = "";
  let method = init?.method || "GET";
  let headersObj = {};
  let rawBody = init?.body;
  let signal = init?.signal || null;
  let redirectMode = init?.redirect || "follow";

  if (typeof Request !== "undefined" && input instanceof Request) {
    urlStr = input.url;
    method = init?.method || input.method || "GET";
    headersObj = {
      ...normalizeFetchHeaders(input.headers),
      ...normalizeFetchHeaders(init?.headers),
    };
    if (rawBody === undefined && method !== "GET" && method !== "HEAD" && input.body) {
      rawBody = await input.clone().arrayBuffer();
    }
    if (!signal && input.signal) signal = input.signal;
    if (!init?.redirect && input.redirect) redirectMode = input.redirect;
  } else {
    urlStr = input instanceof URL ? input.toString() : String(input || "");
    headersObj = normalizeFetchHeaders(init?.headers);
  }

  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === "https:";
  const targetPort = Number(parsed.port || (isHttps ? 443 : 80));
  const bodyBuf = await normalizeFetchBody(rawBody);
  if (bodyBuf && !Object.keys(headersObj).some((k) => k.toLowerCase() === "content-length")) {
    headersObj["content-length"] = String(bodyBuf.length);
  }
  if (!Object.keys(headersObj).some((k) => k.toLowerCase() === "host")) {
    headersObj.host = parsed.host;
  }

  const endpoint = parseProxyEndpoint(
    proxyInfo?.preferredHttpUrl || proxyInfo?.httpsUrl || proxyInfo?.httpUrl || proxyInfo?.socksUrl || proxyInfo?.primaryUrl || proxyInfo
  );
  if (!endpoint) {
    throw new Error("Invalid proxy info for fetchViaProxy");
  }

  const executeOnce = async () => {
    // Plain HTTP via HTTP forward proxy (no CONNECT needed)
    if (!isHttps && (endpoint.protocol === "http:" || endpoint.protocol === "https:")) {
      const reqHeaders = { ...headersObj };
      if (endpoint.username || endpoint.password) {
        const token = Buffer.from(`${endpoint.username}:${endpoint.password}`).toString("base64");
        reqHeaders["proxy-authorization"] = `Basic ${token}`;
      }
      const mod = endpoint.protocol === "https:" ? https : http;
      return await new Promise((resolve, reject) => {
        const req = mod.request(
          {
            host: endpoint.host,
            port: endpoint.port,
            method,
            path: parsed.toString(),
            headers: reqHeaders,
            agent: false,
            signal: signal || undefined,
          },
          (res) => resolve(res)
        );
        req.once("error", reject);
        if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
        req.end();
      });
    }

    // HTTPS (or HTTP over SOCKS5): open tunnel socket first
    const { socket: tunSocket, leftover } = await openProxyTunnelSocket({
      proxyInfo: endpoint.url,
      targetHost: parsed.hostname,
      targetPort,
      timeoutMs: 12000,
      signal,
    });
    if (leftover && leftover.length > 0) {
      tunSocket.unshift(leftover);
    }

    let transportSocket = tunSocket;
    if (isHttps) {
      transportSocket = await new Promise((resolve, reject) => {
        const onAbort = () => {
          try {
            tlsSock.destroy();
          } catch {}
          const err = new Error("TLS handshake aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (signal?.aborted) {
          try {
            tunSocket.destroy();
          } catch {}
          const err = new Error("TLS handshake aborted");
          err.name = "AbortError";
          reject(err);
          return;
        }
        const tlsSock = tls.connect(
          {
            socket: tunSocket,
            servername: net.isIP(parsed.hostname) ? undefined : parsed.hostname,
            ALPNProtocols: ["http/1.1"],
          },
          () => {
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve(tlsSock);
          }
        );
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        tlsSock.once("error", (err) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          try {
            tunSocket.destroy();
          } catch {}
          reject(err);
        });
      });
    }

    const reqHeaders = { ...headersObj };
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "connection")) {
      reqHeaders.connection = "close";
    }
    return await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: parsed.hostname,
          port: targetPort,
          method,
          path: `${parsed.pathname || "/"}${parsed.search || ""}`,
          headers: reqHeaders,
          createConnection: () => transportSocket,
          signal: signal || undefined,
        },
        (res) => {
          res.once("close", () => {
            if (!transportSocket.destroyed) {
              try {
                transportSocket.destroy();
              } catch {}
            }
          });
          resolve(res);
        }
      );
      req.once("error", (err) => {
        try {
          transportSocket.destroy();
        } catch {}
        reject(err);
      });
      if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    });
  };

  const incoming = await executeOnce();
  const status = Number(incoming.statusCode || 500);
  const resHeaders = buildWebHeaders(incoming.headers);

  if (
    redirectMode === "follow" &&
    [301, 302, 303, 307, 308].includes(status) &&
    resHeaders.get("location") &&
    depth < 5
  ) {
    incoming.resume();
    const nextUrl = new URL(resHeaders.get("location"), parsed).toString();
    const nextMethod = status === 303 || ((status === 301 || status === 302) && method === "POST") ? "GET" : method;
    const nextHeaders = { ...headersObj };
    delete nextHeaders.host;
    if (nextMethod === "GET") delete nextHeaders["content-length"];
    return await fetchViaProxy(
      nextUrl,
      {
        ...init,
        method: nextMethod,
        headers: nextHeaders,
        body: nextMethod === "GET" ? undefined : bodyBuf,
      },
      proxyInfo,
      depth + 1
    );
  }

  const isNullBody = method.toUpperCase() === "HEAD" || [101, 204, 205, 304].includes(status);
  if (isNullBody) {
    incoming.resume();
    return new Response(null, {
      status,
      statusText: incoming.statusMessage || "",
      headers: resHeaders,
    });
  }

  const webBody = Readable.toWeb(incoming);
  return new Response(webBody, {
    status,
    statusText: incoming.statusMessage || "",
    headers: resHeaders,
  });
}

function createProxyAwareFetch(options = {}) {
  const detectFn =
    typeof options.detectSystemProxy === "function" ? options.detectSystemProxy : detectSystemProxy;
  const electronNetFetch = typeof options.electronNetFetch === "function" ? options.electronNetFetch : null;
  const baseFetch = typeof options.baseFetch === "function" ? options.baseFetch : null;

  return async function proxyAwareFetch(input, init = {}) {
    const activeBaseFetch = baseFetch || globalThis.fetch;
    const urlStr =
      typeof Request !== "undefined" && input instanceof Request
        ? input.url
        : input instanceof URL
        ? input.toString()
        : String(input || "");

    // Never proxy loopback requests.
    if (shouldBypassProxy(urlStr)) {
      return await activeBaseFetch(input, init);
    }

    // If a test replaced globalThis.fetch with a mock (and no explicit electronNetFetch/baseFetch override was passed),
    // preserve test interception cleanly.
    if (!baseFetch && !electronNetFetch && NATIVE_FETCH && globalThis.fetch !== NATIVE_FETCH) {
      return await globalThis.fetch(input, init);
    }

    if (electronNetFetch) {
      try {
        const normalizedInput = input instanceof URL ? input.toString() : input;
        return await electronNetFetch(normalizedInput, init);
      } catch (err) {
        const msg = String(err?.message || err || "");
        if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES/i.test(msg)) {
          return await activeBaseFetch(input, init);
        }
        throw err;
      }
    }

    const proxyInfo = await detectFn({ targetUrl: urlStr });
    if (!proxyInfo || shouldBypassProxy(urlStr, proxyInfo)) {
      return await activeBaseFetch(input, init);
    }

    try {
      return await fetchViaProxy(input, init, proxyInfo);
    } catch (err) {
      // Only fall back to direct fetch if the local proxy server itself could not be dialed.
      if (err?.isProxyDialError && !init?.signal?.aborted) {
        return await activeBaseFetch(input, init);
      }
      throw err;
    }
  };
}

async function createCloudflareEdgeProxyRelay(proxyInfo, options = {}) {
  const targets =
    Array.isArray(options.targets) && options.targets.length > 0 ? options.targets : DEFAULT_CF_EDGE_TARGETS;
  const connectTimeoutMs = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : 10000;
  const onError = typeof options.onError === "function" ? options.onError : () => {};

  const servers = [];
  const activeSockets = new Set();
  let closed = false;

  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    const cleanup = () => activeSockets.delete(sock);
    sock.once("close", cleanup);
    sock.once("error", cleanup);
  };

  const closeAll = async () => {
    if (closed) return;
    closed = true;
    for (const sock of Array.from(activeSockets)) {
      try {
        sock.destroy();
      } catch {}
    }
    activeSockets.clear();
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise((resolve) => {
            try {
              srv.close(() => resolve());
            } catch {
              resolve();
            }
          })
      )
    );
    servers.length = 0;
  };

  try {
    const edges = [];
    for (const target of targets) {
      const targetHost = String(target.host || "").trim();
      const targetPort = Number(target.port || 7844);
      if (!targetHost || !Number.isInteger(targetPort)) continue;

      const server = net.createServer((clientSock) => {
        if (closed) {
          clientSock.destroy();
          return;
        }
        trackSocket(clientSock);
        clientSock.pause();

        openProxyTunnelSocket({
          proxyInfo,
          targetHost,
          targetPort,
          timeoutMs: connectTimeoutMs,
        })
          .then(({ socket: upstreamSock, leftover }) => {
            if (closed || clientSock.destroyed) {
              try {
                upstreamSock.destroy();
              } catch {}
              return;
            }
            trackSocket(upstreamSock);
            if (leftover && leftover.length > 0) {
              clientSock.write(leftover);
            }
            clientSock.on("error", () => {
              try {
                upstreamSock.destroy();
              } catch {}
            });
            upstreamSock.on("error", () => {
              try {
                clientSock.destroy();
              } catch {}
            });
            clientSock.on("close", () => {
              try {
                upstreamSock.destroy();
              } catch {}
            });
            upstreamSock.on("close", () => {
              try {
                clientSock.destroy();
              } catch {}
            });
            clientSock.pipe(upstreamSock);
            upstreamSock.pipe(clientSock);
            clientSock.resume();
          })
          .catch((err) => {
            onError(err, target);
            try {
              clientSock.destroy();
            } catch {}
          });
      });

      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });

      const addr = server.address();
      servers.push(server);
      edges.push(`127.0.0.1:${addr.port}`);
    }

    return {
      edges,
      proxyUrl: proxyInfo?.primaryUrl || proxyInfo?.preferredHttpUrl || "",
      close: closeAll,
      isClosed: () => closed,
      getActiveSocketCount: () => activeSockets.size,
    };
  } catch (err) {
    await closeAll();
    throw err;
  }
}

module.exports = {
  DEFAULT_CF_EDGE_TARGETS,
  DEFAULT_NO_PROXY_ENTRIES,
  buildProxyTunnelEnv,
  clearSystemProxyCache,
  createCloudflareEdgeProxyRelay,
  createProxyAwareFetch,
  detectSystemProxy,
  fetchViaProxy,
  isLoopbackHost,
  normalizeProxyUrl,
  openProxyTunnelSocket,
  parseElectronProxyString,
  parseEnvProxy,
  parseMacScutilProxy,
  parseProxyEndpoint,
  parseWindowsRegProxy,
  shouldBypassProxy,
};
