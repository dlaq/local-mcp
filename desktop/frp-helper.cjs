"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FRP_VERSION = "0.72.0";

function tomlQuote(value) {
  return JSON.stringify(String(value ?? ""));
}

function normalizePublicOrigin(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("公网 HTTPS 地址格式无效，例如 https://mcp.example.com");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("公网访问地址必须使用 https:// 或 http://");
  }
  return parsed.origin;
}

function isFrpConfigReady(settings = {}) {
  const addr = String(settings.frpServerAddr || "").trim();
  const publicUrl = String(settings.frpPublicUrl || "").trim();
  const proxyType = String(settings.frpProxyType || "http").trim().toLowerCase();
  if (!addr || !publicUrl) return false;
  if (proxyType === "tcp") {
    const rp = Number(settings.frpRemotePort);
    return Number.isInteger(rp) && rp > 0 && rp <= 65535;
  }
  return Boolean(
    String(settings.frpCustomDomain || "").trim() ||
      String(settings.frpSubdomain || "").trim()
  );
}

function buildFrpcToml(settings, localPort, proxyName = "mcp-local-control") {
  const serverAddr = String(settings.frpServerAddr || "").trim();
  const serverPort = Number(settings.frpServerPort) || 7000;
  const authToken = String(settings.frpAuthToken || "").trim();
  const user = String(settings.frpUser || "").trim();
  const protocol = ["tcp", "kcp", "quic", "websocket"].includes(String(settings.frpProtocol || "").toLowerCase())
    ? String(settings.frpProtocol).toLowerCase()
    : "tcp";
  const tlsEnable = Boolean(settings.frpTlsEnable);
  const proxyType = ["http", "https", "tcp"].includes(String(settings.frpProxyType || "").toLowerCase())
    ? String(settings.frpProxyType).toLowerCase()
    : "http";
  const remotePort = Number(settings.frpRemotePort) || 0;
  const customDomain = String(settings.frpCustomDomain || "").trim();
  const subdomain = String(settings.frpSubdomain || "").trim();

  if (!serverAddr) {
    throw new Error("请在系统设置中填写 FRP 服务器地址");
  }
  if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) {
    throw new Error("FRP 服务器端口必须是 1-65535 之间的整数");
  }
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new Error("无效的本地监听端口");
  }
  if (proxyType === "tcp" && (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535)) {
    throw new Error("TCP 模式必须填写有效的远端端口 (1-65535)");
  }
  if ((proxyType === "http" || proxyType === "https") && !customDomain && !subdomain) {
    throw new Error("HTTP 模式请填写自定义域名或子域名");
  }

  const lines = [
    `serverAddr = ${tomlQuote(serverAddr)}`,
    `serverPort = ${serverPort}`,
    "loginFailExit = true",
  ];
  if (user) {
    lines.push(`user = ${tomlQuote(user)}`);
  }

  if (authToken) {
    lines.push("", "[auth]", 'method = "token"', `token = ${tomlQuote(authToken)}`);
  }

  lines.push(
    "",
    "[log]",
    'level = "info"',
    "disablePrintColor = true",
    "",
    "[transport]",
    `protocol = ${tomlQuote(protocol)}`,
    "heartbeatInterval = 30",
    "heartbeatTimeout = 90"
  );
  if (tlsEnable) {
    lines.push("", "[transport.tls]", "enable = true");
  }

  lines.push(
    "",
    "[[proxies]]",
    `name = ${tomlQuote(proxyName)}`,
    `type = ${tomlQuote(proxyType)}`,
    'localIP = "127.0.0.1"',
    `localPort = ${localPort}`
  );
  if (proxyType === "tcp") {
    lines.push(`remotePort = ${remotePort}`);
  } else {
    if (customDomain) {
      const domains = customDomain
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (domains.length === 1 && !domains[0].includes(".") && !subdomain) {
        lines.push(`subdomain = ${tomlQuote(domains[0])}`);
      } else {
        lines.push(`customDomains = [${domains.map(tomlQuote).join(", ")}]`);
      }
    }
    if (subdomain) {
      lines.push(`subdomain = ${tomlQuote(subdomain)}`);
    }
  }
  lines.push("");
  return lines.join(os.EOL);
}

function parseSimpleFrpToml(content) {
  const out = {
    serverAddr: "",
    serverPort: 7000,
    authToken: "",
    user: "",
    protocol: "tcp",
    tlsEnable: false,
    proxyType: "http",
    remotePort: "",
    customDomain: "",
    subdomain: "",
    publicUrl: "",
  };
  let section = "";
  let proxyBlockCount = 0;
  const lines = String(content || "").split(/\r?\n/);
  const unquote = (raw) => {
    const s = String(raw || "").trim();
    if (s.startsWith('"') && s.endsWith('"')) {
      try { return JSON.parse(s); } catch { return s.slice(1, -1); }
    }
    if (s.startsWith("'") && s.endsWith("'")) {
      return s.slice(1, -1);
    }
    return s;
  };
  const parseDomainList = (raw) => {
    const s = String(raw || "").trim();
    if (s.startsWith("[") && s.endsWith("]")) {
      try {
        const arr = JSON.parse(s);
        if (Array.isArray(arr)) {
          return arr.map((item) => String(item || "").trim()).filter(Boolean).join(", ");
        }
      } catch {
        const inner = s.slice(1, -1);
        return inner
          .split(",")
          .map((item) => unquote(item))
          .map((item) => String(item || "").trim())
          .filter(Boolean)
          .join(", ");
      }
    }
    return unquote(s)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .join(", ");
  };

  for (const rawLine of lines) {
    const trimmedRaw = rawLine.trim();
    const commentMeta = trimmedRaw.match(/^#\s*(?:publicUrl|public_url)\s*=\s*(.+)$/i);
    if (commentMeta) {
      const rawUrl = unquote(commentMeta[1]);
      if (rawUrl) {
        try {
          out.publicUrl = normalizePublicOrigin(rawUrl);
        } catch {
          out.publicUrl = rawUrl;
        }
      }
      continue;
    }
    const line = (rawLine.match(/^(?:"(?:\\.|[^"\\])*"|'[^']*'|[^#'"])*/)?.[0] || "").trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[[")) {
      section = line.slice(2, -2).trim();
      if (section === "proxies") proxyBlockCount += 1;
      continue;
    }
    if (line.startsWith("[")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const rawVal = line.slice(eq + 1).trim();
    const val = unquote(rawVal);
    if (!section || section === "common") {
      if (key === "serverAddr" || key === "server_addr") out.serverAddr = val;
      else if (key === "serverPort" || key === "server_port") out.serverPort = Number(val) || 7000;
      else if (key === "user") out.user = val;
      else if (key === "token") out.authToken = val;
      else if (key === "protocol") out.protocol = val || "tcp";
      else if (key === "tls_enable") out.tlsEnable = val === "true";
    } else if (section === "auth" && key === "token") {
      out.authToken = val;
    } else if (section === "transport" && key === "protocol") {
      out.protocol = val || "tcp";
    } else if (section === "transport.tls" && key === "enable") {
      out.tlsEnable = val === "true";
    } else if (section === "proxies" && proxyBlockCount <= 1) {
      if (key === "type") {
        const lowerType = val.toLowerCase();
        if (["http", "https", "tcp"].includes(lowerType)) out.proxyType = lowerType;
      } else if (key === "remotePort" || key === "remote_port") {
        const rp = Number(val);
        if (Number.isInteger(rp) && rp >= 1 && rp <= 65535) out.remotePort = String(rp);
      } else if (key === "customDomains" || key === "custom_domains") {
        out.customDomain = parseDomainList(rawVal);
      } else if (key === "subdomain") {
        out.subdomain = val;
      }
    }
  }

  if (!out.publicUrl && (out.proxyType === "http" || out.proxyType === "https") && out.customDomain) {
    const firstDomain = out.customDomain.split(",").map((s) => s.trim()).filter(Boolean)[0] || "";
    if (firstDomain && !firstDomain.startsWith("*") && firstDomain.includes(".")) {
      try {
        out.publicUrl = normalizePublicOrigin(firstDomain);
      } catch {}
    }
  }
  return out;
}

function assertSafeTarEntries(tarCmd, archivePath) {
  const listing = execFileSync(tarCmd, ["-tf", archivePath], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  for (const rawLine of String(listing || "").split(/\r?\n/)) {
    const entry = rawLine.trim();
    if (!entry) continue;
    if (
      entry.includes("\0") ||
      entry.startsWith("/") ||
      entry.startsWith("\\") ||
      /^[A-Za-z]:/.test(entry)
    ) {
      throw new Error(`Unsafe archive entry path rejected: ${entry}`);
    }
    const parts = entry.split(/[\\/]+/).filter(Boolean);
    if (parts.includes("..")) {
      throw new Error(`Path traversal archive entry rejected: ${entry}`);
    }
  }
}

function clearMacQuarantine(filePath, execFileSyncFn = execFileSync, platform = process.platform) {
  if (platform !== "darwin" || !filePath) return;
  try {
    execFileSyncFn("/usr/bin/xattr", ["-d", "com.apple.quarantine", filePath], {
      timeout: 3000,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    // Ignore when com.apple.quarantine is absent.
  }
}

function clearWindowsZoneIdentifier(filePath, platform = process.platform) {
  if (platform !== "win32" || !filePath) return;
  try {
    fs.rmSync(`${filePath}:Zone.Identifier`, { force: true });
  } catch {
    // Ignore missing Zone.Identifier stream or unsupported filesystem.
  }
}

function extractFrpcFromArchive(archivePath, destBinPath) {
  const tempExtract = path.join(path.dirname(destBinPath), `_frp_extract_${Date.now()}`);
  fs.mkdirSync(tempExtract, { recursive: true });
  try {
    const tarCmd = process.platform === "win32" ? "tar.exe" : "tar";
    assertSafeTarEntries(tarCmd, archivePath);
    execFileSync(tarCmd, ["-xf", archivePath, "-C", tempExtract], {
      timeout: 30000,
      windowsHide: true,
    });
    const realRoot = fs.realpathSync(tempExtract);
    const wanted = process.platform === "win32" ? "frpc.exe" : "frpc";
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const hit = walk(full);
          if (hit) return hit;
        } else if (entry.isFile() && entry.name.toLowerCase() === wanted) {
          const realFile = fs.realpathSync(full);
          if (realFile === realRoot || realFile.startsWith(realRoot + path.sep)) {
            return realFile;
          }
        }
      }
      return "";
    };
    const found = walk(tempExtract);
    if (!found) return "";
    fs.mkdirSync(path.dirname(destBinPath), { recursive: true });
    fs.copyFileSync(found, destBinPath);
    if (process.platform !== "win32") {
      fs.chmodSync(destBinPath, 0o755);
      clearMacQuarantine(destBinPath);
    } else {
      clearWindowsZoneIdentifier(destBinPath);
    }
    return destBinPath;
  } catch {
    return "";
  } finally {
    fs.rmSync(tempExtract, { recursive: true, force: true });
  }
}

function resolveFrpcBinary({ binDir = "", dataDir = "" } = {}) {
  const exe = process.platform === "win32" ? "frpc.exe" : "frpc";
  const managedPath = dataDir ? path.join(dataDir, ".mcp-artifacts", "bin", exe) : "";
  const candidates = [
    binDir ? path.join(binDir, exe) : "",
    managedPath,
    process.platform === "darwin" ? "/opt/homebrew/bin/frpc" : "",
    process.platform === "darwin" ? "/usr/local/bin/frpc" : "",
    process.platform === "linux" ? "/usr/local/bin/frpc" : "",
    process.platform === "linux" ? "/usr/bin/frpc" : "",
  ];
  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }

  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir.trim(), exe);
    if (fs.existsSync(full)) return full;
  }
  return "";
}

function getFrpReleaseAssetInfo() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === "win32") {
    const a = arch === "arm64" ? "arm64" : "amd64";
    return {
      filename: `frp_${FRP_VERSION}_windows_${a}.zip`,
      url: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_windows_${a}.zip`,
    };
  }
  if (platform === "darwin") {
    const a = arch === "arm64" ? "arm64" : "amd64";
    return {
      filename: `frp_${FRP_VERSION}_darwin_${a}.tar.gz`,
      url: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_darwin_${a}.tar.gz`,
    };
  }
  const a = arch === "arm64" ? "arm64" : "amd64";
  return {
    filename: `frp_${FRP_VERSION}_linux_${a}.tar.gz`,
    url: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_${a}.tar.gz`,
  };
}

async function verifyFrpcArchiveSha256(archivePath, filename, version) {
  const sumsUrl = `https://github.com/fatedier/frp/releases/download/v${version}/frp_sha256_checksums.txt`;
  const resp = await fetch(sumsUrl, {
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) {
    throw new Error(`获取 frpc 官方校验和失败 (HTTP ${resp.status})`);
  }
  const text = await resp.text();
  let expected = "";
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && path.basename(m[2].trim()) === filename) {
      expected = m[1].toLowerCase();
      break;
    }
  }
  if (!expected) {
    throw new Error(`frp_sha256_checksums.txt 中未找到 ${filename} 的校验和`);
  }
  const actual = crypto.createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex").toLowerCase();
  if (actual !== expected) {
    throw new Error(`frpc 压缩包 SHA-256 校验失败 (expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)})`);
  }
}

async function ensureFrpcBinary({ binDir = "", dataDir = "", onProgress } = {}) {
  const existing = resolveFrpcBinary({ binDir, dataDir });
  if (existing) return existing;
  if (!dataDir) {
    throw new Error("未找到 frpc 可执行文件，请先安装 frpc 或配置 PATH");
  }

  const asset = getFrpReleaseAssetInfo();
  const exe = process.platform === "win32" ? "frpc.exe" : "frpc";
  const destBinPath = path.join(dataDir, ".mcp-artifacts", "bin", exe);
  const archivePath = path.join(dataDir, ".mcp-artifacts", "bin", asset.filename);
  fs.mkdirSync(path.dirname(destBinPath), { recursive: true });

  if (onProgress) onProgress(`正在下载 frpc v${FRP_VERSION}`);
  const resp = await fetch(asset.url, {
    redirect: "follow",
    signal: AbortSignal.timeout(45000),
  });
  if (!resp.ok) {
    throw new Error(`自动下载 frpc 失败 (HTTP ${resp.status})，可手动安装 frpc 到 PATH`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(archivePath, buf);
  clearWindowsZoneIdentifier(archivePath);
  clearMacQuarantine(archivePath);
  try {
    await verifyFrpcArchiveSha256(archivePath, asset.filename, FRP_VERSION);
    const extracted = extractFrpcFromArchive(archivePath, destBinPath);
    if (!extracted) {
      throw new Error("解压 frpc 压缩包失败");
    }
    return extracted;
  } finally {
    fs.rmSync(archivePath, { force: true });
  }
}

module.exports = {
  FRP_VERSION,
  buildFrpcToml,
  clearMacQuarantine,
  clearWindowsZoneIdentifier,
  ensureFrpcBinary,
  isFrpConfigReady,
  normalizePublicOrigin,
  parseSimpleFrpToml,
  resolveFrpcBinary,
};
