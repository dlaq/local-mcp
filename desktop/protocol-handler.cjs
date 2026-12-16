"use strict";

const path = require("node:path");

let cachedUriCodec = null;
function loadUriCodec() {
  if (cachedUriCodec) return cachedUriCodec;
  cachedUriCodec = require("../src/peers/uri.js");
  return cachedUriCodec;
}

const PROTOCOL_SCHEME = "localmcp";
const DEFAULT_DEDUPE_MS = 800;
const DEFAULT_MAX_PENDING = 16;

function extractCandidateFromArg(rawArg) {
  const s = String(rawArg || "").trim();
  if (!s) return "";
  if (/^--?(?:url|uri|deeplink|deep-link)=/i.test(s)) {
    return s.replace(/^--?(?:url|uri|deeplink|deep-link)=/i, "").trim();
  }
  return s;
}

function extractProtocolUriFromArgv(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const { parseLocalMcpUri, extractLocalMcpUriFromText } = loadUriCodec();

  for (const rawArg of list) {
    const candidate = extractCandidateFromArg(rawArg);
    if (!candidate) continue;
    const lower = candidate.toLowerCase();
    if (!lower.includes(`${PROTOCOL_SCHEME}://`)) continue;

    const direct = parseLocalMcpUri(candidate);
    if (direct.ok && direct.scheme === PROTOCOL_SCHEME) {
      return {
        uri: direct.protocolUri,
        parsed: direct,
        rawArg: String(rawArg),
      };
    }

    const extracted = extractLocalMcpUriFromText(candidate, { returnParsed: true });
    if (extracted && extracted.ok && extracted.scheme === PROTOCOL_SCHEME) {
      return {
        uri: extracted.protocolUri,
        parsed: extracted,
        rawArg: String(rawArg),
      };
    }
  }
  return null;
}

function registerProtocolClient({
  app,
  processObj = process,
  env = process.env,
  isSmokeTest = false,
  isMultiInstance = false,
} = {}) {
  if (isSmokeTest || isMultiInstance || env?.LOCAL_MCP_SKIP_PROTOCOL_REGISTER === "1") {
    return { registered: false, reason: "skipped" };
  }
  const platform = String(processObj?.platform || "");
  if (platform !== "win32" && platform !== "darwin") {
    return { registered: false, reason: "unsupported_platform", platform };
  }
  if (!app || typeof app.setAsDefaultProtocolClient !== "function") {
    return { registered: false, reason: "missing_app_api", platform };
  }

  try {
    let ok = false;
    if (processObj.defaultApp) {
      const entryArg = Array.isArray(processObj.argv) && processObj.argv.length >= 2
        ? String(processObj.argv[1] || "").trim()
        : "";
      if (entryArg) {
        ok = app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, processObj.execPath, [
          path.resolve(entryArg),
        ]);
      } else {
        return { registered: false, reason: "missing_dev_entry_arg", platform };
      }
    } else {
      ok = app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
    }
    return {
      registered: Boolean(ok),
      mode: processObj.defaultApp ? "dev" : "packaged",
      platform,
    };
  } catch (err) {
    return {
      registered: false,
      reason: err?.message || String(err),
      platform,
    };
  }
}

async function forwardProtocolJoinToBackend({
  port,
  secret = "",
  parsedOrUri,
  fetchImpl = globalThis.fetch,
  timeoutMs = 4000,
} = {}) {
  const { parseLocalMcpUri } = loadUriCodec();
  const parsed =
    parsedOrUri && typeof parsedOrUri === "object" && parsedOrUri.ok
      ? parsedOrUri
      : parseLocalMcpUri(String(parsedOrUri || ""));

  if (!parsed || !parsed.ok) {
    return {
      ok: false,
      status: 400,
      error: `Invalid LocalMCP pairing URI: ${parsed?.error || "invalid_uri"}`,
    };
  }

  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort <= 0 || numericPort > 65535) {
    return {
      ok: true,
      pendingBackend: true,
      reason: "backend_not_running",
      uri: parsed.protocolUri,
      parsed,
    };
  }

  if (typeof fetchImpl !== "function") {
    return {
      ok: true,
      pendingBackend: true,
      reason: "fetch_unavailable",
      uri: parsed.protocolUri,
      parsed,
    };
  }

  try {
    const { buildPeerJoinRequestBody } = loadUriCodec();
    const headers = { "Content-Type": "application/json" };
    if (secret) {
      headers["x-secret-key"] = String(secret);
    }
    const requestBody = buildPeerJoinRequestBody(parsed) || {
      uri: parsed.protocolUri,
      code: parsed.code,
      token: parsed.token,
      targetOrigin: parsed.origin || "",
      origin: parsed.origin,
      host: parsed.host,
      deviceId: parsed.deviceId,
      name: parsed.name,
      payload: parsed.payload,
    };
    const res = await fetchImpl(`http://127.0.0.1:${numericPort}/api/peers/join`, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      return { ok: true, mode: "api", status: res.status, uri: parsed.protocolUri, data };
    }
    if (res.status === 404 || res.status === 501) {
      return {
        ok: true,
        pendingBackend: true,
        reason: "endpoint_not_ready",
        status: res.status,
        uri: parsed.protocolUri,
        data,
      };
    }
    return {
      ok: false,
      status: res.status,
      error: String(data?.error || `HTTP ${res.status}`),
      data,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err?.message || "Failed to reach local backend",
    };
  }
}

function createProtocolRouter({
  onShowWindow,
  onDeliverToRenderer,
  onQueueUpdated,
  dedupeWindowMs = DEFAULT_DEDUPE_MS,
  maxPending = DEFAULT_MAX_PENDING,
  nowFn = () => Date.now(),
} = {}) {
  const { parseLocalMcpUri, extractLocalMcpUriFromText } = loadUriCodec();
  const pending = [];
  const lastSeenByUri = new Map();
  let rendererReady = false;
  let seq = 0;

  function resolveValidatedProtocol(rawUrl) {
    const candidate = String(rawUrl || "").trim();
    if (!candidate) return null;
    const direct = parseLocalMcpUri(candidate);
    if (direct.ok && direct.scheme === PROTOCOL_SCHEME) {
      return direct;
    }
    const extracted = extractLocalMcpUriFromText(candidate, { returnParsed: true });
    if (extracted && extracted.ok && extracted.scheme === PROTOCOL_SCHEME) {
      return extracted;
    }
    return null;
  }

  function handleProtocolUrl(rawUrl, { source = "open-url" } = {}) {
    const parsed = resolveValidatedProtocol(rawUrl);
    if (!parsed) {
      return { accepted: false, reason: "invalid_uri" };
    }

    const nowMs = nowFn();
    const prevMs = lastSeenByUri.get(parsed.protocolUri);
    if (typeof prevMs === "number" && nowMs - prevMs < dedupeWindowMs) {
      try {
        onShowWindow?.({ uri: parsed.protocolUri, parsed, source, duplicate: true });
      } catch {}
      return { accepted: true, deduplicated: true, uri: parsed.protocolUri };
    }
    lastSeenByUri.set(parsed.protocolUri, nowMs);
    if (lastSeenByUri.size > 64) {
      const oldestKey = lastSeenByUri.keys().next().value;
      if (oldestKey) lastSeenByUri.delete(oldestKey);
    }

    seq += 1;
    const item = {
      id: `proto_${nowMs.toString(36)}_${seq}`,
      uri: parsed.protocolUri,
      parsed,
      source: String(source || "open-url"),
      receivedAt: new Date(nowMs).toISOString(),
    };

    try {
      onShowWindow?.(item);
    } catch {}

    if (rendererReady && typeof onDeliverToRenderer === "function") {
      try {
        if (onDeliverToRenderer(item) !== false) {
          return { accepted: true, delivered: true, queued: false, item };
        }
      } catch {}
    }

    if (pending.length >= maxPending) {
      pending.shift();
    }
    pending.push(item);
    try {
      onQueueUpdated?.([...pending]);
    } catch {}
    return { accepted: true, delivered: false, queued: true, item };
  }

  function handleArgv(argv, { source = "argv" } = {}) {
    const hit = extractProtocolUriFromArgv(argv);
    if (!hit) {
      return { accepted: false, reason: "no_protocol_uri" };
    }
    return handleProtocolUrl(hit.uri, { source });
  }

  function consumePending() {
    rendererReady = true;
    if (pending.length === 0) return [];
    const items = pending.splice(0, pending.length);
    try {
      onQueueUpdated?.([]);
    } catch {}
    return items;
  }

  function markRendererReady({ flush = true } = {}) {
    rendererReady = true;
    if (!flush || pending.length === 0 || typeof onDeliverToRenderer !== "function") {
      return [];
    }
    const items = pending.splice(0, pending.length);
    const delivered = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      let ok = false;
      try {
        ok = onDeliverToRenderer(item) !== false;
      } catch {
        ok = false;
      }
      if (ok) {
        delivered.push(item);
      } else {
        rendererReady = false;
        pending.unshift(...items.slice(i));
        break;
      }
    }
    try {
      onQueueUpdated?.([...pending]);
    } catch {}
    return delivered;
  }

  function markRendererNotReady() {
    rendererReady = false;
  }

  return {
    handleProtocolUrl,
    handleArgv,
    consumePending,
    markRendererReady,
    markRendererNotReady,
    isRendererReady: () => rendererReady,
    hasPending: () => pending.length > 0,
    peekPending: () => [...pending],
  };
}

module.exports = {
  PROTOCOL_SCHEME,
  createProtocolRouter,
  extractProtocolUriFromArgv,
  forwardProtocolJoinToBackend,
  registerProtocolClient,
};
