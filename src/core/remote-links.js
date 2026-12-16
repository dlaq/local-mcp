export function normalizeHttpOrigin(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (!u.host || !u.origin || u.origin === "null") return "";
    if (u.username || u.password) return "";
    return u.origin;
  } catch {
    return "";
  }
}

export function extractRequestOrigin(req, fallbackPort = 8787) {
  const headers = req?.headers || {};
  const rawProto = String(headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const proto = rawProto === "http" || rawProto === "https" ? rawProto : req?.socket?.encrypted ? "https" : "http";
  const rawHost = String(headers["x-forwarded-host"] || headers.host || "").split(",")[0].trim();
  if (!rawHost) {
    const port = Number(fallbackPort || 8787) || 8787;
    return `http://127.0.0.1:${port}`;
  }
  return normalizeHttpOrigin(`${proto}://${rawHost}`);
}

function isLoopbackOriginUrl(originStr) {
  try {
    const host = new URL(originStr).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function resolveWorkbenchOrigin({ config, authContext = null } = {}) {
  const reqOrigin = normalizeHttpOrigin(authContext?.requestOrigin || "");
  if (reqOrigin && !isLoopbackOriginUrl(reqOrigin)) {
    return reqOrigin;
  }
  const publicOrigin = normalizeHttpOrigin(config?.state?.publicMcpUrl || "");
  if (publicOrigin) {
    return publicOrigin;
  }
  if (reqOrigin) {
    return reqOrigin;
  }
  const port = Number(config?.state?.port || 8787) || 8787;
  return `http://127.0.0.1:${port}`;
}

export function buildRemoteWorkbenchLinks({ config, authContext = null } = {}) {
  const publicOrigin = resolveWorkbenchOrigin({ config, authContext });
  const deviceId = String(config?.state?.deviceId || "").trim();
  const portalUrl = `${publicOrigin}/`;
  const workbenchUrl = deviceId ? `${publicOrigin}/remote/chat/${encodeURIComponent(deviceId)}` : `${publicOrigin}/remote/chat`;
  const sessionUrlTemplate = `${workbenchUrl}/{engine}/session/{sessionId}`;
  return {
    publicOrigin,
    deviceId,
    portalUrl,
    workbenchUrl,
    sessionUrlTemplate,
  };
}

export function buildRemoteSessionUrl({ config, authContext = null, engine = "", sessionId = "" } = {}) {
  const cleanEngine = String(engine || "").trim().toLowerCase();
  const cleanSessionId = String(sessionId || "").trim();
  if (!cleanEngine || !cleanSessionId) return "";
  const { workbenchUrl } = buildRemoteWorkbenchLinks({ config, authContext });
  return `${workbenchUrl}/${encodeURIComponent(cleanEngine)}/session/${encodeURIComponent(cleanSessionId)}`;
}
