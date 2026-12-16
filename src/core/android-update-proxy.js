import { createHash } from "node:crypto";

export const ANDROID_UPDATE_REPO = "dlaq/local-mcp";
export const ANDROID_UPDATE_MAX_APK_BYTES = 8 * 1024 * 1024;
export const ANDROID_UPDATE_MAX_MANIFEST_BYTES = 32 * 1024;
export const ANDROID_UPDATE_DEFAULT_CACHE_TTL_MS = 60 * 1000;
const MAX_REDIRECTS = 5;

const ALLOWED_GITHUB_REDIRECT_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

export const ANDROID_UPDATE_CHANNELS = Object.freeze({
  preview: Object.freeze({
    channel: "preview",
    manifestUrl: `https://github.com/${ANDROID_UPDATE_REPO}/releases/download/preview/android-version.json`,
    apkUrl: `https://github.com/${ANDROID_UPDATE_REPO}/releases/download/preview/LocalMCP-android-preview.apk`,
    apkName: "LocalMCP-android-preview.apk",
  }),
  stable: Object.freeze({
    channel: "stable",
    manifestUrl: `https://github.com/${ANDROID_UPDATE_REPO}/releases/latest/download/android-version.json`,
    apkUrl: `https://github.com/${ANDROID_UPDATE_REPO}/releases/latest/download/LocalMCP-android.apk`,
    apkName: "LocalMCP-android.apk",
  }),
});

export function normalizeAndroidUpdateChannel(raw, { defaultChannel = "preview" } = {}) {
  if (raw === undefined || raw === null) return defaultChannel;
  const clean = String(raw).trim().toLowerCase();
  if (!clean) return defaultChannel;
  if (clean === "preview" || clean === "stable") return clean;
  return null;
}

export const PHASED_PRERELEASE_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)-(alpha|beta|rc)\.([1-9]\d*)$/;

const ANDROID_STAGE_OFFSETS = Object.freeze({
  alpha: 0,
  beta: 33,
  rc: 66,
});

export function validatePhasedPrereleaseSemver(rawVersion) {
  const clean = String(rawVersion || "").trim().replace(/^v/i, "");
  const m = clean.match(PHASED_PRERELEASE_SEMVER_RE);
  if (!m) {
    throw new Error(
      `Invalid SemVer 2.0 phased prerelease "${rawVersion}": expected MAJOR.MINOR.PATCH-(alpha|beta|rc).N with dot-separated positive integer N`
    );
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const stage = m[4];
  const seq = Number(m[5]);
  if (major > 200 || minor > 99 || patch > 49) {
    throw new Error(`SemVer out of Android versionCode bounds: "${rawVersion}"`);
  }
  if (seq < 1 || seq > 33) {
    throw new Error(`Prerelease sequence out of Android slot bounds (1..33 per stage): "${rawVersion}"`);
  }
  return { version: clean, major, minor, patch, stage, seq };
}

function computeAndroidVersionBase(major, minor, patch) {
  if (major > 200 || minor > 99 || patch > 49) {
    throw new Error(`SemVer out of Android versionCode bounds: "${major}.${minor}.${patch}"`);
  }
  return major * 1_000_000 + minor * 10_000 + patch * 200;
}

export function computeStableAndroidVersionCode(rawVersion) {
  const clean = String(rawVersion || "").trim().replace(/^v/i, "");
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) {
    throw new Error(`Invalid stable SemVer for Android versionCode: "${rawVersion}"`);
  }
  const base = computeAndroidVersionBase(Number(m[1]), Number(m[2]), Number(m[3]));
  return base + 100;
}

export function computePrereleaseAndroidVersionCode(rawVersion) {
  const { major, minor, patch, stage, seq } = validatePhasedPrereleaseSemver(rawVersion);
  const base = computeAndroidVersionBase(major, minor, patch);
  return base + ANDROID_STAGE_OFFSETS[stage] + seq;
}

export function computeAndroidVersionCode(rawVersion) {
  const clean = String(rawVersion || "").trim().replace(/^v/i, "");
  if (/^\d+\.\d+\.\d+$/.test(clean)) {
    return computeStableAndroidVersionCode(clean);
  }
  return computePrereleaseAndroidVersionCode(clean);
}

export function isAllowedGitHubReleaseUrl(rawUrl, { isInitial = false } = {}) {
  const input = String(rawUrl || "").trim();
  if (!input || input.length > 2048) return false;
  if (input.includes("\\") || /(?:^|[/?#])\.\.(?:[/?#]|$)/.test(input) || /%2e%2e|%2e\.|\.%2e/i.test(input)) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443") return false;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_GITHUB_REDIRECT_HOSTS.has(host)) return false;

  const rawPath = parsed.pathname || "";
  if (rawPath.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(rawPath) || /%2e%2e/i.test(rawPath)) {
    return false;
  }
  if (host === "github.com") {
    return rawPath.startsWith(`/${ANDROID_UPDATE_REPO}/releases/`);
  }
  if (isInitial) {
    return false;
  }
  return true;
}

export function hasApkZipMagic(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  );
}

export function validateAndroidVersionManifest(raw, { expectedChannel = "" } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid android-version.json: expected JSON object");
  }
  const channel = normalizeAndroidUpdateChannel(raw.channel, { defaultChannel: null });
  if (!channel) {
    throw new Error(`Invalid manifest channel: "${raw.channel}"`);
  }
  if (expectedChannel && channel !== expectedChannel) {
    throw new Error(`Manifest channel mismatch: expected "${expectedChannel}", got "${channel}"`);
  }
  const versionCode = Number(raw.versionCode);
  if (!Number.isInteger(versionCode) || versionCode <= 0 || versionCode > 2_147_483_647) {
    throw new Error(`Invalid manifest versionCode: "${raw.versionCode}"`);
  }
  const versionName = String(raw.versionName || "").trim();
  if (!versionName || versionName.length > 64 || /[\r\n\t\x00-\x1f]/.test(versionName)) {
    throw new Error(`Invalid manifest versionName: "${raw.versionName}"`);
  }
  const apkName = String(raw.apkName || "").trim();
  if (!/^[A-Za-z0-9._-]{1,120}\.apk$/.test(apkName)) {
    throw new Error(`Invalid manifest apkName: "${raw.apkName}"`);
  }
  const downloadUrl = String(raw.downloadUrl || "").trim();
  if (!isAllowedGitHubReleaseUrl(downloadUrl, { isInitial: true }) || !downloadUrl.endsWith(".apk")) {
    throw new Error(`Invalid or disallowed manifest downloadUrl: "${downloadUrl}"`);
  }
  const sha256 = String(raw.sha256 || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`Invalid manifest sha256: "${raw.sha256}"`);
  }
  const sizeBytes = Number(raw.sizeBytes);
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > ANDROID_UPDATE_MAX_APK_BYTES) {
    throw new Error(`Invalid manifest sizeBytes: "${raw.sizeBytes}"`);
  }
  const publishedAt = String(raw.publishedAt || "").trim();
  if (!publishedAt || Number.isNaN(Date.parse(publishedAt))) {
    throw new Error(`Invalid manifest publishedAt: "${raw.publishedAt}"`);
  }
  return {
    channel,
    versionCode,
    versionName,
    apkName,
    downloadUrl,
    sha256,
    sizeBytes,
    publishedAt,
  };
}

export function buildAndroidVersionManifest(fields) {
  return validateAndroidVersionManifest(fields);
}

class ProxyError extends Error {
  constructor(message, { code = "UPSTREAM_ERROR", statusCode = 502 } = {}) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

async function readResponseBufferBounded(res, maxBytes) {
  const declaredLen = Number(res.headers?.get?.("content-length") || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {}
    throw new ProxyError(`Upstream payload exceeds limit (${declaredLen} > ${maxBytes})`, {
      code: "PAYLOAD_TOO_LARGE",
      statusCode: 502,
    });
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw new ProxyError(`Upstream payload exceeds limit (${total} > ${maxBytes})`, {
            code: "PAYLOAD_TOO_LARGE",
            statusCode: 502,
          });
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {}
    }
    return Buffer.concat(chunks, total);
  }

  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new ProxyError(`Upstream payload exceeds limit (${ab.byteLength} > ${maxBytes})`, {
      code: "PAYLOAD_TOO_LARGE",
      statusCode: 502,
    });
  }
  return Buffer.from(ab);
}

export async function fetchAllowlistedAsset(
  initialUrl,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = 15_000,
    maxBytes = ANDROID_UPDATE_MAX_MANIFEST_BYTES,
    accept = "*/*",
  } = {}
) {
  if (typeof fetchImpl !== "function") {
    throw new ProxyError("Fetch API unavailable", { code: "FETCH_UNAVAILABLE", statusCode: 502 });
  }
  if (!isAllowedGitHubReleaseUrl(initialUrl, { isInitial: true })) {
    throw new ProxyError("Disallowed initial update URL", { code: "SSRF_BLOCKED", statusCode: 400 });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 15_000));
  try {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let res;
      try {
        res = await fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          headers: {
            "user-agent": "LocalMCP-AndroidUpdaterProxy/1.0",
            accept,
          },
          signal: controller.signal,
        });
      } catch (err) {
        const isAbort = err?.name === "AbortError";
        throw new ProxyError(isAbort ? "Upstream request timed out" : `Upstream fetch failed: ${err?.message || err}`, {
          code: isAbort ? "UPSTREAM_TIMEOUT" : "UPSTREAM_FETCH_FAILED",
          statusCode: isAbort ? 504 : 502,
        });
      }

      const status = Number(res?.status || 0);
      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        if (hop >= MAX_REDIRECTS) {
          throw new ProxyError("Too many upstream redirects", { code: "TOO_MANY_REDIRECTS", statusCode: 502 });
        }
        const rawLoc = String(res.headers?.get?.("location") || "").trim();
        if (!rawLoc) {
          throw new ProxyError("Redirect missing Location header", { code: "BAD_REDIRECT", statusCode: 502 });
        }
        let nextUrl;
        try {
          nextUrl = new URL(rawLoc, currentUrl).toString();
        } catch {
          throw new ProxyError("Invalid redirect Location URL", { code: "BAD_REDIRECT", statusCode: 502 });
        }
        if (!isAllowedGitHubReleaseUrl(nextUrl, { isInitial: false })) {
          throw new ProxyError("Blocked disallowed redirect host", { code: "SSRF_BLOCKED", statusCode: 502 });
        }
        try {
          await res.body?.cancel?.();
        } catch {}
        currentUrl = nextUrl;
        continue;
      }

      if (status === 404) {
        try {
          await res.body?.cancel?.();
        } catch {}
        throw new ProxyError("Release asset not found on upstream", { code: "UPSTREAM_NOT_FOUND", statusCode: 404 });
      }
      if (status !== 200) {
        try {
          await res.body?.cancel?.();
        } catch {}
        throw new ProxyError(`Unexpected upstream status HTTP ${status}`, { code: "UPSTREAM_HTTP_ERROR", statusCode: 502 });
      }

      const buffer = await readResponseBufferBounded(res, maxBytes);
      return {
        buffer,
        finalUrl: currentUrl,
        contentType: String(res.headers?.get?.("content-type") || ""),
      };
    }
    throw new ProxyError("Redirect loop exhausted", { code: "TOO_MANY_REDIRECTS", statusCode: 502 });
  } finally {
    clearTimeout(timer);
  }
}

export function createAndroidUpdateProxy({
  fetchImpl = globalThis.fetch,
  manifestCacheTtlMs = ANDROID_UPDATE_DEFAULT_CACHE_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const manifestCache = new Map();

  async function fetchManifest(rawChannel, { bypassCache = false } = {}) {
    const channel = normalizeAndroidUpdateChannel(rawChannel, { defaultChannel: null });
    if (!channel) {
      throw new ProxyError("Invalid update channel; expected preview or stable", {
        code: "INVALID_CHANNEL",
        statusCode: 400,
      });
    }
    const nowMs = now();
    if (!bypassCache && manifestCacheTtlMs > 0) {
      const hit = manifestCache.get(channel);
      if (hit && nowMs - hit.fetchedAt < manifestCacheTtlMs) {
        return { ...hit.manifest };
      }
    }

    const cfg = ANDROID_UPDATE_CHANNELS[channel];
    const { buffer } = await fetchAllowlistedAsset(cfg.manifestUrl, {
      fetchImpl,
      timeoutMs: 15_000,
      maxBytes: ANDROID_UPDATE_MAX_MANIFEST_BYTES,
      accept: "application/json",
    });

    let parsed;
    try {
      parsed = JSON.parse(buffer.toString("utf8"));
    } catch {
      throw new ProxyError("Invalid JSON in upstream android-version.json", {
        code: "INVALID_MANIFEST",
        statusCode: 502,
      });
    }

    let manifest;
    try {
      manifest = validateAndroidVersionManifest(parsed, { expectedChannel: channel });
    } catch (err) {
      throw new ProxyError(err.message || "Invalid android-version.json schema", {
        code: "INVALID_MANIFEST",
        statusCode: 502,
      });
    }

    manifestCache.set(channel, { manifest, fetchedAt: nowMs });
    return { ...manifest };
  }

  async function fetchApk(rawChannel) {
    const channel = normalizeAndroidUpdateChannel(rawChannel, { defaultChannel: null });
    if (!channel) {
      throw new ProxyError("Invalid update channel; expected preview or stable", {
        code: "INVALID_CHANNEL",
        statusCode: 400,
      });
    }

    const downloadAndVerify = async (bypassCache) => {
      const manifest = await fetchManifest(channel, { bypassCache });
      const { buffer } = await fetchAllowlistedAsset(manifest.downloadUrl, {
        fetchImpl,
        timeoutMs: 30_000,
        maxBytes: ANDROID_UPDATE_MAX_APK_BYTES,
        accept: "application/vnd.android.package-archive, application/octet-stream",
      });
      if (!hasApkZipMagic(buffer)) {
        throw new ProxyError("Upstream APK failed ZIP/APK magic validation", {
          code: "INVALID_APK_PAYLOAD",
          statusCode: 502,
        });
      }
      const actualSha256 = createHash("sha256").update(buffer).digest("hex");
      return { manifest, buffer, actualSha256 };
    };

    let attempt = await downloadAndVerify(false);
    if (attempt.actualSha256 !== attempt.manifest.sha256) {
      attempt = await downloadAndVerify(true);
    }
    if (attempt.actualSha256 !== attempt.manifest.sha256) {
      throw new ProxyError("Upstream APK SHA-256 does not match android-version.json", {
        code: "APK_SHA256_MISMATCH",
        statusCode: 502,
      });
    }
    return {
      buffer: attempt.buffer,
      apkName: attempt.manifest.apkName,
      sha256: attempt.actualSha256,
      sizeBytes: attempt.buffer.length,
      versionCode: attempt.manifest.versionCode,
      versionName: attempt.manifest.versionName,
      channel: attempt.manifest.channel,
    };
  }

  return {
    fetchManifest,
    fetchApk,
    clearCache: () => manifestCache.clear(),
  };
}
