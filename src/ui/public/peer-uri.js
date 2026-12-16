export const LOCALMCP_PROTOCOL_SCHEME = "localmcp";

const MAX_URI_LENGTH = 4096;
const MAX_TEXT_SCAN_LENGTH = 32768;
const MAX_PAYLOAD_BYTES = 4096;
const FORBIDDEN_VALUE_RE = /[\x00-\x1f\x7f<>`"'\\;|$]/;
const FORBIDDEN_EXPR_RE = /\$\(|\$\{/;
const FORBIDDEN_SCHEME_RE = /(?:javascript|data|vbscript|file):/i;
const SAFE_TOKEN_RE = /^[A-Za-z0-9._~-]{1,2048}$/;
const SAFE_CODE_RE = /^[A-Za-z0-9._~-]{1,256}$/;
const SAFE_DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_MODE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SAFE_KEY_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SAFE_PLATFORM_RE = /^[A-Za-z0-9._-]{1,32}$/;
const SAFE_ENDPOINT_ADDR_RE = /^[A-Za-z0-9.\[\]:_-]{1,128}$/;
const SAFE_HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;
const BARE_B64U_TOKEN_RE = /^[A-Za-z0-9_-]{8,2048}={0,2}$/;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const KNOWN_PAYLOAD_KEYS = new Set([
  "v",
  "code",
  "token",
  "inviteToken",
  "ticket",
  "origin",
  "url",
  "endpoint",
  "peerUrl",
  "host",
  "deviceId",
  "hubId",
  "name",
  "displayName",
  "serverName",
  "deviceName",
  "platform",
  "port",
  "publicWsUrl",
  "publicUrl",
  "publicHttpUrl",
  "lan",
  "lanAddresses",
  "ipv6",
  "ipv6Addresses",
  "temp",
  "isTemporaryTunnel",
  "mode",
  "exp",
  "expiresAt",
  "key",
  "secret",
]);

function isLoopbackHostname(hostname) {
  const clean = String(hostname || "").trim().toLowerCase();
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1" || clean === "[::1]";
}

function hasUnsafeStringContent(val) {
  const s = String(val ?? "");
  return FORBIDDEN_VALUE_RE.test(s) || FORBIDDEN_EXPR_RE.test(s) || FORBIDDEN_SCHEME_RE.test(s);
}

export function isSafeLocalMcpOrigin(raw) {
  const clean = String(raw ?? "").trim();
  if (!clean || clean.length > 512 || hasUnsafeStringContent(clean)) return false;
  try {
    const parsed = new URL(clean);
    if (parsed.username || parsed.password) return false;
    if (!parsed.host || !parsed.origin || parsed.origin === "null") return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

function normalizeSafeOriginOrUrl(raw) {
  const clean = String(raw ?? "").trim();
  if (!isSafeLocalMcpOrigin(clean)) return "";
  try {
    const parsed = new URL(clean);
    return parsed.origin;
  } catch {
    return "";
  }
}

function normalizeSafeWsUrl(raw) {
  const clean = String(raw ?? "").trim();
  if (!clean || clean.length > 512 || hasUnsafeStringContent(clean)) return "";
  try {
    const parsed = new URL(clean);
    if (parsed.username || parsed.password) return "";
    if (!parsed.host || !parsed.hostname) return "";
    if (parsed.protocol === "wss:") return `wss://${parsed.host}`;
    if (parsed.protocol === "ws:" && isLoopbackHostname(parsed.hostname)) return `ws://${parsed.host}`;
    if (parsed.protocol === "https:") return `wss://${parsed.host}`;
    if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return `ws://${parsed.host}`;
    return "";
  } catch {
    return "";
  }
}

function wsOriginToHttpOrigin(rawWsUrl) {
  const clean = normalizeSafeWsUrl(rawWsUrl);
  if (!clean) return "";
  if (clean.startsWith("wss://")) return `https://${clean.slice("wss://".length)}`;
  if (clean.startsWith("ws://")) return `http://${clean.slice("ws://".length)}`;
  return "";
}

function normalizeSafeEndpointList(rawVal) {
  const parts = Array.isArray(rawVal)
    ? rawVal.map((item) => String(item ?? "").trim()).filter(Boolean)
    : String(rawVal ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
  if (parts.length > 16) return null;
  const out = [];
  const seen = new Set();
  for (const entry of parts) {
    if (hasUnsafeStringContent(entry) || !SAFE_ENDPOINT_ADDR_RE.test(entry)) return null;
    if (entry.includes(":")) {
      const portMatch = entry.match(/:(\d+)$/);
      if (portMatch && !entry.endsWith("]")) {
        const port = Number(portMatch[1]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      }
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

function normalizeSafeHost(raw) {
  const clean = String(raw ?? "").trim();
  if (!clean || clean.length > 255 || hasUnsafeStringContent(clean)) return "";
  if (!SAFE_HOST_RE.test(clean)) return "";
  if (clean.includes(":")) {
    const portPart = clean.split(":").pop();
    if (!clean.endsWith("]") && portPart) {
      const port = Number(portPart);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return "";
    }
  }
  return clean;
}

function encodeBase64UrlUtf8(text) {
  const bytes = new TextEncoder().encode(String(text));
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64UrlUtf8(b64u) {
  const raw = String(b64u || "").trim();
  if (!BARE_B64U_TOKEN_RE.test(raw)) return null;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
    const bin = atob(padded);
    if (!bin || bin.length > MAX_PAYLOAD_BYTES) return null;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function tryDecodeCompactJsonToken(segment) {
  const text = decodeBase64UrlUtf8(segment);
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { invalidObject: true };
    }
    return { obj: parsed };
  } catch {
    return null;
  }
}

function sanitizePayloadEntries(rawObj) {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    return { ok: false, error: "invalid_payload_object" };
  }
  const clean = {};
  const keys = Object.keys(rawObj);
  if (keys.length > 32) {
    return { ok: false, error: "too_many_payload_fields" };
  }
  for (const key of keys) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || !SAFE_KEY_RE.test(key)) {
      return { ok: false, error: `invalid_field_key:${key}` };
    }
    const rawVal = rawObj[key];
    if (rawVal === undefined || rawVal === null || rawVal === "") continue;
    if (key === "lanAddresses" || key === "ipv6Addresses") {
      if (!Array.isArray(rawVal)) return { ok: false, error: `invalid_${key}` };
      const list = normalizeSafeEndpointList(rawVal);
      if (!list) return { ok: false, error: `invalid_${key}` };
      if (list.length > 0) {
        clean[key === "lanAddresses" ? "lan" : "ipv6"] = list.join(",");
      }
      continue;
    }
    if (typeof rawVal === "object") {
      return { ok: false, error: `nested_object_disallowed:${key}` };
    }
    const strVal = String(rawVal).trim();
    if (!strVal) continue;
    if (strVal.length > 2048 || hasUnsafeStringContent(strVal)) {
      return { ok: false, error: `unsafe_field_value:${key}` };
    }

    if (key === "code") {
      if (!SAFE_CODE_RE.test(strVal)) return { ok: false, error: "invalid_code" };
      clean.code = strVal;
    } else if (key === "token" || key === "inviteToken" || key === "ticket") {
      if (!SAFE_TOKEN_RE.test(strVal)) return { ok: false, error: `invalid_${key}` };
      clean[key === "token" ? "token" : key] = strVal;
    } else if (key === "origin" || key === "url" || key === "endpoint" || key === "peerUrl") {
      const normalized = normalizeSafeOriginOrUrl(strVal);
      if (!normalized) return { ok: false, error: `invalid_${key}` };
      clean[key] = normalized;
    } else if (key === "publicWsUrl" || key === "publicUrl") {
      const normalizedWs = normalizeSafeWsUrl(strVal);
      if (!normalizedWs) return { ok: false, error: `invalid_${key}` };
      clean[key] = normalizedWs;
    } else if (key === "publicHttpUrl") {
      const normalizedHttp = normalizeSafeOriginOrUrl(strVal);
      if (!normalizedHttp) return { ok: false, error: "invalid_publicHttpUrl" };
      clean.publicHttpUrl = normalizedHttp;
    } else if (key === "lan" || key === "ipv6") {
      const list = normalizeSafeEndpointList(strVal);
      if (!list) return { ok: false, error: `invalid_${key}` };
      if (list.length > 0) clean[key] = list.join(",");
    } else if (key === "host") {
      const normalizedHost = normalizeSafeHost(strVal);
      if (!normalizedHost) return { ok: false, error: "invalid_host" };
      clean.host = normalizedHost;
    } else if (key === "deviceId") {
      if (!SAFE_DEVICE_ID_RE.test(strVal)) return { ok: false, error: "invalid_device_id" };
      clean.deviceId = strVal;
    } else if (key === "hubId") {
      if (!SAFE_DEVICE_ID_RE.test(strVal)) return { ok: false, error: "invalid_hub_id" };
      clean.hubId = strVal;
    } else if (key === "platform") {
      if (!SAFE_PLATFORM_RE.test(strVal)) return { ok: false, error: "invalid_platform" };
      clean.platform = strVal;
    } else if (key === "port") {
      const portNum = Number(strVal);
      if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
        return { ok: false, error: "invalid_port" };
      }
      if (portNum > 0) clean.port = portNum;
    } else if (key === "temp" || key === "isTemporaryTunnel") {
      if (!/^(?:0|1|true|false)$/i.test(strVal)) return { ok: false, error: `invalid_${key}` };
      clean.temp = strVal === "1" || strVal.toLowerCase() === "true" ? "1" : "0";
    } else if (key === "name" || key === "displayName" || key === "serverName" || key === "deviceName") {
      if (strVal.length > 80) return { ok: false, error: `invalid_${key}` };
      clean[key] = strVal;
    } else if (key === "mode") {
      if (!SAFE_MODE_RE.test(strVal)) return { ok: false, error: "invalid_mode" };
      clean.mode = strVal;
    } else if (key === "key" || key === "secret") {
      if (!SAFE_TOKEN_RE.test(strVal)) return { ok: false, error: `invalid_${key}` };
      clean[key] = strVal;
    } else if (key === "v") {
      if (!/^[A-Za-z0-9._-]{1,16}$/.test(strVal)) return { ok: false, error: "invalid_version" };
      clean.v = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : strVal;
    } else if (key === "exp" || key === "expiresAt") {
      if (typeof rawVal === "number") {
        if (!Number.isFinite(rawVal) || rawVal < 0) return { ok: false, error: `invalid_${key}` };
        clean[key] = rawVal;
      } else if (/^\d{1,16}$/.test(strVal) || /^\d{4}-\d{2}-\d{2}T[0-9:.+-]+Z?$/i.test(strVal)) {
        clean[key] = strVal;
      } else {
        return { ok: false, error: `invalid_${key}` };
      }
    } else if (!KNOWN_PAYLOAD_KEYS.has(key)) {
      if (strVal.length > 256 || !/^[A-Za-z0-9._~:/?#@!+,=-]+$/.test(strVal)) {
        return { ok: false, error: `unsafe_extra_field:${key}` };
      }
      clean[key] = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : strVal;
    }
  }
  return { ok: true, payload: clean };
}

function buildCanonicalProtocolUriFromValidated(payload, { compactToken = "", compact = false } = {}) {
  const resolvedOrigin =
    payload.origin ||
    payload.url ||
    payload.endpoint ||
    payload.peerUrl ||
    payload.publicHttpUrl ||
    wsOriginToHttpOrigin(payload.publicWsUrl || payload.publicUrl || "") ||
    "";
  const hasOrigin = Boolean(resolvedOrigin);
  const extraKeys = Object.keys(payload).filter((k) => k !== "code" && k !== "token" && k !== "origin" && k !== "host");

  if (compact) {
    const encoded = encodeBase64UrlUtf8(JSON.stringify(payload));
    return `${LOCALMCP_PROTOCOL_SCHEME}://join/${encoded}`;
  }

  if (compactToken) {
    const base = `${LOCALMCP_PROTOCOL_SCHEME}://join/${encodeURIComponent(compactToken)}`;
    const q = new URLSearchParams();
    if (resolvedOrigin && !payload._originInCompactToken) {
      q.set("origin", resolvedOrigin);
    }
    if (payload.host && !resolvedOrigin && !payload._hostInCompactToken) {
      q.set("host", payload.host);
    }
    const qs = q.toString();
    return qs ? `${base}?${qs}` : base;
  }

  const singleToken = payload.token || payload.code || "";
  if (singleToken && !hasOrigin && !payload.host && extraKeys.length === 0) {
    return `${LOCALMCP_PROTOCOL_SCHEME}://join/${encodeURIComponent(singleToken)}`;
  }

  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(payload)) {
    if (k.startsWith("_") || v === undefined || v === "") continue;
    params.set(k, String(v));
  }
  return `${LOCALMCP_PROTOCOL_SCHEME}://join?${params.toString()}`;
}

function buildWebJoinUrlFromValidated(payload, { originOverride = "", compact = false, compactToken = "" } = {}) {
  let baseOrigin = normalizeSafeOriginOrUrl(
    originOverride ||
      payload.origin ||
      payload.url ||
      payload.endpoint ||
      payload.peerUrl ||
      payload.publicHttpUrl ||
      wsOriginToHttpOrigin(payload.publicWsUrl || payload.publicUrl || "") ||
      ""
  );
  if (!baseOrigin && payload.host) {
    const candidateProto = isLoopbackHostname(payload.host.split(":")[0]) ? "http" : "https";
    baseOrigin = normalizeSafeOriginOrUrl(`${candidateProto}://${payload.host}`);
  }
  if (!baseOrigin) return "";

  const cleanPayload = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!k.startsWith("_")) cleanPayload[k] = v;
  }

  if (compact) {
    const encoded = encodeBase64UrlUtf8(JSON.stringify(cleanPayload));
    return `${baseOrigin}/join/${encoded}`;
  }

  if (compactToken) {
    return `${baseOrigin}/join/${encodeURIComponent(compactToken)}`;
  }

  const singleToken = cleanPayload.token || cleanPayload.code || "";
  const extraKeys = Object.keys(cleanPayload).filter(
    (k) => k !== "code" && k !== "token" && k !== "origin" && k !== "host"
  );
  if (singleToken && extraKeys.length === 0) {
    return `${baseOrigin}/join/${encodeURIComponent(singleToken)}`;
  }

  const encoded = encodeBase64UrlUtf8(JSON.stringify(cleanPayload));
  return `${baseOrigin}/join/${encoded}`;
}

function failParse(error) {
  return {
    ok: false,
    error,
    scheme: "",
    action: "",
    format: "",
    uri: "",
    protocolUri: "",
    webUrl: "",
    code: "",
    token: "",
    origin: "",
    host: "",
    deviceId: "",
    name: "",
    payload: null,
    params: null,
  };
}

export function parseLocalMcpUri(raw, options = {}) {
  if (typeof raw !== "string") return failParse("not_a_string");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URI_LENGTH) return failParse("empty_or_too_long");
  if (hasUnsafeStringContent(trimmed)) return failParse("unsafe_characters");

  let parsedUrl;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return failParse("invalid_url_syntax");
  }

  if (parsedUrl.username || parsedUrl.password) {
    return failParse("embedded_credentials_disallowed");
  }

  const scheme = parsedUrl.protocol.replace(/:$/, "").toLowerCase();
  let sourceFormat = "";
  let pathToken = "";
  let urlOrigin = "";
  let urlHost = "";

  if (scheme === LOCALMCP_PROTOCOL_SCHEME) {
    if (parsedUrl.hostname.toLowerCase() !== "join") {
      return failParse("unsupported_protocol_action");
    }
    if (parsedUrl.port) {
      return failParse("unexpected_protocol_port");
    }
    sourceFormat = "protocol";
    const rawPath = parsedUrl.pathname.replace(/^\/+/, "");
    if (rawPath.includes("/")) {
      return failParse("invalid_protocol_path");
    }
    if (rawPath) {
      try {
        pathToken = decodeURIComponent(rawPath);
      } catch {
        return failParse("malformed_path_encoding");
      }
      if (!SAFE_TOKEN_RE.test(pathToken) || hasUnsafeStringContent(pathToken)) {
        return failParse("unsafe_path_token");
      }
    }
  } else if (scheme === "https" || (scheme === "http" && isLoopbackHostname(parsedUrl.hostname))) {
    const rawAuthority = trimmed.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0];
    if (!normalizeSafeHost(rawAuthority)) {
      return failParse("invalid_web_host");
    }
    const segments = parsedUrl.pathname.split("/").filter(Boolean);
    if (segments[0] !== "join" || segments.length > 2) {
      return failParse("unsupported_web_route");
    }
    sourceFormat = "web";
    urlOrigin = normalizeSafeOriginOrUrl(parsedUrl.origin);
    urlHost = normalizeSafeHost(parsedUrl.host);
    if (!urlOrigin) return failParse("invalid_web_origin");
    if (segments.length === 2) {
      try {
        pathToken = decodeURIComponent(segments[1]);
      } catch {
        return failParse("malformed_path_encoding");
      }
      if (!SAFE_TOKEN_RE.test(pathToken) || hasUnsafeStringContent(pathToken)) {
        return failParse("unsafe_path_token");
      }
    }
  } else {
    return failParse("unsupported_scheme");
  }

  if (parsedUrl.hash && parsedUrl.hash.length > 1) {
    return failParse("unexpected_hash_fragment");
  }

  const rawMerged = {};
  let originInCompactToken = false;
  let hostInCompactToken = false;
  let compactTokenUsed = "";

  if (pathToken) {
    const compactDecoded = tryDecodeCompactJsonToken(pathToken);
    if (compactDecoded?.invalidObject) {
      return failParse("invalid_compact_payload");
    }
    if (compactDecoded?.obj) {
      compactTokenUsed = pathToken;
      for (const [k, v] of Object.entries(compactDecoded.obj)) {
        if (FORBIDDEN_PROTO_KEYS.has(k)) return failParse("forbidden_payload_key");
        rawMerged[k] = v;
      }
      originInCompactToken = Boolean(rawMerged.origin || rawMerged.url || rawMerged.endpoint || rawMerged.peerUrl);
      hostInCompactToken = Boolean(rawMerged.host);
    } else {
      rawMerged.code = pathToken;
      compactTokenUsed = pathToken;
    }
  }

  for (const [k, v] of parsedUrl.searchParams.entries()) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) return failParse("forbidden_query_key");
    if (!SAFE_KEY_RE.test(k)) return failParse("invalid_query_key");
    if (hasUnsafeStringContent(v)) return failParse("unsafe_query_value");
    if (k === "p" || k === "payload") {
      const compactQuery = tryDecodeCompactJsonToken(v);
      if (!compactQuery || compactQuery.invalidObject || !compactQuery.obj) {
        return failParse("invalid_query_payload");
      }
      for (const [pk, pv] of Object.entries(compactQuery.obj)) {
        if (FORBIDDEN_PROTO_KEYS.has(pk)) return failParse("forbidden_payload_key");
        rawMerged[pk] = pv;
      }
    } else {
      rawMerged[k] = v;
    }
  }

  if (sourceFormat === "web") {
    const hasEmbeddedRoute = Boolean(
      rawMerged.origin ||
        rawMerged.url ||
        rawMerged.endpoint ||
        rawMerged.peerUrl ||
        rawMerged.publicHttpUrl ||
        rawMerged.publicWsUrl ||
        rawMerged.publicUrl
    );
    if (!hasEmbeddedRoute && urlOrigin) {
      rawMerged.origin = urlOrigin;
    }
    if (!rawMerged.host && urlHost && !hasEmbeddedRoute) {
      rawMerged.host = urlHost;
    }
  } else if (options?.fallbackOrigin) {
    const fallbackOrigin = normalizeSafeOriginOrUrl(options.fallbackOrigin);
    if (fallbackOrigin && !rawMerged.origin && !rawMerged.url && !rawMerged.endpoint && !rawMerged.peerUrl) {
      rawMerged.origin = fallbackOrigin;
      try {
        rawMerged.host = rawMerged.host || new URL(fallbackOrigin).host;
      } catch {}
    }
  }

  const sanitized = sanitizePayloadEntries(rawMerged);
  if (!sanitized.ok) {
    return failParse(sanitized.error);
  }
  const payload = sanitized.payload;

  const hasTarget = Boolean(
    payload.code ||
      payload.token ||
      payload.inviteToken ||
      payload.ticket ||
      payload.origin ||
      payload.url ||
      payload.endpoint ||
      payload.peerUrl ||
      payload.publicHttpUrl ||
      payload.publicWsUrl ||
      payload.publicUrl ||
      payload.lan ||
      payload.ipv6 ||
      payload.host ||
      payload.deviceId ||
      payload.hubId
  );
  if (!hasTarget) {
    return failParse("missing_join_payload");
  }

  const resolvedOrigin =
    payload.origin ||
    payload.url ||
    payload.endpoint ||
    payload.peerUrl ||
    payload.publicHttpUrl ||
    wsOriginToHttpOrigin(payload.publicWsUrl || payload.publicUrl || "") ||
    "";
  let resolvedHost = payload.host || "";
  if (!resolvedHost && resolvedOrigin) {
    try {
      resolvedHost = new URL(resolvedOrigin).host;
    } catch {}
  }

  const protoInput = {
    ...payload,
    _originInCompactToken: originInCompactToken,
    _hostInCompactToken: hostInCompactToken,
  };
  const protocolUri = buildCanonicalProtocolUriFromValidated(protoInput, {
    compactToken: compactTokenUsed,
  });
  const webUrl = buildWebJoinUrlFromValidated(payload, {
    compactToken: compactTokenUsed,
  });

  const resolvedToken = payload.token || payload.inviteToken || payload.ticket || pathToken || "";
  return {
    ok: true,
    error: "",
    scheme,
    action: "join",
    format: sourceFormat,
    uri: protocolUri,
    protocolUri,
    webUrl,
    code: payload.code || payload.token || payload.inviteToken || payload.ticket || "",
    token: resolvedToken,
    origin: resolvedOrigin,
    host: resolvedHost,
    deviceId: payload.deviceId || payload.hubId || "",
    name: payload.name || payload.displayName || payload.deviceName || payload.serverName || "",
    payload,
    params: { ...payload },
  };
}

export function buildLocalMcpJoinUri(payload, options = {}) {
  const format = String(options?.format || "protocol").trim().toLowerCase();
  const compact = Boolean(options?.compact || options?.mode === "compact");
  const webOrigin = options?.webOrigin || options?.baseUrl || "";

  let cleanPayload = null;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) throw new Error("Missing join payload");
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      const parsed = parseLocalMcpUri(trimmed, { fallbackOrigin: webOrigin });
      if (!parsed.ok) {
        throw new Error(`Invalid LocalMCP join URI: ${parsed.error}`);
      }
      cleanPayload = parsed.payload;
    } else {
      const sanitized = sanitizePayloadEntries({ code: trimmed });
      if (!sanitized.ok) {
        throw new Error(`Invalid join code: ${sanitized.error}`);
      }
      cleanPayload = sanitized.payload;
    }
  } else if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const sanitized = sanitizePayloadEntries(payload);
    if (!sanitized.ok) {
      throw new Error(`Invalid join payload: ${sanitized.error}`);
    }
    cleanPayload = sanitized.payload;
  } else {
    throw new Error("Join payload must be a string or plain object");
  }

  if (webOrigin && !cleanPayload.origin && !cleanPayload.url && !cleanPayload.endpoint && !cleanPayload.peerUrl) {
    const norm = normalizeSafeOriginOrUrl(webOrigin);
    if (!norm) throw new Error("Invalid webOrigin");
    cleanPayload.origin = norm;
  }

  const hasTarget = Boolean(
    cleanPayload.code ||
      cleanPayload.token ||
      cleanPayload.inviteToken ||
      cleanPayload.ticket ||
      cleanPayload.origin ||
      cleanPayload.url ||
      cleanPayload.endpoint ||
      cleanPayload.peerUrl ||
      cleanPayload.publicHttpUrl ||
      cleanPayload.publicWsUrl ||
      cleanPayload.publicUrl ||
      cleanPayload.lan ||
      cleanPayload.ipv6 ||
      cleanPayload.host ||
      cleanPayload.deviceId ||
      cleanPayload.hubId
  );
  if (!hasTarget) {
    throw new Error("Join payload is empty");
  }

  if (format === "https" || format === "http" || format === "web") {
    const webUrl = buildWebJoinUrlFromValidated(cleanPayload, {
      originOverride: webOrigin,
      compact,
    });
    if (!webUrl) {
      throw new Error("Cannot build web join URL without origin or host");
    }
    return webUrl;
  }

  return buildCanonicalProtocolUriFromValidated(cleanPayload, { compact });
}

function stripOuterMatchedToken(token) {
  let s = String(token || "").replace(/[.,!?。，！？、）】」』]+$/g, "");
  if (!s) return "";
  const pairs = [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
    ["<", ">"],
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
  ];
  let trimmedPair = true;
  while (trimmedPair && s.length > 2) {
    trimmedPair = false;
    for (const [open, close] of pairs) {
      if (s.startsWith(open) && s.endsWith(close)) {
        s = s.slice(1, -1).replace(/[.,!?。，！？、）】」』]+$/g, "");
        trimmedPair = true;
        break;
      }
    }
  }
  return s;
}

export function extractLocalMcpMatchesFromText(text, options = {}) {
  const rawText = String(text ?? "");
  if (!rawText || rawText.length > MAX_TEXT_SCAN_LENGTH) return [];

  const matches = [];
  const seenUris = new Set();
  const tokens = rawText
    .split(/[\s\u3000-\u303f\uff00-\uffef\u4e00-\u9fff\u3040-\u30ff]+/)
    .filter(Boolean);

  for (const rawToken of tokens) {
    const candidateStart = rawToken.search(/(?:localmcp:\/\/|https?:\/\/)/i);
    if (candidateStart < 0) continue;

    let candidate = rawToken.slice(candidateStart);
    candidate = candidate.replace(/[.,!?。，！？、）】」』]+$/g, "");
    const prevChar = candidateStart > 0 ? rawToken[candidateStart - 1] : "";
    const pairMap = { "(": ")", "[": "]", "{": "}", "<": ">", '"': '"', "'": "'", "`": "`" };
    if (prevChar && pairMap[prevChar] && candidate.endsWith(pairMap[prevChar])) {
      candidate = candidate.slice(0, -1);
    }
    candidate = stripOuterMatchedToken(candidate);
    if (!candidate) continue;

    const parsed = parseLocalMcpUri(candidate, options);
    if (!parsed.ok) continue;
    if (seenUris.has(parsed.protocolUri)) continue;
    seenUris.add(parsed.protocolUri);
    matches.push({
      matchedText: candidate,
      ...parsed,
    });
  }

  return matches;
}

export function extractLocalMcpUriFromText(text, options = {}) {
  const matches = extractLocalMcpMatchesFromText(text, options);
  if (matches.length === 0) return null;
  if (options?.returnParsed) return matches[0];
  return matches[0].protocolUri;
}

export function toLocalMcpProtocolUri(raw, options = {}) {
  const parsed = parseLocalMcpUri(raw, options);
  return parsed.ok ? parsed.protocolUri : "";
}

export function toLocalMcpWebUrl(raw, originOverride = "", options = {}) {
  const parsed = parseLocalMcpUri(raw, options);
  if (!parsed.ok) return "";
  if (originOverride) {
    try {
      return buildLocalMcpJoinUri(parsed.payload, {
        ...options,
        format: "web",
        webOrigin: originOverride,
      });
    } catch {
      return "";
    }
  }
  return parsed.webUrl;
}

export function buildPairingUri(payload = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Pairing payload must be an object");
  }
  const normalized = {
    v: Number(payload.v || 1) || 1,
    hubId: String(payload.hubId || payload.deviceId || "").trim(),
  };
  if (payload.name || payload.displayName) {
    normalized.name = String(payload.name || payload.displayName).trim();
  }
  if (payload.platform) normalized.platform = String(payload.platform).trim();
  if (Number(payload.port || 0) > 0) normalized.port = Number(payload.port);
  if (payload.publicWsUrl) normalized.publicWsUrl = String(payload.publicWsUrl).trim();
  if (payload.publicHttpUrl) normalized.publicHttpUrl = String(payload.publicHttpUrl).trim();
  if (Array.isArray(payload.lanAddresses) && payload.lanAddresses.length > 0) {
    normalized.lan = payload.lanAddresses.join(",");
  } else if (payload.lan) {
    normalized.lan = String(payload.lan).trim();
  }
  if (Array.isArray(payload.ipv6Addresses) && payload.ipv6Addresses.length > 0) {
    normalized.ipv6 = payload.ipv6Addresses.join(",");
  } else if (payload.ipv6) {
    normalized.ipv6 = String(payload.ipv6).trim();
  }
  normalized.token = String(payload.token || payload.inviteToken || payload.ticket || "").trim();
  if (payload.expiresAt || payload.exp) normalized.exp = payload.expiresAt || payload.exp;
  normalized.temp = payload.isTemporaryTunnel ? "1" : "0";
  return buildLocalMcpJoinUri(normalized);
}

export function parsePairingUri(rawInput, options = {}) {
  const parsed = parseLocalMcpUri(rawInput, options);
  if (!parsed.ok) {
    throw new Error(`Invalid pairing URI: ${parsed.error}`);
  }
  const p = parsed.payload || {};
  const hubId = String(p.hubId || p.deviceId || "").trim();
  const token = String(p.token || p.inviteToken || p.ticket || p.code || "").trim();
  if (!hubId || !token) {
    throw new Error("Pairing payload missing hubId or pairing token.");
  }
  const lanAddresses = String(p.lan || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const ipv6Addresses = String(p.ipv6 || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const tempRaw = String(p.temp ?? "0").trim().toLowerCase();
  return {
    v: Number(p.v || 1) || 1,
    hubId,
    name: String(p.name || p.displayName || p.deviceName || p.serverName || "").trim(),
    platform: String(p.platform || "").trim(),
    port: Number(p.port || 0) || 0,
    publicWsUrl: String(p.publicWsUrl || p.publicUrl || "").trim(),
    publicHttpUrl: String(p.publicHttpUrl || p.origin || "").trim(),
    lanAddresses,
    ipv6Addresses,
    token,
    expiresAt: Number(p.exp || p.expiresAt || 0) || 0,
    isTemporaryTunnel: tempRaw === "1" || tempRaw === "true",
  };
}

export function buildPeerJoinRequestBody(parsed) {
  if (!parsed || !parsed.ok) return null;
  const p = parsed.payload || {};
  const tokenVal = String(p.token || p.inviteToken || p.ticket || parsed.token || "").trim();
  const isFullPeerInvite = Boolean(
    (p.hubId || p.deviceId) && (tokenVal || p.token || p.inviteToken || p.ticket)
  );
  const hasEndpointHints = Boolean(
    p.lan ||
      p.lanAddresses ||
      p.ipv6 ||
      p.ipv6Addresses ||
      p.publicWsUrl ||
      p.publicUrl ||
      p.publicHttpUrl
  );
  const shortCodeMatch =
    typeof parsed.code === "string" && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(parsed.code.trim())
      ? parsed.code.trim().toUpperCase()
      : "";
  const uriForJoin = !isFullPeerInvite && shortCodeMatch ? shortCodeMatch : parsed.protocolUri;
  const targetOrigin = !isFullPeerInvite || !hasEndpointHints ? parsed.origin || "" : "";
  return {
    uri: uriForJoin,
    code: parsed.code,
    token: parsed.token,
    targetOrigin,
    origin: parsed.origin,
    host: parsed.host,
    deviceId: parsed.deviceId,
    name: parsed.name,
    payload: parsed.payload,
  };
}
