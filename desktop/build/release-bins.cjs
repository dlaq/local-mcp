"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { FRP_VERSION, resolveFrpcBinary } = require("../frp-helper.cjs");
const {
  TSFUNNEL_RELEASE_TAG,
  getTsfunnelReleaseAssetInfo,
  verifyTsfunnelFileSha256,
} = require("../tsfunnel-helper.cjs");

const CLOUDFLARED_VERSION = process.env.CLOUDFLARED_VERSION || "2026.11.2";
const CUA_DRIVER_VERSION = process.env.CUA_DRIVER_VERSION || "0.73.1";
const EVERYTHING_VERSION = process.env.EVERYTHING_VERSION || "1.4.1.1032";
const TSFUNNEL_VERSION = process.env.TSFUNNEL_VERSION || TSFUNNEL_RELEASE_TAG;
const MIN_BINARY_BYTES = 1024 * 1024;

const EVERYTHING_LICENSE_TEXT = `Everything ${EVERYTHING_VERSION}

Copyright (c) 2026 voidtools

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

Perl-Compatible Regular Expressions
Copyright (c) 1997-2012 University of Cambridge (BSD 3-Clause License)
`;

function verifyBinaryHeader(filePath, platform = process.platform, arch = process.arch) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const head = Buffer.alloc(64);
      const bytesRead = fs.readSync(fd, head, 0, 64, 0);
      if (bytesRead < 4) return false;
      if (platform === "win32") {
        if (head[0] !== 0x4d || head[1] !== 0x5a) return false;
        const peOff = fs.statSync(filePath).size >= 64 ? head.readUInt32LE(0x3c) : 0;
        if (peOff > 0 && peOff + 6 <= fs.statSync(filePath).size) {
          const pe = Buffer.alloc(6);
          fs.readSync(fd, pe, 0, 6, peOff);
          if (pe[0] !== 0x50 || pe[1] !== 0x45 || pe[2] !== 0 || pe[3] !== 0) return false;
          const machine = pe.readUInt16LE(4);
          const expectedMachine = arch === "arm64" ? 0xaa64 : 0x8664;
          return machine === expectedMachine;
        }
        return true;
      }
      if (platform === "darwin") {
        const magicBE = head.readUInt32BE(0);
        const magicLE = head.readUInt32LE(0);
        return (
          magicBE === 0xfeedfacf ||
          magicBE === 0xcafebabe ||
          magicLE === 0xfeedfacf ||
          magicLE === 0xcafebabe ||
          magicBE === 0xbebafeca
        );
      }
      return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function isValidBinary(filePath, platform = process.platform, arch = process.arch) {
  try {
    return Boolean(
      filePath &&
        fs.existsSync(filePath) &&
        fs.statSync(filePath).size >= MIN_BINARY_BYTES &&
        verifyBinaryHeader(filePath, platform, arch)
    );
  } catch {
    return false;
  }
}

async function downloadWithRetry(url, destPath, { attempts = 3, timeoutMs = 90000 } = {}) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  let lastErr = null;

  for (let i = 1; i <= attempts; i += 1) {
    try {
      const resp = await fetch(url, {
        redirect: "follow",
        headers: {
          "User-Agent": "local-mcp-release-builder",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} for ${url}`);
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 16384) {
        throw new Error(`Downloaded payload unexpectedly small (${buf.length} bytes) for ${url}`);
      }
      fs.writeFileSync(tempPath, buf);
      fs.renameSync(tempPath, destPath);
      return destPath;
    } catch (err) {
      lastErr = err;
      fs.rmSync(tempPath, { force: true });
      if (i < attempts) {
        const delayMs = i * 2500;
        console.warn(`[release-bins] Download attempt ${i}/${attempts} failed (${err.message}); retrying in ${delayMs}ms...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw new Error(`Failed to download ${url} after ${attempts} attempts: ${lastErr?.message || lastErr}`);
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

function extractBinaryFromArchive(archivePath, destBinPath, wantedName) {
  const tempExtract = path.join(path.dirname(destBinPath), `_extract_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(tempExtract, { recursive: true });
  try {
    const tarCmd = process.platform === "win32" ? "tar.exe" : "tar";
    assertSafeTarEntries(tarCmd, archivePath);
    execFileSync(tarCmd, ["-xf", archivePath, "-C", tempExtract], {
      timeout: 60000,
      windowsHide: true,
    });
    const realRoot = fs.realpathSync(tempExtract);
    const wantedLower = wantedName.toLowerCase();
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const hit = walk(full);
          if (hit) return hit;
        } else if (entry.isFile() && entry.name.toLowerCase() === wantedLower) {
          const realFile = fs.realpathSync(full);
          if (realFile === realRoot || realFile.startsWith(realRoot + path.sep)) {
            return realFile;
          }
        }
      }
      return "";
    };
    const found = walk(tempExtract);
    if (!found) {
      throw new Error(`Archive ${path.basename(archivePath)} did not contain ${wantedName}`);
    }
    fs.mkdirSync(path.dirname(destBinPath), { recursive: true });
    fs.copyFileSync(found, destBinPath);
    if (process.platform !== "win32") {
      fs.chmodSync(destBinPath, 0o755);
    }
    return destBinPath;
  } finally {
    fs.rmSync(tempExtract, { recursive: true, force: true });
  }
}

function getCloudflaredAssetInfo(platform = process.platform, arch = process.arch) {
  const ver = CLOUDFLARED_VERSION;
  if (platform === "win32") {
    return {
      filename: "cloudflared-windows-amd64.exe",
      archive: false,
      wantedName: "cloudflared.exe",
      url: `https://github.com/cloudflare/cloudflared/releases/download/${ver}/cloudflared-windows-amd64.exe`,
    };
  }
  if (platform === "darwin") {
    const a = arch === "arm64" ? "arm64" : "amd64";
    return {
      filename: `cloudflared-darwin-${a}.tgz`,
      archive: true,
      wantedName: "cloudflared",
      url: `https://github.com/cloudflare/cloudflared/releases/download/${ver}/cloudflared-darwin-${a}.tgz`,
    };
  }
  const a = arch === "arm64" ? "arm64" : "amd64";
  return {
    filename: `cloudflared-linux-${a}`,
    archive: false,
    wantedName: "cloudflared",
    url: `https://github.com/cloudflare/cloudflared/releases/download/${ver}/cloudflared-linux-${a}`,
  };
}

function getFrpAssetInfo(platform = process.platform, arch = process.arch) {
  const ver = FRP_VERSION;
  if (platform === "win32") {
    const a = arch === "arm64" ? "arm64" : "amd64";
    return {
      filename: `frp_${ver}_windows_${a}.zip`,
      wantedName: "frpc.exe",
      url: `https://github.com/fatedier/frp/releases/download/v${ver}/frp_${ver}_windows_${a}.zip`,
    };
  }
  if (platform === "darwin") {
    const a = arch === "arm64" ? "arm64" : "amd64";
    return {
      filename: `frp_${ver}_darwin_${a}.tar.gz`,
      wantedName: "frpc",
      url: `https://github.com/fatedier/frp/releases/download/v${ver}/frp_${ver}_darwin_${a}.tar.gz`,
    };
  }
  const a = arch === "arm64" ? "arm64" : "amd64";
  return {
    filename: `frp_${ver}_linux_${a}.tar.gz`,
    wantedName: "frpc",
    url: `https://github.com/fatedier/frp/releases/download/v${ver}/frp_${ver}_linux_${a}.tar.gz`,
  };
}

async function ensureCloudflaredBinary({
  rootDir,
  platform = process.platform,
  arch = process.arch,
  forcePinned = Boolean(process.env.CI) || process.env.RELEASE_FORCE_PINNED_BINS === "1",
} = {}) {
  const ext = platform === "win32" ? ".exe" : "";
  if (process.env.CLOUDFLARED_BIN && isValidBinary(process.env.CLOUDFLARED_BIN, platform, arch)) {
    return process.env.CLOUDFLARED_BIN;
  }

  const cacheDir = path.join(rootDir, ".mcp-artifacts", "release-bin");
  const cachedPath = path.join(cacheDir, `cloudflared-${CLOUDFLARED_VERSION}-${platform}-${arch}${ext}`);
  if (isValidBinary(cachedPath, platform, arch)) {
    return cachedPath;
  }

  if (!forcePinned) {
    const localCandidates = [
      path.join(rootDir, "node_modules", "cloudflared", "bin", `cloudflared${ext}`),
      path.join(rootDir, ".bin", `cloudflared${ext}`),
      platform === "darwin" ? "/opt/homebrew/bin/cloudflared" : "",
      platform === "darwin" ? "/usr/local/bin/cloudflared" : "",
    ];
    const hit = localCandidates.find((p) => isValidBinary(p, platform, arch));
    if (hit) return hit;
  }

  const asset = getCloudflaredAssetInfo(platform, arch);
  console.log(`[release-bins] Downloading pinned cloudflared ${CLOUDFLARED_VERSION} (${platform}/${arch})...`);
  if (!asset.archive) {
    await downloadWithRetry(asset.url, cachedPath);
    if (platform !== "win32") {
      fs.chmodSync(cachedPath, 0o755);
    }
  } else {
    const archivePath = path.join(cacheDir, asset.filename);
    await downloadWithRetry(asset.url, archivePath);
    try {
      extractBinaryFromArchive(archivePath, cachedPath, asset.wantedName);
    } finally {
      fs.rmSync(archivePath, { force: true });
    }
  }

  if (!isValidBinary(cachedPath, platform, arch)) {
    throw new Error(`Invalid cloudflared binary at ${cachedPath}`);
  }
  return cachedPath;
}

async function verifyReleaseFrpcChecksum(archivePath, filename, version) {
  const sumsUrl = `https://github.com/fatedier/frp/releases/download/v${version}/frp_sha256_checksums.txt`;
  const resp = await fetch(sumsUrl, {
    redirect: "follow",
    headers: { "User-Agent": "local-mcp-release-builder" },
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch official frp SHA256SUMS (${resp.status})`);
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
    throw new Error(`Missing SHA-256 entry for ${filename} in frp_sha256_checksums.txt`);
  }
  const actual = crypto.createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex").toLowerCase();
  if (actual !== expected) {
    throw new Error(`frpc archive SHA-256 mismatch: expected ${expected}, got ${actual}`);
  }
}

async function ensureReleaseFrpcBinary({
  rootDir,
  platform = process.platform,
  arch = process.arch,
  forcePinned = Boolean(process.env.CI) || process.env.RELEASE_FORCE_PINNED_BINS === "1",
} = {}) {
  const ext = platform === "win32" ? ".exe" : "";
  if (process.env.FRPC_BIN && isValidBinary(process.env.FRPC_BIN, platform, arch)) {
    return process.env.FRPC_BIN;
  }

  const cacheDir = path.join(rootDir, ".mcp-artifacts", "release-bin");
  const cachedPath = path.join(cacheDir, `frpc-${FRP_VERSION}-${platform}-${arch}${ext}`);
  if (isValidBinary(cachedPath, platform, arch)) {
    return cachedPath;
  }

  if (!forcePinned) {
    const localHit = resolveFrpcBinary({ dataDir: rootDir });
    if (isValidBinary(localHit, platform, arch)) {
      return localHit;
    }
  }

  const asset = getFrpAssetInfo(platform, arch);
  const archivePath = path.join(cacheDir, asset.filename);
  console.log(`[release-bins] Downloading pinned frpc v${FRP_VERSION} (${platform}/${arch})...`);
  await downloadWithRetry(asset.url, archivePath);
  try {
    await verifyReleaseFrpcChecksum(archivePath, asset.filename, FRP_VERSION);
    extractBinaryFromArchive(archivePath, cachedPath, asset.wantedName);
  } finally {
    fs.rmSync(archivePath, { force: true });
  }

  if (!isValidBinary(cachedPath, platform, arch)) {
    throw new Error(`Invalid frpc binary at ${cachedPath}`);
  }
  return cachedPath;
}

function resolveWindowsOpenSsh() {
  if (process.platform !== "win32") return null;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const candidates = [
    path.join(sysRoot, "System32", "OpenSSH", "ssh.exe"),
    path.join(sysRoot, "Sysnative", "OpenSSH", "ssh.exe"),
  ];
  for (const sshPath of candidates) {
    if (fs.existsSync(sshPath)) {
      return { sshPath, sshDir: path.dirname(sshPath) };
    }
  }
  return null;
}

function getCuaDriverAssetInfo(platform = process.platform, arch = process.arch) {
  const ver = CUA_DRIVER_VERSION;
  const tag = `cua-driver-rs-v${ver}`;
  if (platform === "win32") {
    const a = arch === "arm64" ? "arm64" : "x86_64";
    return {
      filename: `cua-driver-rs-${ver}-windows-${a}-binary.zip`,
      wantedFiles: ["cua-driver.exe", "cua-driver-uia.exe"],
      url: `https://github.com/trycua/cua/releases/download/${tag}/cua-driver-rs-${ver}-windows-${a}-binary.zip`,
    };
  }
  if (platform === "darwin") {
    return {
      filename: `cua-driver-rs-${ver}-darwin-universal-binary.tar.gz`,
      wantedFiles: ["cua-driver"],
      url: `https://github.com/trycua/cua/releases/download/${tag}/cua-driver-rs-${ver}-darwin-universal-binary.tar.gz`,
    };
  }
  const a = arch === "arm64" ? "arm64" : "x86_64";
  return {
    filename: `cua-driver-rs-${ver}-linux-${a}-binary.tar.gz`,
    wantedFiles: ["cua-driver"],
    url: `https://github.com/trycua/cua/releases/download/${tag}/cua-driver-rs-${ver}-linux-${a}-binary.tar.gz`,
  };
}

async function ensureCuaDriverBinaries({
  rootDir,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const asset = getCuaDriverAssetInfo(platform, arch);
  const cacheDir = path.join(rootDir, ".mcp-artifacts", "release-bin", `cua-driver-${CUA_DRIVER_VERSION}-${platform}-${arch}`);
  fs.mkdirSync(cacheDir, { recursive: true });

  const targets = asset.wantedFiles.map((name) => ({ name, full: path.join(cacheDir, name) }));
  if (targets.every((t) => isValidBinary(t.full, platform, arch))) {
    return targets;
  }

  const archivePath = path.join(cacheDir, asset.filename);
  console.log(`[release-bins] Downloading pinned cua-driver v${CUA_DRIVER_VERSION} (${platform}/${arch})...`);
  await downloadWithRetry(asset.url, archivePath, { attempts: 3, timeoutMs: 120000 });
  try {
    for (const t of targets) {
      extractBinaryFromArchive(archivePath, t.full, t.name);
      if (!isValidBinary(t.full, platform, arch)) {
        throw new Error(`Invalid cua-driver binary at ${t.full}`);
      }
    }
  } finally {
    fs.rmSync(archivePath, { force: true });
  }
  return targets;
}

function getEverythingAssetInfo(platform = process.platform, arch = process.arch) {
  if (platform !== "win32") return null;
  if (arch === "arm64") {
    return {
      filename: `Everything-${EVERYTHING_VERSION}.ARM64.zip`,
      wantedName: "EverythingARM64.exe",
      url: `https://www.voidtools.com/Everything-${EVERYTHING_VERSION}.ARM64.zip`,
      zipSha256: "23dca1a64574bf30c9988bbaf5f1d201a0ec7ee9a15e12270ae92a52183cccc8",
      exeSha256: "",
    };
  }
  return {
    filename: `Everything-${EVERYTHING_VERSION}.x64.zip`,
    wantedName: "Everything.exe",
    url: `https://www.voidtools.com/Everything-${EVERYTHING_VERSION}.x64.zip`,
    zipSha256: "698df475ec44e638f66f1b6a32d28fea613cec78d3b6310e6abe53431eeb940c",
    exeSha256: "f191f756996a14a11e5445fa7103d302efd510cf2fbf920e6c0c8ed51d512e36",
  };
}

async function ensureEverythingBinary({
  rootDir,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const asset = getEverythingAssetInfo(platform, arch);
  if (!asset) return null;

  const cacheDir = path.join(rootDir, ".mcp-artifacts", "release-bin", `everything-${EVERYTHING_VERSION}-${platform}-${arch}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  const exePath = path.join(cacheDir, "Everything.exe");
  const licensePath = path.join(cacheDir, "everything-LICENSE.txt");
  fs.writeFileSync(licensePath, EVERYTHING_LICENSE_TEXT, "utf8");

  const sha256Of = (fp) => crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex").toLowerCase();
  if (isValidBinary(exePath) && (!asset.exeSha256 || sha256Of(exePath) === asset.exeSha256)) {
    return { exePath, licensePath };
  }

  const archivePath = path.join(cacheDir, asset.filename);
  console.log(`[release-bins] Downloading pinned Everything v${EVERYTHING_VERSION} (${platform}/${arch})...`);
  await downloadWithRetry(asset.url, archivePath, { attempts: 3, timeoutMs: 90000 });
  try {
    if (asset.zipSha256) {
      const actualZipSha = sha256Of(archivePath);
      if (actualZipSha !== asset.zipSha256) {
        throw new Error(`Everything ZIP SHA256 mismatch: expected ${asset.zipSha256}, got ${actualZipSha}`);
      }
    }
    extractBinaryFromArchive(archivePath, exePath, asset.wantedName);
    if (!isValidBinary(exePath)) {
      throw new Error(`Invalid Everything binary at ${exePath}`);
    }
    if (asset.exeSha256) {
      const actualExeSha = sha256Of(exePath);
      if (actualExeSha !== asset.exeSha256) {
        throw new Error(`Everything.exe SHA256 mismatch: expected ${asset.exeSha256}, got ${actualExeSha}`);
      }
    }
  } finally {
    fs.rmSync(archivePath, { force: true });
  }

  return { exePath, licensePath };
}

async function ensureReleaseTsfunnelBinary({
  rootDir,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  if (
    process.env.LOCAL_MCP_TSFUNNEL_BIN &&
    isValidBinary(process.env.LOCAL_MCP_TSFUNNEL_BIN, platform, arch)
  ) {
    return process.env.LOCAL_MCP_TSFUNNEL_BIN;
  }

  const asset = getTsfunnelReleaseAssetInfo({
    platform,
    arch,
    baseUrl:
      process.env.LOCAL_MCP_TSFUNNEL_BASE_URL ||
      `https://github.com/ssesweb/local-mcp/releases/download/${TSFUNNEL_VERSION}`,
  });
  const cacheDir = path.join(
    rootDir,
    ".mcp-artifacts",
    "release-bin",
    `tsfunnel-${TSFUNNEL_VERSION}-${platform}-${arch}`
  );
  fs.mkdirSync(cacheDir, { recursive: true });
  const binPath = path.join(cacheDir, asset.exeName);
  if (isValidBinary(binPath, platform, arch)) {
    return binPath;
  }

  const tempPath = `${binPath}.tmp-${process.pid}-${Date.now()}`;
  console.log(`[release-bins] Downloading pinned localmcp-tsfunnel (${TSFUNNEL_VERSION} ${platform}/${arch})...`);
  try {
    await downloadWithRetry(asset.url, tempPath, { attempts: 3, timeoutMs: 120000 });
    await verifyTsfunnelFileSha256(tempPath, asset.filename, {
      checksumsUrl: asset.checksumsUrl,
      expectedSha256: String(process.env.LOCAL_MCP_TSFUNNEL_SHA256 || "").trim(),
    });
    if (!isValidBinary(tempPath, platform, arch)) {
      throw new Error(`Invalid localmcp-tsfunnel binary header at ${tempPath}`);
    }
    fs.renameSync(tempPath, binPath);
    if (platform !== "win32") {
      fs.chmodSync(binPath, 0o755);
    }
    return binPath;
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

/**
 * Return pinned runtime binary versions stamped into bundled package.json and app-delta manifest.
 */
function getPackagedBinVersions() {
  return {
    cloudflared: String(CLOUDFLARED_VERSION || ""),
    cuaDriver: String(CUA_DRIVER_VERSION || ""),
    everything: String(EVERYTHING_VERSION || ""),
    tsfunnel: String(TSFUNNEL_VERSION || ""),
  };
}

/**
 * Resolve packaged Electron major version from installed electron package or root devDependencies.
 */
function resolvePackagedElectronVersion(rootDir) {
  try {
    const elPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "node_modules", "electron", "package.json"), "utf8"));
    if (elPkg?.version) return String(elPkg.version).replace(/^[^\d]*/, "");
  } catch {}
  try {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    if (rootPkg?.devDependencies?.electron) {
      return String(rootPkg.devDependencies.electron).replace(/^[^\d]*/, "");
    }
  } catch {}
  return "0";
}

/**
 * Build normalized production package.json metadata shared by full installers and App-Layer delta zips.
 */
function buildBundledPackageManifest({ rootDir, productName = "LocalMCP", electronVersion = "", versionOverride = "" } = {}) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const resolvedElectron = String(electronVersion || resolvePackagedElectronVersion(rootDir) || "0").replace(/^[^\d]*/, "");
  const electronMajor = resolvedElectron.split(".")[0] || "0";
  const resolvedVersion = String(versionOverride || process.env.LOCALMCP_BUILD_VERSION || rootPkg.version || "0.0.2").trim() || "0.0.2";
  const prodPkg = {
    name: "local-mcp",
    productName,
    version: resolvedVersion,
    license: rootPkg.license || "Apache-2.0",
    type: "module",
    main: "desktop/main.cjs",
    dependencies: { ...rootPkg.dependencies },
    localmcpRuntime: {
      electronMajor,
      bins: getPackagedBinVersions(),
    },
  };
  delete prodPkg.dependencies.cloudflared;
  return { prodPkg, electronVersion: resolvedElectron, electronMajor };
}

/**
 * Copy non-secret bundle metadata files (LICENSE, NOTICE, version.json) into a packaged app directory.
 */
function copyPackagedMetaFiles(rootDir, destAppDir) {
  for (const metaFile of ["LICENSE", "NOTICE", "version.json"]) {
    const src = path.join(rootDir, metaFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(destAppDir, metaFile));
    }
  }
}

module.exports = {
  CLOUDFLARED_VERSION,
  CUA_DRIVER_VERSION,
  EVERYTHING_VERSION,
  FRP_VERSION,
  TSFUNNEL_VERSION,
  getPackagedBinVersions,
  resolvePackagedElectronVersion,
  buildBundledPackageManifest,
  copyPackagedMetaFiles,
  ensureCloudflaredBinary,
  ensureCuaDriverBinaries,
  ensureEverythingBinary,
  ensureReleaseFrpcBinary,
  ensureReleaseTsfunnelBinary,
  getCloudflaredAssetInfo,
  getCuaDriverAssetInfo,
  getEverythingAssetInfo,
  getFrpAssetInfo,
  resolveWindowsOpenSsh,
  verifyBinaryHeader,
};
