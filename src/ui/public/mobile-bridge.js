const EMBEDDED_SHELL_HOST = "appassets.androidplatform.net";

function getNativeBridge() {
  if (typeof window === "undefined") return null;
  const bridge = window.mcpMobile;
  return bridge && typeof bridge === "object" ? bridge : null;
}

export function isAndroidMobileShell() {
  return Boolean(getNativeBridge());
}

export function isEmbeddedAndroidShell() {
  if (typeof window === "undefined") return false;
  const host = String(window.location?.hostname || "").toLowerCase();
  return host === EMBEDDED_SHELL_HOST && isAndroidMobileShell();
}

export function readActiveMobileDevice() {
  if (!isAndroidMobileShell()) return null;
  const bridge = getNativeBridge();
  try {
    const raw = typeof bridge.getActiveDeviceJson === "function" ? bridge.getActiveDeviceJson() : "";
    if (raw) {
      const parsed = JSON.parse(String(raw));
      if (parsed && typeof parsed === "object" && parsed.origin) {
        return {
          deviceId: String(parsed.deviceId || ""),
          alias: String(parsed.alias || ""),
          origin: String(parsed.origin || "").replace(/\/+$/, ""),
          publicUrl: String(parsed.publicUrl || "").replace(/\/+$/, ""),
          lanCandidates: Array.isArray(parsed.lanCandidates) ? parsed.lanCandidates : [],
          token: String(parsed.token || ""),
          peerToken: String(parsed.peerToken || ""),
          lastActiveAt: Number(parsed.lastActiveAt || 0),
        };
      }
    }
    const baseUrl = String(
      typeof bridge.getApiBaseUrl === "function" ? bridge.getApiBaseUrl() : bridge.apiBaseUrl || ""
    )
      .trim()
      .replace(/\/+$/, "");
    if (!baseUrl) return null;
    return {
      deviceId: "",
      alias: "",
      origin: baseUrl,
      publicUrl: "",
      lanCandidates: [],
      token: String(typeof bridge.getAuthToken === "function" ? bridge.getAuthToken() : bridge.authToken || ""),
      peerToken: "",
      lastActiveAt: Date.now(),
    };
  } catch {
    return null;
  }
}

export function normalizeMobileEndpointOrigin(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw || !/^https?:\/\/[^/\s]+/i.test(raw)) return "";
  try {
    const parsed = new URL(raw);
    return parsed.origin.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function collectMobileEndpointCandidates(device = readActiveMobileDevice()) {
  if (!device || typeof device !== "object") return [];
  const seen = new Set();
  const out = [];
  const pushOrigin = (candidate) => {
    const norm = normalizeMobileEndpointOrigin(candidate);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  pushOrigin(device.origin);
  if (Array.isArray(device.lanCandidates)) {
    for (const lan of device.lanCandidates) {
      pushOrigin(lan);
    }
  }
  pushOrigin(device.publicUrl);
  return out;
}

export function selectMobileDeviceEndpoint(deviceId, preferredOrigin) {
  const bridge = getNativeBridge();
  if (!bridge) return false;
  const cleanId = String(deviceId || "").trim();
  const cleanOrigin = normalizeMobileEndpointOrigin(preferredOrigin);
  if (!cleanOrigin) return false;
  try {
    if (typeof bridge.selectDevice === "function" && cleanId) {
      return Boolean(bridge.selectDevice(cleanId, cleanOrigin));
    }
    if ("apiBaseUrl" in bridge) {
      bridge.apiBaseUrl = cleanOrigin;
      return true;
    }
  } catch {}
  return false;
}

export function syncMobileTheme(mode, isDark) {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.syncTheme !== "function") return;
  const bgHex = isDark ? "#111110" : "#f5f4f1";
  try {
    bridge.syncTheme(String(mode || "auto"), Boolean(isDark), bgHex);
  } catch {}
}

export function triggerMobileHapticTick() {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.hapticTick !== "function") return;
  try {
    bridge.hapticTick();
  } catch {}
}

export function notifyMobileSystem({ title = "", body = "", sessionId = "", kind = "done" } = {}) {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.notify !== "function") return false;
  const cleanTitle = String(title || "LocalMCP").trim();
  const cleanBody = String(body || "").trim();
  if (!cleanBody) return false;
  try {
    bridge.notify(cleanTitle, cleanBody, String(sessionId || ""), String(kind || "done"));
    return true;
  } catch {
    return false;
  }
}

export function openMobileConnectScreen(reason = "") {
  const bridge = getNativeBridge();
  if (bridge && typeof bridge.openConnectScreen === "function") {
    try {
      bridge.openConnectScreen(String(reason || ""));
      return true;
    } catch {}
  }
  if (isEmbeddedAndroidShell()) {
    window.location.href = "/connect.html";
    return true;
  }
  return false;
}

export function notifyMobileAuthExpired() {
  const bridge = getNativeBridge();
  const dev = readActiveMobileDevice();
  if (bridge && typeof bridge.onAuthExpired === "function") {
    try {
      bridge.onAuthExpired(dev?.deviceId || "");
      return true;
    } catch {}
  }
  return openMobileConnectScreen("auth_expired");
}

export async function exportBlobUrlToNative(
  blobUrl,
  fileName = "download.bin",
  mimeType = "application/octet-stream"
) {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.saveBase64Download !== "function") return false;
  try {
    const res = await fetch(String(blobUrl || ""));
    const blob = await res.blob();
    const resolvedMime = String(mimeType || blob.type || "application/octet-stream");
    const b64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = String(reader.result || "");
        const commaIdx = result.indexOf(",");
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = () => reject(reader.error || new Error("blob_read_failed"));
      reader.readAsDataURL(blob);
    });
    return Boolean(bridge.saveBase64Download(String(b64 || ""), String(fileName || "download.bin"), resolvedMime));
  } catch {
    return false;
  }
}
