"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { clearMacQuarantine, clearWindowsZoneIdentifier } = require("./frp-helper.cjs");

const TSFUNNEL_RELEASE_TAG = "tsfunnel-v1";
const DEFAULT_TSFUNNEL_RELEASE_BASE =
  `https://github.com/ssesweb/local-mcp/releases/download/${TSFUNNEL_RELEASE_TAG}`;

const TSFUNNEL_ADMIN_URLS = Object.freeze({
  dns: "https://login.tailscale.com/admin/dns",
  funnel: "https://login.tailscale.com/f/funnel",
  machines: "https://login.tailscale.com/admin/machines",
});

function sanitizeHostnameLabel(raw, fallback = "localmcp") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  return cleaned || fallback;
}

function buildDefaultTsfunnelHostname({ deviceId = "", hostname = os.hostname() } = {}) {
  const cleanId = String(deviceId || "").trim();
  if (cleanId) {
    return sanitizeHostnameLabel(`localmcp-${cleanId.replace(/_/g, "-")}`, "localmcp");
  }
  const hostSlug = String(hostname || "")
    .trim()
    .replace(/\.local$/i, "");
  const fallbackHash = crypto
    .createHash("sha256")
    .update(`${hostSlug}|${os.userInfo().username || ""}`)
    .digest("hex")
    .slice(0, 8);
  return sanitizeHostnameLabel(
    hostSlug ? `localmcp-${hostSlug}-${fallbackHash}` : `localmcp-${fallbackHash}`,
    "localmcp"
  );
}

function getDefaultTsfunnelStateDir({ homedir = os.homedir(), env = process.env } = {}) {
  const override = String(env?.LOCAL_MCP_TSFUNNEL_STATE_DIR || "").trim();
  if (override) return path.resolve(override);
  const home = String(homedir || os.homedir()).trim() || os.tmpdir();
  return path.join(home, ".local-mcp", "tsfunnel-state");
}

function getTsfunnelExeName(platform = process.platform) {
  return platform === "win32" ? "localmcp-tsfunnel.exe" : "localmcp-tsfunnel";
}

function getManagedTsfunnelPath({ dataDir = "", platform = process.platform } = {}) {
  if (!dataDir) return "";
  return path.join(dataDir, ".mcp-artifacts", "bin", getTsfunnelExeName(platform));
}

function getTsfunnelReleaseAssetInfo({
  platform = process.platform,
  arch = process.arch,
  baseUrl = "",
  downloadUrl = "",
  checksumsUrl = "",
  env = process.env,
} = {}) {
  let filename = "";
  if (platform === "win32") {
    const a = arch === "arm64" ? "arm64" : "x64";
    filename = `localmcp-tsfunnel-win-${a}.exe`;
  } else if (platform === "darwin") {
    const a = arch === "arm64" ? "arm64" : "x64";
    filename = `localmcp-tsfunnel-mac-${a}`;
  } else {
    const a = arch === "arm64" ? "arm64" : "x64";
    filename = `localmcp-tsfunnel-linux-${a}`;
  }

  const base = String(
    baseUrl || env?.LOCAL_MCP_TSFUNNEL_BASE_URL || DEFAULT_TSFUNNEL_RELEASE_BASE
  )
    .trim()
    .replace(/\/+$/, "");

  return {
    filename,
    exeName: getTsfunnelExeName(platform),
    url: String(downloadUrl || env?.LOCAL_MCP_TSFUNNEL_DOWNLOAD_URL || `${base}/${filename}`).trim(),
    checksumsUrl: String(
      checksumsUrl || env?.LOCAL_MCP_TSFUNNEL_SUMS_URL || `${base}/SHA256SUMS.txt`
    ).trim(),
  };
}

function resolveTsfunnelBinaryWithSource({
  binDir = "",
  dataDir = "",
  env = process.env,
  platform = process.platform,
} = {}) {
  const exe = getTsfunnelExeName(platform);
  const envBin = String(env?.LOCAL_MCP_TSFUNNEL_BIN || "").trim();
  if (envBin && fs.existsSync(envBin)) {
    return { path: envBin, source: "env" };
  }

  const bundledPath = binDir ? path.join(binDir, exe) : "";
  if (bundledPath && fs.existsSync(bundledPath)) {
    return { path: bundledPath, source: "bundled" };
  }

  const managedPath = getManagedTsfunnelPath({ dataDir, platform });
  if (managedPath && fs.existsSync(managedPath)) {
    return { path: managedPath, source: "managed" };
  }

  for (const dir of String(env?.PATH || "").split(path.delimiter)) {
    const cleanDir = dir.trim();
    if (!cleanDir) continue;
    const full = path.join(cleanDir, exe);
    if (fs.existsSync(full)) {
      return { path: full, source: "path" };
    }
  }
  return { path: "", source: "" };
}

function resolveTsfunnelBinary(options = {}) {
  return resolveTsfunnelBinaryWithSource(options).path;
}

function hasTsfunnelAuthState(stateDir) {
  const cleanDir = String(stateDir || "").trim();
  if (!cleanDir || !fs.existsSync(cleanDir)) return false;
  try {
    const stateFile = path.join(cleanDir, "tailscaled.state");
    if (fs.existsSync(stateFile) && fs.statSync(stateFile).size > 0) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function getTsfunnelStatus({
  binDir = "",
  dataDir = "",
  homedir = os.homedir(),
  env = process.env,
  platform = process.platform,
  stateDir = "",
} = {}) {
  const resolved = resolveTsfunnelBinaryWithSource({ binDir, dataDir, env, platform });
  const managedPath = getManagedTsfunnelPath({ dataDir, platform });
  const effectiveStateDir = String(stateDir || "").trim() || getDefaultTsfunnelStateDir({ homedir, env });
  let sizeBytes = 0;
  try {
    if (resolved.path && fs.existsSync(resolved.path)) {
      sizeBytes = fs.statSync(resolved.path).size || 0;
    }
  } catch {}
  return {
    installed: Boolean(resolved.path),
    path: resolved.path,
    source: resolved.source,
    managedPath,
    managedInstalled: Boolean(managedPath && fs.existsSync(managedPath)),
    stateDir: effectiveStateDir,
    stateExists: hasTsfunnelAuthState(effectiveStateDir),
    sizeBytes,
  };
}

function parseSha256SumsForAsset(text, filename) {
  const targetName = path.basename(String(filename || "").trim());
  if (!targetName) return "";
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && path.basename(m[2].trim()) === targetName) {
      return m[1].toLowerCase();
    }
  }
  return "";
}

async function verifyTsfunnelFileSha256(
  filePath,
  filename,
  { checksumsUrl = "", expectedSha256 = "", fetchFn = fetch, signal } = {}
) {
  let expected = String(expectedSha256 || "").trim().toLowerCase();
  if (!expected) {
    if (!checksumsUrl) {
      throw new Error("缺少 SHA256SUMS.txt 校验地址");
    }
    const resp = await fetchFn(checksumsUrl, {
      redirect: "follow",
      signal: signal || AbortSignal.timeout(20000),
    });
    if (!resp.ok) {
      throw new Error(`获取 Tailscale Funnel 校验和失败 (HTTP ${resp.status})`);
    }
    const text = await resp.text();
    expected = parseSha256SumsForAsset(text, filename);
    if (!expected) {
      throw new Error(`SHA256SUMS.txt 中未找到 ${filename} 的校验和`);
    }
  }
  const actual = crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex")
    .toLowerCase();
  if (actual !== expected) {
    throw new Error(
      `Tailscale Funnel 扩展包 SHA-256 校验失败 (expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)})`
    );
  }
  return actual;
}

async function ensureTsfunnelBinary({
  binDir = "",
  dataDir = "",
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  onProgress,
  signal,
  baseUrl = "",
  downloadUrl = "",
  checksumsUrl = "",
  expectedSha256 = "",
  fetchFn = fetch,
  execFileSyncFn = execFileSync,
} = {}) {
  const existing = resolveTsfunnelBinary({ binDir, dataDir, env, platform });
  if (existing) {
    return existing;
  }
  if (!dataDir) {
    throw new Error("未找到 localmcp-tsfunnel 可执行文件，且缺少数据目录");
  }

  const asset = getTsfunnelReleaseAssetInfo({
    platform,
    arch,
    baseUrl,
    downloadUrl,
    checksumsUrl,
    env,
  });
  const destBinPath = getManagedTsfunnelPath({ dataDir, platform });
  const binRoot = path.dirname(destBinPath);
  fs.mkdirSync(binRoot, { recursive: true });
  const tempPath = path.join(binRoot, `.${asset.exeName}.download-${process.pid}-${Date.now()}.tmp`);

  const report = (payload) => {
    if (typeof onProgress === "function") {
      try {
        onProgress(payload);
      } catch {}
    }
  };

  report({
    stage: "downloading",
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    message: "正在下载 Tailscale Funnel 扩展包",
  });

  try {
    const signals = [AbortSignal.timeout(120000)];
    if (signal) signals.push(signal);
    const resp = await fetchFn(asset.url, {
      redirect: "follow",
      signal: AbortSignal.any(signals),
    });
    if (!resp.ok) {
      throw new Error(`下载 Tailscale Funnel 扩展包失败 (HTTP ${resp.status})`);
    }

    const totalBytes = Number(resp.headers?.get?.("content-length") || 0) || 0;
    let downloadedBytes = 0;

    if (resp.body && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const ws = fs.createWriteStream(tempPath);
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await new Promise((resolve, reject) => {
              ws.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()));
            });
            downloadedBytes += value.byteLength;
            const percent =
              totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
            report({
              stage: "downloading",
              percent,
              downloadedBytes,
              totalBytes,
              message: totalBytes > 0 ? `正在下载扩展包 (${percent}%)` : "正在下载扩展包",
            });
          }
        }
        await new Promise((resolve, reject) => {
          ws.end((err) => (err ? reject(err) : resolve()));
        });
      } catch (err) {
        try {
          ws.destroy();
        } catch {}
        throw err;
      }
    } else {
      const buf = Buffer.from(await resp.arrayBuffer());
      downloadedBytes = buf.length;
      fs.writeFileSync(tempPath, buf);
    }

    if (downloadedBytes < 1024) {
      throw new Error(`下载的扩展包体积异常 (${downloadedBytes} bytes)`);
    }

    if (platform === "win32") {
      clearWindowsZoneIdentifier(tempPath, platform);
    }

    report({
      stage: "verifying",
      percent: 100,
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
      message: "正在校验 SHA-256 完整性",
    });

    const pinnedSha = String(expectedSha256 || env?.LOCAL_MCP_TSFUNNEL_SHA256 || "").trim();
    await verifyTsfunnelFileSha256(tempPath, asset.filename, {
      checksumsUrl: asset.checksumsUrl,
      expectedSha256: pinnedSha,
      fetchFn,
      signal,
    });

    if (fs.existsSync(destBinPath)) {
      fs.rmSync(destBinPath, { force: true });
    }
    fs.renameSync(tempPath, destBinPath);

    if (platform !== "win32") {
      fs.chmodSync(destBinPath, 0o755);
      if (platform === "darwin") {
        clearMacQuarantine(destBinPath, execFileSyncFn, platform);
      }
    } else {
      clearWindowsZoneIdentifier(destBinPath, platform);
    }

    report({
      stage: "ready",
      percent: 100,
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
      message: "Tailscale Funnel 扩展包已就绪",
    });
    return destBinPath;
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function removeTsfunnelBinary({
  dataDir = "",
  platform = process.platform,
  removeState = false,
  stateDir = "",
} = {}) {
  const managedPath = getManagedTsfunnelPath({ dataDir, platform });
  let removed = false;
  if (managedPath && fs.existsSync(managedPath)) {
    fs.rmSync(managedPath, { force: true });
    removed = true;
  }
  if (managedPath) {
    const binRoot = path.dirname(managedPath);
    const exeName = getTsfunnelExeName(platform);
    try {
      if (fs.existsSync(binRoot)) {
        for (const entry of fs.readdirSync(binRoot)) {
          if (entry.startsWith(`.${exeName}.download-`)) {
            fs.rmSync(path.join(binRoot, entry), { force: true });
          }
        }
      }
    } catch {}
  }
  if (removeState && stateDir) {
    const resolvedState = path.resolve(String(stateDir));
    if (path.basename(resolvedState) === "tsfunnel-state" && fs.existsSync(resolvedState)) {
      fs.rmSync(resolvedState, { recursive: true, force: true });
    }
  }
  return { ok: true, removed, managedPath };
}

module.exports = {
  TSFUNNEL_RELEASE_TAG,
  DEFAULT_TSFUNNEL_RELEASE_BASE,
  TSFUNNEL_ADMIN_URLS,
  buildDefaultTsfunnelHostname,
  ensureTsfunnelBinary,
  getDefaultTsfunnelStateDir,
  getManagedTsfunnelPath,
  getTsfunnelExeName,
  getTsfunnelReleaseAssetInfo,
  getTsfunnelStatus,
  hasTsfunnelAuthState,
  parseSha256SumsForAsset,
  removeTsfunnelBinary,
  resolveTsfunnelBinary,
  resolveTsfunnelBinaryWithSource,
  sanitizeHostnameLabel,
  verifyTsfunnelFileSha256,
};
