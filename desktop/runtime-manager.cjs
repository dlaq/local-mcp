"use strict";

const { EventEmitter } = require("node:events");
const { spawn, execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { pathToFileURL } = require("node:url");
const { promisify } = require("node:util");
const dotenv = require("dotenv");
const {
  buildFrpcToml,
  ensureFrpcBinary,
  isFrpConfigReady,
  normalizePublicOrigin,
  parseSimpleFrpToml,
  resolveFrpcBinary,
} = require("./frp-helper.cjs");
const {
  activateStagedHotPatch,
  computeRuntimeAbi,
  ensureNodeModulesLink,
  getHotUpdatePaths,
  isLegacyProgramFilesInstall,
  stageHotPatch,
} = require("./hot-updater.cjs");
const {
  TUNNEL_SUBDOMAIN_MAX_LENGTH,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeTunnelSubdomainPrefix,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
} = require("./tunnel-subdomain.cjs");

const execFileAsync = promisify(execFile);

const UPDATE_SOURCES = [
  "https://api.github.com/repos/dlaq/local-mcp/releases/latest",
  "https://raw.githubusercontent.com/dlaq/local-mcp/main/version.json",
  "https://cdn.jsdelivr.net/gh/dlaq/local-mcp@main/version.json",
];

const COMMUNITY_QQ_GROUP = "801123215";
const COMMUNITY_PROMPT_MILESTONES = [5, 50, 200, 1000];
const COMMUNITY_PROMPT_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;

function compareSemver(a, b) {
  const pa = String(a || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) {
      return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
    }
  }
  return 0;
}

function parseReleaseMarkdownNotes(rawBody) {
  const clean = String(rawBody || "").split(/(?:###|<summary[^>]*>(?:<b>)?)\s*SHA-256/i)[0];
  const lines = clean.split(/\r?\n/);
  const notesI18n = {};
  let currentLang = "";
  let inFence = false;
  const flat = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || line.startsWith("|") || line.startsWith(">")) continue;
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(简体中文|中文)/i.test(line)) {
      currentLang = "zh";
      notesI18n.zh = notesI18n.zh || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*English\b/i.test(line)) {
      currentLang = "en";
      notesI18n.en = notesI18n.en || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(日本語|Japanese)/i.test(line)) {
      currentLang = "ja";
      notesI18n.ja = notesI18n.ja || [];
      continue;
    }
    if (/^<\/details>/i.test(line) || /^#{1,3}\s+/.test(line)) {
      currentLang = "";
      continue;
    }
    if (/^<\/?[a-z][^>]*>$/i.test(line)) continue;
    const item = line.replace(/^[-*]\s*/, "").trim();
    if (!item) continue;
    if (currentLang) {
      notesI18n[currentLang].push(item);
    } else {
      flat.push(item);
    }
  }
  const primary = notesI18n.zh?.length ? notesI18n.zh : flat.slice(0, 6);
  return { notes: primary, notesI18n };
}

function adoptDownloadedCloudflareCert({
  startedAt = 0,
  homeDir = os.homedir(),
  downloadsDir,
  targetCertPath,
} = {}) {
  const certPath = targetCertPath || path.join(homeDir, ".cloudflared", "cert.pem");
  if (fs.existsSync(certPath)) {
    return { adopted: false, exists: true, certPath };
  }
  const dlPath = path.join(downloadsDir || path.join(homeDir, "Downloads"), "cert.pem");
  if (!fs.existsSync(dlPath)) {
    return { adopted: false, exists: false, certPath, reason: "missing" };
  }
  try {
    const st = fs.statSync(dlPath);
    if (!st.isFile()) {
      return { adopted: false, exists: false, certPath, reason: "not_file" };
    }
    if (startedAt && st.mtimeMs < startedAt - 2000) {
      return { adopted: false, exists: false, certPath, reason: "stale" };
    }
    const content = fs.readFileSync(dlPath, "utf8");
    if (!content.includes("ARGO TUNNEL TOKEN")) {
      return { adopted: false, exists: false, certPath, reason: "invalid_token" };
    }
    fs.mkdirSync(path.dirname(certPath), { recursive: true });
    try {
      fs.renameSync(dlPath, certPath);
    } catch {
      fs.copyFileSync(dlPath, certPath);
      try {
        fs.unlinkSync(dlPath);
      } catch {}
    }
    return { adopted: true, exists: true, certPath, sourcePath: dlPath };
  } catch (err) {
    return { adopted: false, exists: false, certPath, reason: err?.message || "error" };
  }
}

class RuntimeManager extends EventEmitter {
  constructor(rootDir, options = {}) {
    super();
    this.rootDir = rootDir;
    this.bundledAppDir = options.bundledAppDir || process.env.LOCAL_MCP_BUNDLED_APP_DIR || rootDir;
    this.dataDir = options.dataDir || rootDir;
    this.binDir = options.binDir || "";
    this.isBundled = Boolean(options.isBundled);
    this.mode = options.mode || "dev";
    this.updateSources = Array.isArray(options.updateSources) && options.updateSources.length > 0 ? options.updateSources : UPDATE_SOURCES;
    this.allowLoopbackPatchForTests = Boolean(options.allowLoopbackPatchForTests);
    this.downloadRetryDelaysMs = Array.isArray(options.downloadRetryDelaysMs)
      ? options.downloadRetryDelaysMs
      : [1000, 2000, 4000, 6000, 8000];
    this.downloadStallTimeoutMs =
      Number(options.downloadStallTimeoutMs) > 0 ? Number(options.downloadStallTimeoutMs) : 25000;
    this.hotRetryDelaysMs = Array.isArray(options.hotRetryDelaysMs)
      ? options.hotRetryDelaysMs
      : [600, 1200, 2000];
    this.appVersion = this.readCurrentVersion();
    this.updateInfo = {
      currentVersion: this.appVersion,
      latestVersion: this.appVersion,
      hasUpdate: false,
      readyToApply: false,
      updateMode: "",
      expectedBytes: 0,
      notes: [],
      notesI18n: {},
      releasePage: "https://github.com/dlaq/local-mcp/releases/latest",
      downloadUrl: "",
      patchUrl: "",
      patchManifestUrl: "",
      checking: false,
      downloading: false,
      retrying: false,
      downloadProgress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      checkedAt: "",
      error: "",
    };

    this.baseEnvPath = path.join(this.dataDir, ".env");
    this.guidePath = path.join(this.dataDir, "GUIDE.md");
    this.logDir = path.join(this.dataDir, ".mcp-logs");
    this.auditDir = path.join(this.dataDir, ".mcp-audit");
    this.artifactDir = path.join(this.dataDir, ".mcp-artifacts");
    this.downloadsDir = path.join(this.artifactDir, "downloads");
    this.sessionEnvPath = path.join(this.artifactDir, "quick-session.env");
    this.settingsPath = path.join(this.artifactDir, "desktop-settings.json");
    this.settingsBackupPath = `${this.settingsPath}.bak`;
    this.mainLogPath = path.join(this.logDir, "desktop-main.log");
    this.serverLogPath = path.join(this.logDir, "quick-server.log");
    this.tunnelLogPath = path.join(this.logDir, "quick-tunnel.log");

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.logDir, { recursive: true });
    fs.mkdirSync(this.auditDir, { recursive: true });
    fs.mkdirSync(this.artifactDir, { recursive: true });
    fs.mkdirSync(this.downloadsDir, { recursive: true });
    try {
      this.pruneDownloadedUpdates();
    } catch {
      // ignore startup download cleanup errors
    }

    this.disposed = false;
    this.nodeBinary = this.resolveNodeBinary();
    this.settings = this.loadSettings();
    const historyCalls = this.countAuditToolCalls();
    if (historyCalls > (Number(this.settings.totalToolCalls) || 0)) {
      this.settings.totalToolCalls = historyCalls;
    }

    // VPN-like session states: "idle" | "connecting" | "connected" | "disconnecting" | "error"
    this.phase = "idle";
    this.phaseDetail = "";
    this.errorMessage = "";
    this.connectedAt = null;
    this.sessionPort = null;
    this.sessionSecret = "";
    this.publicOrigin = "";
    this.generation = 0;

    this.backendChild = null;
    this.backendHotSwapping = false;
    this.hotSwapTimer = null;
    this.activeHotSwapPromise = null;
    this.tunnelChild = null;
    this.cfAuthChild = null;
    this.cfAuthLoginUrl = "";
    this.sseRequest = null;
    this.sseResponse = null;
    this.sseReadline = null;
    this.sseReconnectTimer = null;
    this.agentDiscoveryTimer = null;
  }

  readCurrentVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.rootDir, "package.json"), "utf8"));
      if (pkg?.version) return String(pkg.version);
    } catch {}
    return "0.2.0";
  }

  getBundledAppDir() {
    return process.env.LOCAL_MCP_BUNDLED_APP_DIR || this.bundledAppDir || this.rootDir;
  }

  importAppModule(...segments) {
    return import(pathToFileURL(path.join(this.rootDir, ...segments)).href);
  }

  getRuntimeAbi() {
    const bundledDir = this.getBundledAppDir();
    let electronVer = process.versions.electron;
    if (!electronVer) {
      try {
        const elPkg = JSON.parse(
          fs.readFileSync(path.join(bundledDir, "node_modules", "electron", "package.json"), "utf8")
        );
        if (elPkg?.version) electronVer = elPkg.version;
      } catch {}
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(bundledDir, "package.json"), "utf8"));
      if (!electronVer && pkg?.devDependencies?.electron) {
        electronVer = String(pkg.devDependencies.electron).replace(/^[^\d]*/, "");
      }
      return computeRuntimeAbi(pkg, electronVer);
    } catch {
      return computeRuntimeAbi({}, electronVer);
    }
  }

  hasStagedHotVersion(targetVer) {
    try {
      const { stagedFile } = getHotUpdatePaths(this.dataDir);
      if (!fs.existsSync(stagedFile)) return false;
      const staged = JSON.parse(fs.readFileSync(stagedFile, "utf8"));
      return staged?.version === targetVer && staged?.runtimeAbi === this.getRuntimeAbi();
    } catch {
      return false;
    }
  }

  pickPlatformDownloadUrl(downloads, fallbackPage, { platform = process.platform, env = process.env } = {}) {
    if (!downloads || typeof downloads !== "object") return fallbackPage;
    if (platform === "darwin") return downloads.macZip || downloads.macDmg || fallbackPage;
    if (platform === "linux") {
      if (env?.APPIMAGE) {
        return downloads.linuxAppImage || downloads.linuxDeb || fallbackPage;
      }
      return downloads.linuxDeb || downloads.linuxAppImage || fallbackPage;
    }
    if (this.mode === "portable") return downloads.winPortable || downloads.winSetup || fallbackPage;
    return downloads.winSetup || downloads.winPortable || fallbackPage;
  }

  async fetchSingleUpdateSource(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
          "User-Agent": `LocalMCP/${this.appVersion}`,
        },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      let latestVersion = "";
      let notes = [];
      let notesI18n = {};
      let releasePage = "https://github.com/dlaq/local-mcp/releases/latest";
      let downloadUrl = releasePage;
      let patchUrl = "";
      let patchManifestUrl = "";
      let hasManifestDownloads = false;
      let sourceKind = "manifest";

      if (data?.version) {
        latestVersion = String(data.version).replace(/^v/i, "").trim();
        if (data.notesI18n && typeof data.notesI18n === "object") {
          for (const k of ["zh", "en", "ja"]) {
            if (Array.isArray(data.notesI18n[k]) && data.notesI18n[k].length > 0) {
              notesI18n[k] = data.notesI18n[k].map(String);
            }
          }
        }
        notes = Array.isArray(data.notes) ? data.notes.map(String) : notesI18n.zh || [];
        releasePage = data.releasePage || releasePage;
        downloadUrl = this.pickPlatformDownloadUrl(data.downloads, releasePage);
        patchUrl =
          data.downloads?.patch ||
          `https://github.com/dlaq/local-mcp/releases/download/v${latestVersion}/patch-LocalMCP-${latestVersion}-app-patch.zip`;
        patchManifestUrl =
          data.downloads?.patchManifest ||
          `https://github.com/dlaq/local-mcp/releases/download/v${latestVersion}/patch-manifest.json`;
        hasManifestDownloads = Boolean(data.downloads);
      } else if (data?.tag_name) {
        sourceKind = "github_release";
        latestVersion = String(data.tag_name).replace(/^v/i, "").trim();
        const parsed = parseReleaseMarkdownNotes(data.body);
        notes = parsed.notes;
        notesI18n = parsed.notesI18n;
        releasePage = data.html_url || releasePage;
        const assetDownloads = {};
        if (Array.isArray(data.assets)) {
          for (const a of data.assets) {
            const name = String(a?.name || "");
            const dl = String(a?.browser_download_url || "");
            if (!name || !dl) continue;
            if (name.endsWith("-win-x64.msi") || name.includes("-win-x64-setup.")) assetDownloads.winSetup = dl;
            else if (name.endsWith("-win-x64-portable.zip")) assetDownloads.winPortable = dl;
            else if (name.endsWith("-mac-arm64.zip")) assetDownloads.macZip = dl;
            else if (name.endsWith("-mac-arm64.dmg")) assetDownloads.macDmg = dl;
            else if (name.endsWith("-linux-amd64.deb")) assetDownloads.linuxDeb = dl;
            else if (name.endsWith("-linux-x64.AppImage")) assetDownloads.linuxAppImage = dl;
            else if (name.endsWith("-app-patch.zip")) assetDownloads.patch = dl;
            else if (name === "patch-manifest.json") assetDownloads.patchManifest = dl;
          }
        }
        downloadUrl = this.pickPlatformDownloadUrl(assetDownloads, releasePage);
        patchUrl =
          assetDownloads.patch ||
          `https://github.com/dlaq/local-mcp/releases/download/v${latestVersion}/patch-LocalMCP-${latestVersion}-app-patch.zip`;
        patchManifestUrl =
          assetDownloads.patchManifest ||
          `https://github.com/dlaq/local-mcp/releases/download/v${latestVersion}/patch-manifest.json`;
      }

      if (!latestVersion) {
        throw new Error("Empty version");
      }
      return {
        latestVersion,
        notes,
        notesI18n,
        releasePage,
        downloadUrl,
        patchUrl,
        patchManifestUrl,
        hasManifestDownloads,
        sourceKind,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async verifyReleaseAssetsPublished(cand) {
    if (!cand || cand.sourceKind === "github_release") return true;
    const probeUrl = cand.patchManifestUrl || cand.downloadUrl;
    if (!probeUrl || probeUrl === cand.releasePage) return true;
    try {
      const res = await fetch(probeUrl, {
        method: "HEAD",
        redirect: "follow",
        signal: AbortSignal.timeout(4000),
        headers: { "User-Agent": `LocalMCP/${this.appVersion}` },
      });
      if (res.status === 404) {
        if (cand.downloadUrl && cand.downloadUrl !== probeUrl && cand.downloadUrl !== cand.releasePage) {
          const fallbackRes = await fetch(cand.downloadUrl, {
            method: "HEAD",
            redirect: "follow",
            signal: AbortSignal.timeout(4000),
            headers: { "User-Agent": `LocalMCP/${this.appVersion}` },
          });
          return fallbackRes.status !== 404;
        }
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  async checkForUpdates({ silent = false } = {}) {
    if (this.updateInfo.checking) return this.updateInfo;
    this.updateInfo = { ...this.updateInfo, checking: true, error: "" };
    this.emitState();

    const sources = this.updateSources || UPDATE_SOURCES;
    const settled = await Promise.allSettled(sources.map((url) => this.fetchSingleUpdateSource(url)));

    const valid = [];
    let lastErr = "";
    for (const item of settled) {
      if (item.status === "rejected") {
        lastErr = item.reason instanceof Error ? item.reason.message : String(item.reason);
        continue;
      }
      valid.push(item.value);
    }

    // Group by version so version.json notesI18n enriches github_release of the same version
    const byVersion = new Map();
    for (const cand of valid) {
      const prev = byVersion.get(cand.latestVersion);
      if (!prev) {
        byVersion.set(cand.latestVersion, { ...cand });
        continue;
      }
      byVersion.set(cand.latestVersion, {
        ...prev,
        ...(cand.hasManifestDownloads ? cand : {}),
        notes: cand.notes?.length ? cand.notes : prev.notes,
        notesI18n: Object.keys(cand.notesI18n || {}).length ? cand.notesI18n : prev.notesI18n,
        sourceKind: prev.sourceKind === "github_release" || cand.sourceKind === "github_release" ? "github_release" : prev.sourceKind,
      });
    }

    const sorted = Array.from(byVersion.values()).sort((a, b) => compareSemver(b.latestVersion, a.latestVersion));
    let best = null;
    for (const cand of sorted) {
      if (compareSemver(cand.latestVersion, this.appVersion) > 0) {
        const published = await this.verifyReleaseAssetsPublished(cand);
        if (!published) continue;
      }
      best = cand;
      break;
    }
    if (!best && sorted.length > 0) {
      best = sorted[sorted.length - 1];
    }

    if (best) {
      const hasUpdate = compareSemver(best.latestVersion, this.appVersion) > 0;
      const readyToApply = hasUpdate && this.hasStagedHotVersion(best.latestVersion);
      let updateMode = "";
      let expectedBytes = 0;
      if (hasUpdate) {
        const probe = await this.probeUpdateModeAndSize(best);
        updateMode = probe.updateMode;
        expectedBytes = probe.expectedBytes;
      }
      this.updateInfo = {
        ...this.updateInfo,
        currentVersion: this.appVersion,
        latestVersion: best.latestVersion,
        hasUpdate,
        readyToApply,
        updateMode,
        expectedBytes,
        notes: best.notes || [],
        notesI18n: best.notesI18n || {},
        releasePage: best.releasePage,
        downloadUrl: best.downloadUrl,
        patchUrl: best.patchUrl,
        patchManifestUrl: best.patchManifestUrl,
        checking: false,
        downloading: false,
        retrying: false,
        checkedAt: new Date().toISOString(),
        error: "",
      };
      this.emitState();
      return this.updateInfo;
    }

    this.updateInfo = {
      ...this.updateInfo,
      checking: false,
      checkedAt: new Date().toISOString(),
      error: silent ? "" : `检查失败: ${lastErr || "网络不可达"}`,
    };
    this.emitState();
    return this.updateInfo;
  }

  getTrustedReleaseHostRegex() {
    return this.allowLoopbackPatchForTests
      ? /^https?:\/\/(127\.0\.0\.1:\d+\/|github\.com\/dlaq\/local-mcp\/|objects\.githubusercontent\.com\/|release-assets\.githubusercontent\.com\/)/i
      : /^https:\/\/(github\.com\/dlaq\/local-mcp\/|objects\.githubusercontent\.com\/|release-assets\.githubusercontent\.com\/)/i;
  }

  async fetchContentLengthHead(url, timeoutMs = 3500) {
    if (!url || !/^https?:\/\//i.test(url)) return 0;
    try {
      const res = await fetch(url, {
        method: "HEAD",
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "User-Agent": `LocalMCP/${this.appVersion}` },
      });
      if (!res.ok) return 0;
      const len = Number(res.headers.get("content-length") || 0);
      return Number.isFinite(len) && len > 0 ? len : 0;
    } catch {
      return 0;
    }
  }

  async probeUpdateModeAndSize(cand) {
    const trustedHostRe = this.getTrustedReleaseHostRegex();
    const hotPreconditionsOk = Boolean(
      this.isBundled &&
        this.mode !== "dev" &&
        (this.allowLoopbackPatchForTests || this.hasBundledCuaDriver()) &&
        (this.allowLoopbackPatchForTests || !(this.mode === "installed" && isLegacyProgramFilesInstall()))
    );
    const manifestUrl = String(cand?.patchManifestUrl || "").trim();
    const patchUrl = String(cand?.patchUrl || "").trim();

    if (hotPreconditionsOk && trustedHostRe.test(manifestUrl) && trustedHostRe.test(patchUrl)) {
      try {
        const res = await fetch(manifestUrl, {
          redirect: "follow",
          signal: AbortSignal.timeout(3500),
          headers: { Accept: "application/json", "User-Agent": `LocalMCP/${this.appVersion}` },
        });
        if (res.ok) {
          const manifest = await res.json();
          if (manifest && manifest.runtimeAbi === this.getRuntimeAbi()) {
            const patchSize = Number(manifest.patchSize || 0);
            return {
              updateMode: "hot",
              expectedBytes: Number.isFinite(patchSize) && patchSize > 0 ? patchSize : 0,
            };
          }
        }
      } catch {
        // Fall through to full update mode probe
      }
    }

    const dlUrl = String(cand?.downloadUrl || "").trim();
    const expectedBytes =
      dlUrl && dlUrl !== cand?.releasePage ? await this.fetchContentLengthHead(dlUrl, 3500) : 0;
    return {
      updateMode: "full",
      expectedBytes,
    };
  }

  pruneDownloadedUpdates({ nowMs = Date.now(), maxAgeMs = 48 * 60 * 60 * 1000, scanDirs } = {}) {
    const dirs = Array.isArray(scanDirs)
      ? Array.from(new Set(scanDirs.filter(Boolean)))
      : Array.from(new Set([this.downloadsDir, os.tmpdir()].filter(Boolean)));
    const installerRe = /^LocalMCP-.*(?:\.msi|\.exe|\.dmg|\.deb|\.AppImage|-portable\.zip|-mac-arm64\.zip)$/i;
    const versionRe = /^LocalMCP-v?(\d+\.\d+\.\d+)(?:-|\.)/i;
    const removed = [];
    const kept = [];

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const entryNames = new Set(entries.map((e) => e.name));
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        let isPart = false;
        let isMeta = false;
        let baseName = name;
        if (name.endsWith(".part.meta.json")) {
          isMeta = true;
          baseName = name.slice(0, -".part.meta.json".length);
        } else if (name.endsWith(".part")) {
          isPart = true;
          baseName = name.slice(0, -".part".length);
        }
        if (!installerRe.test(baseName)) continue;

        const fullPath = path.join(dir, name);
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const ageMs = nowMs - stat.mtimeMs;
        const vm = baseName.match(versionRe);
        const fileVer = vm ? vm[1] : "";
        const isOutdatedVersion = Boolean(fileVer && compareSemver(fileVer, this.appVersion) <= 0);
        const isExpired = ageMs > maxAgeMs;
        const isOrphanMeta = isMeta && !entryNames.has(`${baseName}.part`);
        const isFinishedUnversionedOrNonPart =
          !isPart && !isMeta && (!fileVer || path.resolve(dir) !== path.resolve(this.downloadsDir));

        if (isOutdatedVersion || isExpired || isOrphanMeta || isFinishedUnversionedOrNonPart) {
          try {
            fs.rmSync(fullPath, { force: true });
            removed.push(fullPath);
          } catch {
            // ignore locked file cleanup error
          }
        } else {
          kept.push(fullPath);
        }
      }
    }
    return { removed, kept };
  }

  hasBundledCuaDriver() {
    if (!this.binDir) return false;
    const exe = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
    return fs.existsSync(path.join(this.binDir, exe));
  }

  readBundledBaseVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.getBundledAppDir(), "package.json"), "utf8"));
      return String(pkg?.version || "").trim();
    } catch {
      return "";
    }
  }

  async fetchBufferWithRetry(url, { accept = "*/*", timeoutMs = 15000, onRetry } = {}) {
    const delays = Array.isArray(this.hotRetryDelaysMs) ? this.hotRetryDelaysMs : [600, 1200, 2000];
    let lastErr = null;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error("Request timeout")), timeoutMs);
      try {
        const res = await fetch(url, {
          redirect: "follow",
          signal: ctrl.signal,
          headers: { Accept: accept, "User-Agent": `LocalMCP/${this.appVersion}` },
        });
        if (res.status === 404) {
          return { ok: false, status: 404, buffer: null };
        }
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          return { ok: true, status: res.status, buffer: buf };
        }
        const err = new Error(`HTTP ${res.status}`);
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          return { ok: false, status: res.status, buffer: null, error: err };
        }
        lastErr = err;
      } catch (err) {
        lastErr = err;
      } finally {
        clearTimeout(timer);
      }
      if (attempt < delays.length) {
        if (typeof onRetry === "function") onRetry(attempt + 1, lastErr);
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
    }
    throw lastErr || new Error("Network error");
  }

  async stageHotUpdateIfCompatible({ silent = false } = {}) {
    if (!this.isBundled || this.mode === "dev") {
      return { mode: "full", reason: "dev_mode" };
    }
    if (!this.allowLoopbackPatchForTests && !this.hasBundledCuaDriver()) {
      return { mode: "full", reason: "missing_cua_driver_binary" };
    }
    if (!this.allowLoopbackPatchForTests && this.mode === "installed" && isLegacyProgramFilesInstall()) {
      return { mode: "full", reason: "legacy_program_files_install" };
    }
    if (!this.updateInfo.hasUpdate || !this.updateInfo.latestVersion) {
      await this.checkForUpdates({ silent: true });
    }
    if (!this.updateInfo.hasUpdate) {
      return { mode: "none" };
    }
    if (this.hasStagedHotVersion(this.updateInfo.latestVersion)) {
      this.updateInfo = { ...this.updateInfo, readyToApply: true };
      this.emitState();
      return { mode: "hot", alreadyStaged: true };
    }

    const trustedHostRe = this.getTrustedReleaseHostRegex();
    const manifestUrl = String(this.updateInfo.patchManifestUrl || "").trim();
    const patchUrl = String(this.updateInfo.patchUrl || "").trim();
    if (!trustedHostRe.test(manifestUrl) || !trustedHostRe.test(patchUrl)) {
      return { mode: "full", reason: "untrusted_or_missing_patch_url" };
    }

    try {
      const mFetched = await this.fetchBufferWithRetry(manifestUrl, {
        accept: "application/json",
        timeoutMs: 12000,
      });
      if (!mFetched.ok) {
        if (mFetched.status === 404) {
          return { mode: "full", reason: "manifest_http_404" };
        }
        return { mode: "error", reason: `manifest_http_${mFetched.status}` };
      }
      const manifest = JSON.parse(mFetched.buffer.toString("utf8"));
      const currentAbi = this.getRuntimeAbi();
      if (!manifest || manifest.runtimeAbi !== currentAbi) {
        return { mode: "full", reason: "runtime_abi_changed" };
      }

      const expectedPatchBytes = Number(manifest.patchSize || 0) || 0;
      if (!silent) {
        this.updateInfo = {
          ...this.updateInfo,
          downloading: true,
          retrying: false,
          downloadProgress: 10,
          downloadedBytes: 0,
          totalBytes: expectedPatchBytes,
          error: "",
        };
        this.emitState();
      }

      const pFetched = await this.fetchBufferWithRetry(patchUrl, {
        timeoutMs: 25000,
        onRetry: () => {
          if (!silent) {
            this.updateInfo = { ...this.updateInfo, downloading: true, retrying: true };
            this.emitState();
          }
        },
      });
      if (!pFetched.ok || !pFetched.buffer) {
        if (!silent) {
          this.updateInfo = { ...this.updateInfo, downloading: false, retrying: false };
          this.emitState();
        }
        return { mode: "error", reason: `patch_http_${pFetched.status}` };
      }
      const zipBuffer = pFetched.buffer;

      const staged = stageHotPatch({
        zipBuffer,
        expectedSha256: manifest.patchSha256,
        targetVersion: manifest.version || this.updateInfo.latestVersion,
        expectedRuntimeAbi: manifest.runtimeAbi,
        currentVersion: this.appVersion,
        currentRuntimeAbi: currentAbi,
        dataDir: this.dataDir,
        bundledAppDir: this.getBundledAppDir(),
      });

      this.updateInfo = {
        ...this.updateInfo,
        downloading: false,
        retrying: false,
        downloadProgress: 100,
        downloadedBytes: zipBuffer.length,
        totalBytes: zipBuffer.length,
        readyToApply: true,
        error: "",
      };
      this.writeAppLog("info", `Staged lightweight hot-update v${staged.version} (${zipBuffer.length} bytes)`);
      this.emitState();
      return { mode: "hot", staged };
    } catch (err) {
      if (!silent) {
        this.updateInfo = { ...this.updateInfo, downloading: false, retrying: false };
        this.emitState();
      }
      this.writeAppLog("warn", `Hot-update stage failed: ${err?.message || err}`);
      return { mode: "error", reason: err?.message || String(err) };
    }
  }

  async downloadAndPrepareUpdate() {
    if (this.updateInfo.downloading) {
      throw new Error("更新包正在下载中，请稍候");
    }
    if (!this.updateInfo.downloadUrl) {
      await this.checkForUpdates({ silent: false });
    }
    const rawUrl = String(this.updateInfo.downloadUrl || "").trim();
    const trustedHostRe = this.getTrustedReleaseHostRegex();
    if (!rawUrl || !trustedHostRe.test(rawUrl)) {
      throw new Error("未获取到直连安装包地址，请在浏览器打开下载页");
    }
    const parsed = new URL(rawUrl);
    const baseName =
      path.basename(parsed.pathname) || `LocalMCP-${this.updateInfo.latestVersion || "latest"}-setup.exe`;
    const ext = path.extname(baseName).toLowerCase();
    if (![".exe", ".dmg", ".zip", ".msi", ".deb", ".appimage"].includes(ext)) {
      throw new Error("当前更新链接为网页地址，请在浏览器打开下载");
    }

    fs.mkdirSync(this.downloadsDir, { recursive: true });
    const destPath = path.join(this.downloadsDir, baseName);
    const partPath = `${destPath}.part`;
    const metaPath = `${destPath}.part.meta.json`;

    const readPartMeta = () => {
      try {
        if (!fs.existsSync(metaPath)) return null;
        return JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {
        return null;
      }
    };
    const writePartMeta = (meta) => {
      try {
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
      } catch {
        // ignore metadata write errors
      }
    };
    const parseContentRangeTotal = (headerVal) => {
      const m = String(headerVal || "").match(/\/(\d+)\s*$/);
      if (!m) return 0;
      const n = Number(m[1]);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };

    if (fs.existsSync(destPath)) {
      let destSize = 0;
      try {
        destSize = fs.statSync(destPath).size;
      } catch {
        destSize = 0;
      }
      let knownTotal =
        this.updateInfo.updateMode === "full" && Number(this.updateInfo.expectedBytes) > 0
          ? Number(this.updateInfo.expectedBytes)
          : 0;
      if (!knownTotal) {
        const meta = readPartMeta();
        if (meta && meta.url === rawUrl && Number(meta.totalBytes) > 0) {
          knownTotal = Number(meta.totalBytes);
        }
      }
      if (!knownTotal && destSize > 0) {
        knownTotal = await this.fetchContentLengthHead(rawUrl, 3500);
      }
      if (destSize > 0 && knownTotal > 0 && destSize === knownTotal) {
        fs.rmSync(partPath, { force: true });
        fs.rmSync(metaPath, { force: true });
        this.updateInfo = {
          ...this.updateInfo,
          downloading: false,
          retrying: false,
          downloadProgress: 100,
          downloadedBytes: destSize,
          totalBytes: knownTotal,
          error: "",
        };
        this.emitState();
        return { ok: true, installerPath: destPath, ext, reused: true, bytes: destSize };
      }
    }

    const initialMeta = readPartMeta();
    const initialPartSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    const initialTotal =
      Number(initialMeta?.totalBytes) ||
      (this.updateInfo.updateMode === "full" ? Number(this.updateInfo.expectedBytes) || 0 : 0);
    const initialPct =
      initialTotal > 0 && initialPartSize > 0
        ? Math.min(99, Math.floor((initialPartSize / initialTotal) * 100))
        : 0;

    this.updateInfo = {
      ...this.updateInfo,
      downloading: true,
      retrying: false,
      downloadProgress: initialPct,
      downloadedBytes: initialPartSize,
      totalBytes: initialTotal,
      error: "",
    };
    this.emitState();

    const retryDelays = Array.isArray(this.downloadRetryDelaysMs)
      ? this.downloadRetryDelaysMs
      : [1000, 2000, 4000, 6000, 8000];
    const stallTimeoutMs = this.downloadStallTimeoutMs || 25000;

    let knownTotal = initialTotal;
    let lastError = null;
    let completed = false;
    let attemptsUsed = 0;

    try {
      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        attemptsUsed = attempt + 1;
        let meta = readPartMeta();
        if (meta && meta.url && meta.url !== rawUrl) {
          fs.rmSync(partPath, { force: true });
          fs.rmSync(metaPath, { force: true });
          meta = null;
        }
        let offset = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
        const headers = { "User-Agent": `LocalMCP/${this.appVersion}` };
        if (offset > 0) {
          headers.Range = `bytes=${offset}-`;
          if (meta?.etag) {
            headers["If-Range"] = meta.etag;
          } else if (meta?.lastModified) {
            headers["If-Range"] = meta.lastModified;
          }
        }

        const ctrl = new AbortController();
        let stallTimer = null;
        const resetStallTimer = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            ctrl.abort(new Error(`下载超时（${Math.round(stallTimeoutMs / 1000)}s 无响应）`));
          }, stallTimeoutMs);
        };

        try {
          resetStallTimer();
          const res = await fetch(rawUrl, {
            redirect: "follow",
            signal: ctrl.signal,
            headers,
          });
          resetStallTimer();

          if (res.status === 416) {
            const remoteTotal = parseContentRangeTotal(res.headers.get("content-range")) || Number(meta?.totalBytes) || 0;
            if (offset > 0 && remoteTotal > 0 && offset === remoteTotal) {
              knownTotal = remoteTotal;
              completed = true;
              break;
            }
            fs.rmSync(partPath, { force: true });
            fs.rmSync(metaPath, { force: true });
            throw new Error("HTTP 416 range mismatch");
          }

          if (res.status !== 200 && res.status !== 206) {
            const err = new Error(`下载失败 (HTTP ${res.status})`);
            if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
              err.nonRetryable = true;
            }
            throw err;
          }
          if (!res.body) {
            throw new Error("下载失败: 空响应体");
          }

          let writeFlags = "w";
          let received = 0;
          let totalBytes = 0;
          if (res.status === 206 && offset > 0) {
            writeFlags = "a";
            received = offset;
            const crTotal = parseContentRangeTotal(res.headers.get("content-range"));
            const cl = Number(res.headers.get("content-length") || 0);
            totalBytes = crTotal || (cl > 0 ? offset + cl : Number(meta?.totalBytes) || knownTotal || 0);
          } else {
            writeFlags = "w";
            offset = 0;
            received = 0;
            totalBytes = Number(res.headers.get("content-length") || 0);
          }
          if (totalBytes > 0) {
            knownTotal = totalBytes;
          }

          writePartMeta({
            url: rawUrl,
            etag: res.headers.get("etag") || meta?.etag || "",
            lastModified: res.headers.get("last-modified") || meta?.lastModified || "",
            totalBytes: knownTotal,
            updatedAt: new Date().toISOString(),
          });

          const startPct = knownTotal > 0 ? Math.min(99, Math.floor((received / knownTotal) * 100)) : 0;
          this.updateInfo = {
            ...this.updateInfo,
            downloading: true,
            retrying: false,
            downloadProgress: startPct,
            downloadedBytes: received,
            totalBytes: knownTotal,
            error: "",
          };
          this.emitState();

          const ws = fs.createWriteStream(partPath, { flags: writeFlags });
          let lastEmitAt = Date.now();
          let lastPct = startPct;

          const closeStreamSafe = () =>
            new Promise((resolve) => {
              if (ws.closed || ws.destroyed) {
                resolve();
                return;
              }
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                resolve();
              };
              ws.once("finish", finish);
              ws.once("close", finish);
              ws.once("error", finish);
              try {
                ws.end();
              } catch {
                finish();
              }
            });

          await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (err) => {
              if (settled) return;
              settled = true;
              if (err) reject(err);
              else resolve();
            };
            ws.on("error", finish);

            (async () => {
              try {
                for await (const chunk of res.body) {
                  resetStallTimer();
                  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                  if (!ws.write(buf)) {
                    await new Promise((r) => ws.once("drain", r));
                  }
                  received += buf.length;
                  const now = Date.now();
                  const pct = knownTotal > 0 ? Math.min(99, Math.floor((received / knownTotal) * 100)) : 0;
                  if (pct !== lastPct || now - lastEmitAt >= 250) {
                    lastPct = pct;
                    lastEmitAt = now;
                    this.updateInfo = {
                      ...this.updateInfo,
                      downloading: true,
                      retrying: false,
                      downloadProgress: pct,
                      downloadedBytes: received,
                      totalBytes: knownTotal,
                    };
                    this.emitState();
                  }
                }
                await closeStreamSafe();
                finish();
              } catch (streamErr) {
                await closeStreamSafe();
                finish(streamErr);
              }
            })();
          });

          if (knownTotal > 0 && received < knownTotal) {
            throw new Error(`连接提前断开 (${received}/${knownTotal} bytes)`);
          }
          completed = true;
          break;
        } catch (err) {
          lastError = err;
          if (err?.nonRetryable || attempt >= retryDelays.length) {
            throw err;
          }
          const curBytes = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
          const retryPct = knownTotal > 0 ? Math.min(99, Math.floor((curBytes / knownTotal) * 100)) : 0;
          this.updateInfo = {
            ...this.updateInfo,
            downloading: true,
            retrying: true,
            downloadProgress: retryPct,
            downloadedBytes: curBytes,
            totalBytes: knownTotal,
            error: "",
          };
          this.emitState();
          this.writeAppLog(
            "warn",
            `Update download interrupted (attempt ${attempt + 1}/${retryDelays.length + 1}, ${curBytes}/${knownTotal || "?"} bytes): ${err?.message || err}`
          );
          await new Promise((r) => setTimeout(r, retryDelays[attempt]));
        } finally {
          if (stallTimer) clearTimeout(stallTimer);
        }
      }

      if (!completed) {
        throw lastError || new Error("下载未完成");
      }

      const finalSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      if (knownTotal > 0 && finalSize !== knownTotal) {
        throw new Error(`文件体积校验不匹配 (${finalSize}/${knownTotal} bytes)`);
      }
      if (fs.existsSync(destPath)) {
        fs.rmSync(destPath, { force: true });
      }
      fs.renameSync(partPath, destPath);
      fs.rmSync(metaPath, { force: true });

      this.updateInfo = {
        ...this.updateInfo,
        downloading: false,
        retrying: false,
        downloadProgress: 100,
        downloadedBytes: finalSize,
        totalBytes: finalSize,
        error: "",
      };
      this.emitState();
      return { ok: true, installerPath: destPath, ext, bytes: finalSize, attempts: attemptsUsed };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateInfo = {
        ...this.updateInfo,
        downloading: false,
        retrying: false,
        error: `下载失败: ${msg}`,
      };
      this.emitState();
      throw err;
    }
  }

  appendBoundedLog(filePath, text, maxBytes = 5 * 1024 * 1024) {
    try {
      const incoming = Buffer.byteLength(text, "utf8");
      if (fs.existsSync(filePath)) {
        const size = fs.statSync(filePath).size;
        if (size + incoming > maxBytes) {
          const backupPath = `${filePath}.1`;
          try {
            fs.rmSync(backupPath, { force: true });
          } catch {}
          try {
            fs.renameSync(filePath, backupPath);
          } catch {
            fs.writeFileSync(filePath, "", "utf8");
          }
        }
      }
      fs.appendFileSync(filePath, text, "utf8");
    } catch {}
  }

  writeAppLog(level, message) {
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${message}\n`;
    this.appendBoundedLog(this.mainLogPath, line);
  }

  resolveNodeBinary() {
    const startupCfgPath = path.join(this.artifactDir, "startup-config.json");
    try {
      if (fs.existsSync(startupCfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(startupCfgPath, "utf8"));
        if (cfg.NodePath && fs.existsSync(cfg.NodePath)) {
          return cfg.NodePath;
        }
      }
    } catch {}

    const candidates =
      process.platform === "win32"
        ? [
            path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"),
            process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, "node.exe") : "",
            process.env.FNM_MULTISHELL_PATH ? path.join(process.env.FNM_MULTISHELL_PATH, "node.exe") : "",
            process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, "bin", "node.exe") : "",
          ]
        : ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];

    for (const item of candidates) {
      if (item && fs.existsSync(item)) return item;
    }
    return process.platform === "win32" ? "node.exe" : "node";
  }

  resolveSshBinary() {
    const ext = process.platform === "win32" ? ".exe" : "";
    const candidates = [
      this.binDir ? path.join(this.binDir, `ssh${ext}`) : "",
      path.join(this.rootDir, "bin", `ssh${ext}`),
      process.platform === "win32" ? "C:\\Windows\\System32\\OpenSSH\\ssh.exe" : "/usr/bin/ssh",
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return process.platform === "win32" ? "ssh.exe" : "ssh";
  }

  resolveCloudflaredBinary() {
    const ext = process.platform === "win32" ? ".exe" : "";
    const candidates = [
      this.binDir ? path.join(this.binDir, `cloudflared${ext}`) : "",
      path.join(this.rootDir, "bin", `cloudflared${ext}`),
      path.join(this.rootDir, ".bin", `cloudflared${ext}`),
      process.platform === "darwin" ? "/opt/homebrew/bin/cloudflared" : "",
      process.platform === "darwin" ? "/usr/local/bin/cloudflared" : "",
      process.platform === "linux" ? "/usr/local/bin/cloudflared" : "",
      process.platform === "linux" ? "/usr/bin/cloudflared" : "",
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  }

  readInitialSeedFromDotEnv() {
    try {
      if (!fs.existsSync(this.baseEnvPath)) return {};
      return dotenv.parse(fs.readFileSync(this.baseEnvPath, "utf8"));
    } catch {
      return {};
    }
  }

  detectSystemDrives() {
    const found = [];
    if (process.platform === "win32") {
      for (let code = 67; code <= 90; code += 1) {
        const drive = `${String.fromCharCode(code)}:\\`;
        try {
          if (fs.existsSync(drive)) found.push(drive);
        } catch {}
      }
    } else if (process.platform === "darwin") {
      found.push("/");
      try {
        if (fs.existsSync("/Volumes")) {
          for (const entry of fs.readdirSync("/Volumes", { withFileTypes: true })) {
            if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith(".")) {
              found.push(path.join("/Volumes", entry.name));
            }
          }
        }
      } catch {}
    } else {
      found.push(os.homedir());
      for (const mountParent of ["/mnt", "/media"]) {
        try {
          if (fs.existsSync(mountParent)) {
            for (const entry of fs.readdirSync(mountParent, { withFileTypes: true })) {
              if (entry.isDirectory() && !entry.name.startsWith(".")) {
                found.push(path.join(mountParent, entry.name));
              }
            }
          }
        } catch {}
      }
    }
    return found.length > 0 ? Array.from(new Set(found)) : [os.homedir()];
  }

  loadSettings() {
    const seed = this.readInitialSeedFromDotEnv();
    const seedRoots = String(seed.LOCAL_CONTROL_ROOTS || "")
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter((s) => s && fs.existsSync(s));
    const detectedDrives = this.detectSystemDrives();
    const defaultManualRoots = seedRoots.length > 0 ? seedRoots : [os.homedir()];

    let seedCfHost = "";
    try {
      if (seed.PUBLIC_MCP_URL) seedCfHost = new URL(seed.PUBLIC_MCP_URL).host;
    } catch {}

    const suggestedCfPrefix = this.getDefaultCfAuthPrefix();
    this._suggestedCfPrefix = suggestedCfPrefix;

    const defaults = {
      connectionMode: seed.CONNECTION_MODE === "local" ? "local" : "tunnel",
      primarySkillDir: seed.PRIMARY_SKILL_DIR || "",
      theme: "auto",
      language: "auto",
      tunnelProvider: "auto",
      deviceName: String(seed.MCP_SERVER_NAME || "").trim(),
      cfAuthHostname: seedCfHost,
      cfAuthPrefix: suggestedCfPrefix,
      cfAuthZoneName: "",
      cfAuthZoneId: "",
      cfAuthTunnelName: "mcp-local-control",
      frpServerAddr: "",
      frpServerPort: 7000,
      frpAuthToken: "",
      frpUser: "",
      frpProtocol: "tcp",
      frpTlsEnable: false,
      frpProxyType: "http",
      frpRemotePort: "",
      frpCustomDomain: "",
      frpSubdomain: "",
      frpPublicUrl: "",
      autoConnect: false,
      autoUpdate: true,
      autoScanDrives: true,
      autoInjectMesh: true,
      enabledSkillPacks: [],
      disabledSkills: [],
      disabledSessionEngines: [],
      launchAtStartup: false,
      silentStartup: false,
      lightweightModeOnClose: true,
      rotateKeyEachSession: false,
      persistedSecretKey: seed.SECRET_KEY?.trim() || this.generateShortSecret(),
      launchCount: 0,
      everConnected: false,
      totalToolCalls: 0,
      communityPromptDismissed: false,
      communityPromptSnoozeUntil: 0,
      communityPromptSnoozedLaunch: 0,
      communityPromptSnoozedCalls: 0,
      permissions: {
        ALLOW_WRITES: seed.ALLOW_WRITES !== undefined ? seed.ALLOW_WRITES === "1" : true,
        ALLOW_SHELL: seed.ALLOW_SHELL !== undefined ? seed.ALLOW_SHELL === "1" : true,
        ALLOW_SCREENSHOT: seed.ALLOW_SCREENSHOT !== undefined ? seed.ALLOW_SCREENSHOT === "1" : true,
        ALLOW_OPEN: seed.ALLOW_OPEN !== undefined ? seed.ALLOW_OPEN === "1" : true,
        ALLOW_GUI: seed.ALLOW_GUI !== undefined ? seed.ALLOW_GUI === "1" : true,
        ALLOW_APPLESCRIPT:
          seed.ALLOW_APPLESCRIPT !== undefined
            ? seed.ALLOW_APPLESCRIPT === "1"
            : process.platform === "darwin",
        ALLOW_AGENTS: seed.ALLOW_AGENTS !== undefined ? seed.ALLOW_AGENTS === "1" : true,
      },
      manualAllowedRoots: defaultManualRoots,
      allowedRoots: Array.from(new Set([...detectedDrives, ...seedRoots])),
    };

    const parseSettingsFile = (filePath) => {
      if (!filePath || !fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid settings object");
      }
      return parsed;
    };

    let saved = null;
    const bakPath = `${this.settingsPath}.bak`;
    try {
      saved = parseSettingsFile(this.settingsPath);
    } catch {
      try {
        if (fs.existsSync(this.settingsPath)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          fs.copyFileSync(this.settingsPath, `${this.settingsPath}.corrupt-${stamp}`);
        }
      } catch {}
      try {
        saved = parseSettingsFile(bakPath);
        if (saved) {
          fs.writeFileSync(this.settingsPath, JSON.stringify(saved, null, 2), "utf8");
        }
      } catch {
        saved = null;
      }
    }

    try {
      if (saved) {
        const autoScanDrives = saved.autoScanDrives !== undefined ? Boolean(saved.autoScanDrives) : true;
        const savedValidRoots =
          Array.isArray(saved.allowedRoots) && saved.allowedRoots.length > 0
            ? saved.allowedRoots.filter((p) => p && fs.existsSync(p))
            : [];
        const savedManualRoots =
          Array.isArray(saved.manualAllowedRoots) && saved.manualAllowedRoots.length > 0
            ? saved.manualAllowedRoots.filter((p) => p && fs.existsSync(p))
            : savedValidRoots.filter((p) => !detectedDrives.includes(p));
        const manualAllowedRoots = savedManualRoots.length > 0 ? savedManualRoots : defaultManualRoots;
        const effectiveRoots = !autoScanDrives && Array.isArray(saved.allowedRoots) ? savedValidRoots : autoScanDrives
          ? Array.from(new Set([...detectedDrives, ...savedValidRoots]))
          : savedValidRoots.length > 0
          ? savedValidRoots
          : manualAllowedRoots;

        return {
          ...defaults,
          ...saved,
          autoConnect: Boolean(saved.autoConnect),
          autoUpdate: saved.autoUpdate !== false,
          autoScanDrives,
          autoInjectMesh: saved.autoInjectMesh !== false,
          enabledSkillPacks: Array.isArray(saved.enabledSkillPacks)
            ? Array.from(new Set(saved.enabledSkillPacks.map((s) => String(s || "").trim()).filter(Boolean)))
            : [],
          disabledSkills: Array.isArray(saved.disabledSkills)
            ? Array.from(new Set(saved.disabledSkills.map((s) => String(s || "").trim()).filter(Boolean)))
            : [],
          disabledSessionEngines: Array.isArray(saved.disabledSessionEngines)
            ? Array.from(new Set(saved.disabledSessionEngines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)))
            : [],
          manualAllowedRoots,
          permissions: {
            ...defaults.permissions,
            ...(saved.permissions && typeof saved.permissions === "object" ? saved.permissions : {}),
          },
          allowedRoots: effectiveRoots,
        };
      }
    } catch {}
    return defaults;
  }

  generateShortSecret() {
    return crypto.randomUUID();
  }

  getDefaultDeviceName() {
    const rawHost = String(os.hostname() || "")
      .trim()
      .replace(/\.local$/i, "");
    const fallback = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
    return rawHost ? `LocalMCP (${rawHost})` : `LocalMCP (${fallback})`;
  }

  getDefaultCfAuthPrefix(opts = {}) {
    return generateTunnelSubdomainPrefix(opts);
  }

  suggestCloudflarePrefix(opts = {}) {
    return generateTunnelSubdomainPrefix(opts);
  }

  saveSettings(partial = {}) {
    if (partial.connectionMode !== undefined && (!["local", "tunnel"].includes(partial.connectionMode) || !["stopped", "idle", "error"].includes(this.phase))) throw new Error("请先停止服务");
    const nextPerms = partial.permissions
      ? { ...this.settings.permissions, ...partial.permissions }
      : this.settings.permissions;

    let nextRoots = this.settings.allowedRoots;
    if (Array.isArray(partial.allowedRoots)) {
      const valid = Array.from(
        new Set(
          partial.allowedRoots
            .map((r) => String(r || "").trim())
            .filter((r) => r && fs.existsSync(r))
        )
      );

      nextRoots = valid;
    }

    let nextSecret = this.settings.persistedSecretKey;
    if (partial.customSecretKey !== undefined) {
      const cleaned = String(partial.customSecretKey || "").trim();
      if (cleaned.length < 8 || /\s/.test(cleaned)) {
        throw new Error("自定义密钥需至少 8 位且不能包含空格");
      }
      nextSecret = cleaned;
    }
    if (partial.randomizeSecretKey) {
      nextSecret = this.generateShortSecret();
    }

    const rest = { ...partial };
    if (partial.primarySkillDir && /[\r\n]/.test(partial.primarySkillDir)) throw Error("目录路径含换行符");
    delete rest.customSecretKey;
    delete rest.randomizeSecretKey;
    delete rest.randomizeCfAuthPrefix;
    if (partial.randomizeCfAuthPrefix && rest.cfAuthPrefix === undefined) {
      const currentPrefix = String(this.settings.cfAuthPrefix || "").trim().toLowerCase();
      let nextPrefix = this.getDefaultCfAuthPrefix();
      for (let i = 0; i < 3 && nextPrefix === currentPrefix; i += 1) {
        nextPrefix = this.getDefaultCfAuthPrefix();
      }
      this._suggestedCfPrefix = nextPrefix;
      rest.cfAuthPrefix = nextPrefix;
    }
    if (rest.deviceName !== undefined) {
      rest.deviceName = String(rest.deviceName || "").trim();
    }
    if (rest.language !== undefined) {
      const cleanLang = String(rest.language || "auto").trim().toLowerCase();
      rest.language = ["auto", "zh", "en", "ja"].includes(cleanLang) ? cleanLang : "auto";
    }
    const languageChanged = rest.language !== undefined && rest.language !== this.settings.language;
    if (rest.cfAuthHostname !== undefined) {
      rest.cfAuthHostname = String(rest.cfAuthHostname || "")
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .toLowerCase();
    }
    if (rest.cfAuthPrefix !== undefined) {
      const rawPrefix = String(rest.cfAuthPrefix ?? "").trim();
      const cleanedPrefix = sanitizeCfAuthPrefixInput(rawPrefix, {
        maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
      });
      if (rawPrefix && !cleanedPrefix) {
        throw new Error("子域名前缀仅支持小写字母、数字和连字符（最多 32 位）");
      }
      rest.cfAuthPrefix = cleanedPrefix;
      const zone = String(rest.cfAuthZoneName ?? this.settings.cfAuthZoneName ?? "").trim();
      if (zone && rest.cfAuthHostname === undefined) {
        rest.cfAuthHostname = cleanedPrefix ? `${cleanedPrefix}.${zone}` : zone;
      }
    }

    if (rest.disabledSkills !== undefined) {
      rest.disabledSkills = Array.isArray(rest.disabledSkills)
        ? Array.from(new Set(rest.disabledSkills.map((s) => String(s || "").trim()).filter(Boolean)))
        : [];
    }

    if (rest.disabledSessionEngines !== undefined) {
      rest.disabledSessionEngines = Array.isArray(rest.disabledSessionEngines)
        ? Array.from(new Set(rest.disabledSessionEngines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)))
        : [];
    }

    this.settings = {
      ...this.settings,
      ...rest,
      persistedSecretKey: nextSecret || this.generateShortSecret(),
      permissions: nextPerms,
      allowedRoots: nextRoots,
    };
    this.writeSettingsAtomic(this.settings);

    if (
      (partial.customSecretKey !== undefined || partial.randomizeSecretKey) &&
      this.phase === "connected" &&
      this.sessionPort &&
      !this.settings.rotateKeyEachSession
    ) {
      this.sessionSecret = this.settings.persistedSecretKey;
      this.writeSessionEnvFile(this.sessionPort, this.sessionSecret);
      this.ensureBackendSse(this.sessionPort, this.sessionSecret);
    } else if (
      (partial.deviceName !== undefined || partial.language !== undefined || partial.disabledSessionEngines !== undefined) &&
      this.phase === "connected" &&
      this.sessionPort &&
      this.sessionSecret
    ) {
      this.writeSessionEnvFile(this.sessionPort, this.sessionSecret);
      void this.notifyBackendReload(this.sessionPort, this.sessionSecret);
    }

    if (languageChanged) {
      void this.discoverLocalTools({ autoSync: true }).catch(() => {});
    }

    return this.settings;
  }

  writeSettingsAtomic(data) {
    const serialized = JSON.stringify(data, null, 2);
    const tmpPath = `${this.settingsPath}.tmp`;
    const bakPath = `${this.settingsPath}.bak`;
    try {
      if (fs.existsSync(this.settingsPath)) {
        const prev = fs.readFileSync(this.settingsPath, "utf8");
        JSON.parse(prev);
        fs.writeFileSync(bakPath, prev, "utf8");
      }
    } catch {}
    fs.writeFileSync(tmpPath, serialized, "utf8");
    fs.renameSync(tmpPath, this.settingsPath);
  }

  resetSettingsToDefaults() {
    const bakPath = this.settingsBackupPath || `${this.settingsPath}.bak`;
    try {
      if (fs.existsSync(this.settingsPath)) {
        fs.copyFileSync(this.settingsPath, bakPath);
      }
    } catch {}
    try {
      fs.rmSync(this.settingsPath, { force: true });
    } catch {}
    this.settings = this.loadSettings();
    this.writeSettingsAtomic(this.settings);
    this.emitState();
    return this.getSnapshot();
  }

  _measurePathBytes(targetPath) {
    try {
      const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (!st) return 0;
      if (st.isSymbolicLink()) return 0;
      if (st.isFile()) return st.size || 0;
      if (st.isDirectory()) {
        let total = 0;
        for (const entry of fs.readdirSync(targetPath)) {
          total += this._measurePathBytes(path.join(targetPath, entry));
        }
        return total;
      }
    } catch {}
    return 0;
  }

  _cleanupRuntimeArtifacts({ preserveActiveHotDir = true } = {}) {
    let freedBytes = 0;
    const normKey = (p) => {
      const resolved = path.resolve(p);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };

    const downloadsDir = path.join(this.artifactDir, "downloads");
    if (fs.existsSync(downloadsDir)) {
      for (const entry of fs.readdirSync(downloadsDir)) {
        const full = path.join(downloadsDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          fs.rmSync(full, { recursive: true, force: true });
          freedBytes += bytes;
        } catch {}
      }
    }

    const oauthClientsPath = path.join(this.artifactDir, "oauth-clients.json");
    if (fs.existsSync(oauthClientsPath)) {
      const bytes = this._measurePathBytes(oauthClientsPath);
      try {
        fs.rmSync(oauthClientsPath, { force: true });
        freedBytes += bytes;
      } catch {}
    }

    const activeLogFiles = new Set(
      [this.mainLogPath, this.serverLogPath, this.tunnelLogPath].map((p) => normKey(p))
    );
    if (fs.existsSync(this.logDir)) {
      for (const entry of fs.readdirSync(this.logDir)) {
        const full = path.join(this.logDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          if (activeLogFiles.has(normKey(full))) {
            fs.writeFileSync(full, "", "utf8");
          } else {
            fs.rmSync(full, { recursive: true, force: true });
          }
          freedBytes += bytes;
        } catch {
          try {
            fs.writeFileSync(full, "", "utf8");
            freedBytes += bytes;
          } catch {}
        }
      }
    }

    this._cachedAuditCalls = 0;
    const auditActionsPath = path.join(this.auditDir, "actions.jsonl");
    if (fs.existsSync(this.auditDir)) {
      for (const entry of fs.readdirSync(this.auditDir)) {
        const full = path.join(this.auditDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          if (normKey(full) === normKey(auditActionsPath)) {
            fs.writeFileSync(full, "", "utf8");
          } else {
            fs.rmSync(full, { recursive: true, force: true });
          }
          freedBytes += bytes;
        } catch {
          try {
            fs.writeFileSync(full, "", "utf8");
            freedBytes += bytes;
          } catch {}
        }
      }
    }

    const hotPaths = getHotUpdatePaths(this.dataDir);
    const hotBaseDir = hotPaths.baseDir;
    if (hotBaseDir && fs.existsSync(hotBaseDir)) {
      if (!preserveActiveHotDir) {
        const bytes = this._measurePathBytes(hotBaseDir);
        try {
          fs.rmSync(hotBaseDir, { recursive: true, force: true });
          freedBytes += bytes;
        } catch {
          for (const entry of fs.readdirSync(hotBaseDir)) {
            const full = path.join(hotBaseDir, entry);
            const entryBytes = this._measurePathBytes(full);
            try {
              fs.rmSync(full, { recursive: true, force: true });
              freedBytes += entryBytes;
            } catch {}
          }
        }
      } else {
        const protectedDirs = new Set();
        const activeEnvDir = String(process.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE || "").trim();
        if (activeEnvDir) {
          protectedDirs.add(normKey(activeEnvDir));
        }
        try {
          if (fs.existsSync(hotPaths.activeFile)) {
            const activeMeta = JSON.parse(fs.readFileSync(hotPaths.activeFile, "utf8"));
            if (activeMeta?.dir) {
              protectedDirs.add(normKey(activeMeta.dir));
            }
          }
        } catch {}

        if (fs.existsSync(hotPaths.stagedFile)) {
          const bytes = this._measurePathBytes(hotPaths.stagedFile);
          try {
            fs.rmSync(hotPaths.stagedFile, { force: true });
            freedBytes += bytes;
          } catch {}
        }

        if (fs.existsSync(hotPaths.versionsDir)) {
          for (const entry of fs.readdirSync(hotPaths.versionsDir)) {
            const full = path.join(hotPaths.versionsDir, entry);
            if (protectedDirs.has(normKey(full))) continue;
            const bytes = this._measurePathBytes(full);
            try {
              fs.rmSync(full, { recursive: true, force: true });
              freedBytes += bytes;
            } catch {}
          }
        }

        for (const entry of fs.readdirSync(hotBaseDir)) {
          if (entry === "versions" || entry === "active.json") continue;
          const full = path.join(hotBaseDir, entry);
          const bytes = this._measurePathBytes(full);
          try {
            fs.rmSync(full, { recursive: true, force: true });
            freedBytes += bytes;
          } catch {}
        }
      }
    }

    return { freedBytes };
  }

  async cleanCachesAndInjections({ disableAutoInject = true, homedir = os.homedir(), preserveActiveHotDir = true } = {}) {
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const skillCleanup = cleanupAllManagedSkillsEverywhere(
      this.settings.primarySkillDir || this.settings.meshDir,
      homedir
    );
    if (disableAutoInject) {
      this.saveSettings({
        autoInjectMesh: false,
        enabledSkillPacks: [],
        meshDir: "",
      });
    }
    const { freedBytes } = this._cleanupRuntimeArtifacts({ preserveActiveHotDir });
    if (disableAutoInject) {
      await this.discoverLocalTools({ autoSync: false, homedir }).catch(() => {});
      await this.notifyActiveBackendReload().catch(() => {});
      this.emitState();
    }
    return {
      ok: true,
      removedSkills: skillCleanup.removedCount,
      removedPaths: skillCleanup.removedPaths,
      freedBytes,
    };
  }

  async factoryReset({ clearGuide = false, homedir = os.homedir() } = {}) {
    this.cancelCloudflareAuth();
    if (this.phase !== "idle" || this.backendChild || this.tunnelChild) {
      await this.stopSession();
    }
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    cleanupAllManagedSkillsEverywhere(this.settings.primarySkillDir || this.settings.meshDir, homedir);
    this._cleanupRuntimeArtifacts({ preserveActiveHotDir: true });

    for (const filePath of [
      this.sessionEnvPath,
      this.settingsPath,
      this.settingsBackupPath,
      `${this.settingsPath}.tmp`,
      this.baseEnvPath,
    ]) {
      try {
        if (filePath && fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
        }
      } catch {}
    }

    try {
      if (fs.existsSync(this.artifactDir)) {
        for (const entry of fs.readdirSync(this.artifactDir)) {
          if (entry.startsWith("desktop-settings.json.corrupt-")) {
            fs.rmSync(path.join(this.artifactDir, entry), { force: true });
          }
        }
      }
    } catch {}

    if (clearGuide) {
      try {
        if (fs.existsSync(this.guidePath)) {
          fs.rmSync(this.guidePath, { force: true });
        }
      } catch {}
    }

    this.settings = this.loadSettings();
    this.settings.persistedSecretKey = this.generateShortSecret();
    this.writeSettingsAtomic(this.settings);
    await this.notifyActiveBackendReload().catch(() => {});
    await this.discoverLocalTools({ autoSync: false, homedir }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async prepareUninstall({ purgeAllData = false, homedir = os.homedir() } = {}) {
    if (this.mode === "dev") {
      throw new Error("当前运行在源码开发目录，不支持应用内卸载，请手动清理开发目录。");
    }
    this.cancelCloudflareAuth();
    if (this.phase !== "idle" || this.backendChild || this.tunnelChild) {
      await this.stopSession();
    }
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const skillCleanup = cleanupAllManagedSkillsEverywhere(
      this.settings.primarySkillDir || this.settings.meshDir,
      homedir
    );
    try {
      if (fs.existsSync(this.sessionEnvPath)) {
        fs.rmSync(this.sessionEnvPath, { force: true });
      }
    } catch {}
    const { freedBytes } = this._cleanupRuntimeArtifacts({ preserveActiveHotDir: false });
    return {
      ok: true,
      mode: this.mode,
      dataDir: this.dataDir,
      purgeAllData: Boolean(purgeAllData),
      removedSkills: skillCleanup.removedCount,
      freedBytes,
    };
  }

  getConnectorUrl({ masked = false } = {}) {
    if (this.phase !== "connected" || !this.publicOrigin || !this.sessionSecret) {
      return "";
    }
    if (this.settings.connectionMode === "local") return this.publicOrigin + "/mcp";
    const key = masked ? "••••••••" : this.sessionSecret;
    return `${this.publicOrigin}/mcp?secret-key=${key}`;
  }

  getWebUiUrl({ masked = false } = {}) {
    if (this.phase !== "connected" || !this.publicOrigin || !this.sessionSecret) {
      return "";
    }
    if (this.settings.connectionMode === "local") return `${this.publicOrigin}/ui`;
    const key = masked ? "••••••••" : encodeURIComponent(this.sessionSecret);
    return `${this.publicOrigin}/ui#k=${key}`;
  }

  computeTrayLevel() {
    if (this.phase === "connected") return "healthy";
    if (this.phase === "connecting" || this.phase === "disconnecting") return "partial";
    if (this.phase === "error") return "error";
    return "stopped";
  }

  countAuditToolCalls() {
    if (typeof this._cachedAuditCalls === "number") {
      return this._cachedAuditCalls;
    }
    let count = 0;
    for (const name of ["actions.jsonl.1", "actions.jsonl"]) {
      const p = path.join(this.auditDir, name);
      try {
        if (!fs.existsSync(p)) continue;
        const buf = fs.readFileSync(p);
        for (let i = 0; i < buf.length; i += 1) {
          if (buf[i] === 10) count += 1;
        }
      } catch {}
    }
    this._cachedAuditCalls = count;
    return count;
  }

  getCommunityPromptState(now = Date.now()) {
    const totalToolCalls = Number(this.settings.totalToolCalls) || 0;
    const launchCount = Number(this.settings.launchCount) || 0;
    const everConnected = Boolean(this.settings.everConnected);
    const dismissed = Boolean(this.settings.communityPromptDismissed);
    const snoozeUntil = Number(this.settings.communityPromptSnoozeUntil) || 0;
    const snoozedCalls = Number(this.settings.communityPromptSnoozedCalls) || 0;

    let highestMilestone = 0;
    for (const m of COMMUNITY_PROMPT_MILESTONES) {
      if (totalToolCalls >= m) highestMilestone = m;
    }

    let shouldShow = false;
    if (!dismissed && highestMilestone > 0) {
      const crossedNewMilestone = snoozedCalls < highestMilestone;
      shouldShow = crossedNewMilestone || now >= snoozeUntil;
    }
    return {
      shouldShow,
      totalToolCalls,
      launchCount,
      everConnected,
      dismissed,
      snoozeUntil,
      milestone: highestMilestone,
      qqGroup: COMMUNITY_QQ_GROUP,
    };
  }

  respondCommunityPrompt(action, now = Date.now()) {
    if (action === "dismiss") {
      this.saveSettings({ communityPromptDismissed: true });
    } else if (action === "snooze") {
      this.saveSettings({
        communityPromptSnoozeUntil: now + COMMUNITY_PROMPT_SNOOZE_MS,
        communityPromptSnoozedLaunch: Number(this.settings.launchCount) || 0,
        communityPromptSnoozedCalls: Number(this.settings.totalToolCalls) || 0,
      });
    } else {
      throw new Error(`Unsupported community prompt action: ${action}`);
    }
    this.emitState();
    return this.getSnapshot();
  }

  getSnapshot() {
    return {
      platform: process.platform,
      mode: this.mode,
      phase: this.phase,
      phaseDetail: this.phaseDetail,
      errorMessage: this.errorMessage,
      trayLevel: this.computeTrayLevel(),
      connectedAt: this.connectedAt,
      sessionPort: this.sessionPort,
      publicOrigin: this.publicOrigin,
      activeProvider: this.activeProvider || "",
      connectorUrl: this.getConnectorUrl({ masked: false }),
      connectorUrlMasked: this.getConnectorUrl({ masked: true }),
      webUiUrl: this.getWebUiUrl({ masked: false }),
      webUiUrlMasked: this.getWebUiUrl({ masked: true }),
      hasConnectorUrl: Boolean(this.phase === "connected" && this.publicOrigin && this.sessionSecret),
      permissions: { ...this.settings.permissions },
      allowedRoots: [...this.settings.allowedRoots],
      detectedDrives: this.detectSystemDrives(),
      updateInfo: {
        ...this.updateInfo,
        baseVersion: this.readBundledBaseVersion(),
        needsFullInstaller: Boolean(
          this.isBundled &&
            this.mode !== "dev" &&
            (!this.hasBundledCuaDriver() || (this.mode === "installed" && isLegacyProgramFilesInstall()))
        ),
      },
      communityPrompt: this.getCommunityPromptState(),
      settings: {
        connectionMode: this.settings.connectionMode,
        primarySkillDir: this.settings.primarySkillDir,
        theme: this.settings.theme,
        language: this.settings.language || "auto",
        tunnelProvider: this.settings.tunnelProvider || "auto",
        deviceName: this.settings.deviceName || "",
        defaultDeviceName: this.getDefaultDeviceName(),
        cfAuthAuthorized: this.hasCloudflareCert(),
        cfAuthHostname: this.settings.cfAuthHostname || "",
        cfAuthPrefix: (() => {
          const host = String(this.settings.cfAuthHostname || "").trim().toLowerCase();
          const zone = String(this.settings.cfAuthZoneName || "").trim().toLowerCase();
          if (host && zone) {
            if (host === zone) return "";
            if (host.endsWith(`.${zone}`)) return host.slice(0, -(zone.length + 1));
          }
          if (this.settings.cfAuthPrefix !== undefined && this.settings.cfAuthPrefix !== null) {
            return String(this.settings.cfAuthPrefix);
          }
          return this._suggestedCfPrefix || this.getDefaultCfAuthPrefix();
        })(),
        defaultCfAuthPrefix: this._suggestedCfPrefix || this.getDefaultCfAuthPrefix(),
        cfAuthPrefixMaxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
        cfAuthZoneName: this.settings.cfAuthZoneName || "",
        cfAuthLoginUrl: this.cfAuthLoginUrl || "",
        frpServerAddr: this.settings.frpServerAddr || "",
        frpServerPort: Number(this.settings.frpServerPort) || 7000,
        frpAuthToken: this.settings.frpAuthToken || "",
        frpUser: this.settings.frpUser || "",
        frpProtocol: this.settings.frpProtocol || "tcp",
        frpTlsEnable: Boolean(this.settings.frpTlsEnable),
        frpProxyType: this.settings.frpProxyType || "http",
        frpRemotePort: this.settings.frpRemotePort ? String(this.settings.frpRemotePort) : "",
        frpCustomDomain: this.settings.frpCustomDomain || "",
        frpSubdomain: this.settings.frpSubdomain || "",
        frpPublicUrl: this.settings.frpPublicUrl || "",
        frpConfigured: isFrpConfigReady(this.settings),
        frpBinaryReady: Boolean(resolveFrpcBinary({ binDir: this.binDir, dataDir: this.dataDir })),
        autoConnect: Boolean(this.settings.autoConnect),
        autoUpdate: this.settings.autoUpdate !== false,
        autoScanDrives: Boolean(this.settings.autoScanDrives),
        autoInjectMesh: this.settings.autoInjectMesh !== false,
        disabledSkills: Array.isArray(this.settings.disabledSkills) ? [...this.settings.disabledSkills] : [],
        launchAtStartup: Boolean(this.settings.launchAtStartup),
        silentStartup: Boolean(this.settings.silentStartup),
        lightweightModeOnClose: this.settings.lightweightModeOnClose !== false,
        rotateKeyEachSession: Boolean(this.settings.rotateKeyEachSession),
        customSecretKey: this.settings.persistedSecretKey || "",
      },
    };
  }

  emitState() {
    if (!this.disposed) {
      this.emit("state", this.getSnapshot());
    }
  }

  async initialize() {
    const nextLaunchCount = (Number(this.settings.launchCount) || 0) + 1;
    this.saveSettings({
      launchCount: nextLaunchCount,
      totalToolCalls: Math.max(Number(this.settings.totalToolCalls) || 0, this.countAuditToolCalls()),
    });
    this.emitState();
    if (this.hasCloudflareCert() && !this.settings.cfAuthZoneName) {
      void this.resolveCloudflareZoneInfo().catch(() => {});
    }
    void this.discoverLocalTools({ autoSync: true }).catch(() => {});
    if (this.agentDiscoveryTimer) {
      clearInterval(this.agentDiscoveryTimer);
    }
    this.agentDiscoveryTimer = setInterval(() => {
      if (!this.disposed) {
        void this.discoverLocalTools({ autoSync: true }).catch(() => {});
      }
    }, 15 * 60 * 1000);
    this.agentDiscoveryTimer.unref?.();
  }

  async pickFreePort() {
    return await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 18795;
        srv.close(() => resolve(port));
      });
    });
  }

  writeSessionEnvFile(port, secret, options = {}) {
    const p = this.settings.permissions;
    const tunnelMode = String(
      options.tunnelMode ||
        (this.settings.connectionMode === "local"
          ? "local"
          : this.publicOrigin && this.activeProvider
          ? this.activeProvider
          : "cloudflare_quick")
    ).trim();
    const publicMcpUrl = String(
      options.publicMcpUrl ??
        (this.settings.connectionMode !== "local" && this.publicOrigin ? `${this.publicOrigin}/mcp` : "")
    ).trim();
    const lines = [
      `PORT=${port}`,
      "HOST=127.0.0.1",
      "MCP_PATH=/mcp",
      "CONNECTION_MODE=" + this.settings.connectionMode,
      `PRIMARY_SKILL_DIR=${JSON.stringify(this.settings.primarySkillDir || "")}`,
      `DISABLED_SKILLS=${JSON.stringify((this.settings.disabledSkills || []).join(","))}`,
      `DISABLED_SESSION_ENGINES=${JSON.stringify((this.settings.disabledSessionEngines || []).join(","))}`,
      `TUNNEL_MODE=${tunnelMode}`,
      `PUBLIC_MCP_URL=${publicMcpUrl}`,
      `SECRET_KEY=${secret}`,
      `MCP_SERVER_NAME=${String(this.settings.deviceName || "").trim()}`,
      `UI_LANGUAGE=${String(this.settings.language || "auto").trim()}`,
      `LOCAL_CONTROL_ROOTS=${this.settings.allowedRoots.join(path.delimiter)}`,
      `ALLOW_WRITES=${p.ALLOW_WRITES ? "1" : "0"}`,
      `ALLOW_SHELL=${p.ALLOW_SHELL ? "1" : "0"}`,
      `ALLOW_UNSAFE_SHELL=${p.ALLOW_SHELL ? "1" : "0"}`,
      `ALLOW_SCREENSHOT=${p.ALLOW_SCREENSHOT ? "1" : "0"}`,
      `ALLOW_OPEN=${p.ALLOW_OPEN ? "1" : "0"}`,
      `ALLOW_GUI=${p.ALLOW_GUI ? "1" : "0"}`,
      `ALLOW_APPLESCRIPT=${p.ALLOW_APPLESCRIPT ? "1" : "0"}`,
      `ALLOW_AGENTS=${p.ALLOW_AGENTS !== false ? "1" : "0"}`,
      ...(this.binDir ? [`LOCAL_MCP_BIN_DIR=${this.binDir}`] : []),
      "",
    ];
    fs.writeFileSync(this.sessionEnvPath, lines.join(os.EOL), "utf8");
  }

  async startSession(options = {}) {
    if (this.phase === "connecting" || this.phase === "connected") {
      return this.getSnapshot();
    }

    if (options.permissions || options.allowedRoots) {
      this.saveSettings({
        permissions: options.permissions,
        allowedRoots: options.allowedRoots,
      });
    } else if (this.settings.autoScanDrives) {
      const drives = this.detectSystemDrives();
      const merged = Array.from(new Set([...drives, ...this.settings.allowedRoots]));
      if (merged.length !== this.settings.allowedRoots.length) {
        this.saveSettings({ allowedRoots: merged });
      }
    }

    this.generation += 1;
    const gen = this.generation;
    this.phase = "connecting";
    this.phaseDetail = "正在启动本地 MCP 服务";
    this.errorMessage = "";
    this.publicOrigin = "";
    this.connectedAt = null;
    this.emitState();

    try {
      const port = await this.pickFreePort();
      const secret = this.settings.rotateKeyEachSession
        ? this.generateShortSecret()
        : this.settings.persistedSecretKey && this.settings.persistedSecretKey.length >= 8
        ? this.settings.persistedSecretKey
        : this.generateShortSecret();

      this.sessionPort = port;
      this.sessionSecret = secret;
      this.writeSessionEnvFile(port, secret);

      await fsp.writeFile(this.serverLogPath, "", "utf8").catch(() => {});
      await fsp.writeFile(this.tunnelLogPath, "", "utf8").catch(() => {});

      await this.spawnBackend(gen, port);
      if (this.generation !== gen) return this.getSnapshot();
      this.ensureBackendSse(port, secret);

      const provider = this.settings.tunnelProvider || "auto";
      this.activeProvider = "";
      this.phaseDetail = provider === "auto" ? "智能路由 · 正在探测最优通道" : "正在建立临时隧道";
      this.emitState();

      const origin = this.settings.connectionMode === "local"
        ? "http://127.0.0.1:" + port
        : await this.connectAndVerifyTunnel(provider, gen, port, secret);
      if (this.generation !== gen) return this.getSnapshot();

      this.publicOrigin = origin;
      this.writeSessionEnvFile(port, secret, {
        tunnelMode: this.settings.connectionMode === "local" ? "local" : this.activeProvider || "cloudflare_quick",
        publicMcpUrl: this.settings.connectionMode === "local" || !origin ? "" : `${origin}/mcp`,
      });
      await this.notifyBackendReload(port, secret);
      this.phase = "connected";
      this.phaseDetail = "";
      this.connectedAt = new Date().toISOString();
      if (!this.settings.everConnected) {
        this.saveSettings({ everConnected: true });
      }
      this.ensureBackendSse(port, secret);
      this.writeAppLog("info", `Session ready on ${origin} (${this.activeProvider})`);
      this.emitState();
      return this.getSnapshot();
    } catch (err) {
      if (this.generation === gen) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.cleanupChildrenOnly();
        this.phase = "error";
        this.phaseDetail = "";
        this.errorMessage = msg;
        this.writeAppLog("error", `Session start failed: ${msg}`);
        this.emitState();
      }
      return this.getSnapshot();
    }
  }

  async stopSession() {
    if (this.phase === "idle" && !this.backendChild && !this.tunnelChild) {
      return this.getSnapshot();
    }
    this.generation += 1;
    this.phase = "disconnecting";
    this.phaseDetail = "正在关闭隧道与本地服务";
    this.emitState();

    await this.cleanupChildrenOnly();

    this.phase = "idle";
    this.phaseDetail = "";
    this.errorMessage = "";
    this.connectedAt = null;
    this.publicOrigin = "";
    this.activeProvider = "";
    this.sessionPort = null;
    this.sessionSecret = "";
    this.writeAppLog("info", "Quick tunnel session stopped");
    this.emitState();
    return this.getSnapshot();
  }

  async cleanupChildrenOnly() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.stopBackendSse();
    const children = [this.tunnelChild, this.backendChild].filter(child =>
      child?.pid && child.exitCode == null && child.signalCode == null);
    const stop = async child => {
      const exited = new Promise(resolve => child.once("exit", resolve));
      await this.killProcessTree(child.pid);
      if (child.exitCode == null && child.signalCode == null) child.kill();
      await exited;
    };
    this.tunnelChild = null;
    this.backendChild = null;
    await Promise.all(children.map(stop));
  }

  async notifyBackendReload(port, secret) {
    if (!port || !secret) return;
    try {
      await fetch(`http://127.0.0.1:${port}/__local_admin/reload`, {
        method: "POST",
        headers: { "x-secret-key": secret },
        signal: AbortSignal.timeout(2000),
      });
    } catch {}
  }

  async spawnBackend(gen, port) {
    if (this.disposed || this.generation !== gen) {
      throw new Error("本地 MCP 服务启动已取消");
    }
    if (this.publicOrigin && this.sessionSecret) {
      this.writeSessionEnvFile(port, this.sessionSecret, {
        tunnelMode: this.settings.connectionMode === "local" ? "local" : this.activeProvider || "cloudflare_quick",
        publicMcpUrl: this.settings.connectionMode === "local" ? "" : `${this.publicOrigin}/mcp`,
      });
    }
    const useElectronAsNode =
      Boolean(process.versions.electron) && (this.isBundled || !fs.existsSync(this.nodeBinary));
    const bin = useElectronAsNode ? process.execPath : this.nodeBinary;
    const env = {
      ...process.env,
      DOTENV_CONFIG_PATH: this.sessionEnvPath,
      MCP_GUIDE_FILE: this.guidePath,
      PORT: String(port),
      HOST: "127.0.0.1",
      MCP_PATH: "/mcp",
      CONNECTION_MODE: this.settings.connectionMode,
      PRIMARY_SKILL_DIR: this.settings.primarySkillDir || "",
      DISABLED_SKILLS: (this.settings.disabledSkills || []).join(","),
      DISABLED_SESSION_ENGINES: (this.settings.disabledSessionEngines || []).join(","),
      SECRET_KEY: this.sessionSecret,
      MCP_SERVER_NAME: String(this.settings.deviceName || "").trim(),
      UI_LANGUAGE: String(this.settings.language || "auto").trim(),
      LOCAL_CONTROL_ROOTS: this.settings.allowedRoots.join(path.delimiter),
      ALLOW_WRITES: this.settings.permissions.ALLOW_WRITES ? "1" : "0",
      ALLOW_SHELL: this.settings.permissions.ALLOW_SHELL ? "1" : "0",
      ALLOW_UNSAFE_SHELL: this.settings.permissions.ALLOW_SHELL ? "1" : "0",
      ALLOW_SCREENSHOT: this.settings.permissions.ALLOW_SCREENSHOT ? "1" : "0",
      ALLOW_OPEN: this.settings.permissions.ALLOW_OPEN ? "1" : "0",
      ALLOW_GUI: this.settings.permissions.ALLOW_GUI ? "1" : "0",
      ALLOW_APPLESCRIPT: this.settings.permissions.ALLOW_APPLESCRIPT ? "1" : "0",
      ALLOW_AGENTS: this.settings.permissions.ALLOW_AGENTS !== false ? "1" : "0",
      FORCE_COLOR: "0",
    };
    if (useElectronAsNode) {
      env.ELECTRON_RUN_AS_NODE = "1";
    }

    const child = spawn(bin, [path.join(this.rootDir, "src", "server.js")], {
      cwd: this.dataDir,
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.backendChild = child;
    this.pipeChildLogs("backend", gen, child, this.serverLogPath);
    child.on("message", (msg) => {
      void this.handleBackendIpcMessage(child, msg);
    });

    child.once("exit", (code) => {
      if (this.generation !== gen || this.backendHotSwapping) return;
      if (this.backendChild === child) {
        this.backendChild = null;
      }
      if (this.phase === "connected") {
        this.phase = "error";
        this.errorMessage = `本地 MCP 服务意外退出 (code=${code ?? 0})`;
        void this.cleanupChildrenOnly();
        this.emitState();
      }
    });

    const ready = await this.waitForHttpReady(`http://127.0.0.1:${port}/health`, 8000, gen);
    if (!ready || this.disposed || this.generation !== gen) {
      if (this.backendChild === child) {
        this.backendChild = null;
      }
      if (child.pid && child.exitCode == null && child.signalCode == null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        await this.killProcessTree(child.pid).catch(() => {});
        if (child.exitCode == null && child.signalCode == null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
      }
      throw new Error(this.disposed || this.generation !== gen ? "本地 MCP 服务启动已取消" : "本地 MCP 服务启动超时");
    }
  }

  async handleBackendIpcMessage(child, msg) {
    if (!msg || msg.type !== "mcp-supervisor-req" || !msg.requestId) return;
    const reply = (ok, payload) => {
      try {
        if (child.connected) {
          child.send({
            type: "mcp-supervisor-res",
            requestId: msg.requestId,
            ok,
            ...(ok ? { result: payload } : { error: payload }),
          });
        }
      } catch {}
    };

    try {
      const action = msg.action === "apply" ? "apply" : "check";
      const info = await this.checkForUpdates({ silent: false });
      if (action === "check") {
        reply(true, {
          ok: !info.error,
          mode: "desktop-ipc",
          liveHotSwapSupported: Boolean(this.isBundled && this.mode !== "dev"),
          currentVersion: this.appVersion,
          latestVersion: info.latestVersion || this.appVersion,
          hasUpdate: Boolean(info.hasUpdate),
          readyToApply: Boolean(info.readyToApply),
          notes: info.notes || [],
          notesI18n: info.notesI18n || {},
          releasePage: info.releasePage,
          checkedAt: info.checkedAt,
          ...(info.error ? { error: info.error } : {}),
        });
        return;
      }

      if (!info.hasUpdate && !msg.force) {
        reply(true, {
          ok: true,
          updated: false,
          alreadyLatest: true,
          mode: "desktop-ipc",
          currentVersion: this.appVersion,
          latestVersion: info.latestVersion || this.appVersion,
        });
        return;
      }

      const stageRes = await this.stageHotUpdateIfCompatible({ silent: false });
      if (stageRes?.mode === "error") {
        reply(true, {
          ok: false,
          updated: false,
          retryable: true,
          reason: stageRes?.reason || "hot_patch_download_failed",
          currentVersion: this.appVersion,
          latestVersion: info.latestVersion,
          releasePage: info.releasePage,
          message: `增量更新包下载或校验未成功 (${stageRes?.reason || "network_error"})，请稍后重试。`,
        });
        return;
      }
      if (stageRes?.mode !== "hot") {
        reply(true, {
          ok: false,
          updated: false,
          requiresFullInstaller: true,
          reason: stageRes?.reason || "full_installer_required",
          currentVersion: this.appVersion,
          latestVersion: info.latestVersion,
          downloadUrl: info.downloadUrl,
          releasePage: info.releasePage,
          message: "该版本涉及底层运行时变更，无法增量热替换，请在桌面端或发布页下载完整安装包更新。",
        });
        return;
      }

      const previousVersion = this.appVersion;
      const targetVersion = info.latestVersion;
      const tunnelPreserved = this.phase === "connected";

      // Reply 200 OK to MCP client FIRST, then hot-swap backend 300ms later so HTTP response flushes cleanly!
      reply(true, {
        ok: true,
        updated: true,
        mode: "live-hot-swap",
        previousVersion,
        targetVersion,
        swapDelayMs: 300,
        tunnelPreserved,
        connectorUrlUnchanged: true,
        notes: info.notes || [],
        message: `已校验 v${targetVersion} 增量包，将在 300ms 后无损热切换后端（隧道域名与连接密钥保持不变）。`,
      });

      clearTimeout(this.hotSwapTimer);
      this.hotSwapTimer = setTimeout(() => {
        this.hotSwapTimer = null;
        if (this.disposed) return;
        if (this.listenerCount("request-hot-apply") > 0) {
          this.emit("request-hot-apply");
          return;
        }
        const activated = activateStagedHotPatch({
          dataDir: this.dataDir,
          currentVersion: this.appVersion,
          bundledAppDir: this.getBundledAppDir(),
        });
        if (activated) {
          const swapPromise = this.hotSwapBackendAndVersion(activated).catch((err) => {
            this.writeAppLog("error", `Fallback hotSwapBackendAndVersion failed: ${err?.message || err}`);
          });
          this.activeHotSwapPromise = swapPromise;
          swapPromise.finally(() => {
            if (this.activeHotSwapPromise === swapPromise) {
              this.activeHotSwapPromise = null;
            }
          });
        }
      }, 300);
      this.hotSwapTimer.unref?.();
    } catch (err) {
      reply(false, err instanceof Error ? err.message : String(err));
    }
  }

  async hotSwapBackendAndVersion(activated) {
    if (this.disposed) return this.getSnapshot();
    const prevRootDir = this.rootDir;
    const prevVersion = this.appVersion;
    const prevUpdateInfo = this.updateInfo;

    ensureNodeModulesLink(activated.appDir, this.getBundledAppDir());

    this.rootDir = activated.appDir;
    this.appVersion = activated.version;
    this.updateInfo = {
      ...this.updateInfo,
      currentVersion: activated.version,
      latestVersion: activated.version,
      hasUpdate: false,
      readyToApply: false,
      downloading: false,
      error: "",
    };

    try {
      const nextModulePath = path.join(activated.appDir, "desktop", "runtime-manager.cjs");
      if (fs.existsSync(nextModulePath)) {
        delete require.cache[require.resolve(nextModulePath)];
        const NextRuntimeManager = require(nextModulePath)?.RuntimeManager;
        if (NextRuntimeManager?.prototype) {
          for (const methodName of Object.getOwnPropertyNames(NextRuntimeManager.prototype)) {
            if (methodName === "constructor") continue;
            const desc = Object.getOwnPropertyDescriptor(NextRuntimeManager.prototype, methodName);
            if (desc && typeof desc.value === "function") {
              this[methodName] = desc.value.bind(this);
            }
          }
        }
      }
    } catch {}

    if (this.phase === "connected" && this.sessionPort && this.sessionSecret && !this.disposed) {
      const swapGen = this.generation;
      this.backendHotSwapping = true;
      try {
        this.stopBackendSse();
        const oldChild = this.backendChild;
        const oldPid = oldChild?.pid;
        this.backendChild = null;
        try {
          if (oldChild?.connected) oldChild.disconnect();
        } catch {}
        if (oldPid) {
          await this.killProcessTree(oldPid);
          if (this.disposed || this.generation !== swapGen) return this.getSnapshot();
          await new Promise((r) => setTimeout(r, 150));
        }
        if (this.disposed || this.generation !== swapGen) return this.getSnapshot();
        try {
          await this.spawnBackend(swapGen, this.sessionPort);
        } catch (spawnErr) {
          if (this.disposed || this.generation !== swapGen) {
            return this.getSnapshot();
          }
          this.writeAppLog(
            "warn",
            `Hot-swap backend v${activated.version} failed (${spawnErr?.message || spawnErr}), rolling back to v${prevVersion}`
          );
          this.rootDir = prevRootDir;
          this.appVersion = prevVersion;
          this.updateInfo = prevUpdateInfo;
          try {
            const { activeFile } = getHotUpdatePaths(this.dataDir);
            fs.rmSync(activeFile, { force: true });
          } catch {}
          if (!this.disposed && this.generation === swapGen) {
            await this.spawnBackend(swapGen, this.sessionPort).catch(() => {});
          }
          if (!this.disposed && this.generation === swapGen) {
            this.ensureBackendSse(this.sessionPort, this.sessionSecret);
            this.emitState();
          }
          throw spawnErr;
        }
        if (this.disposed || this.generation !== swapGen) {
          await this.cleanupChildrenOnly();
          return this.getSnapshot();
        }
        this.ensureBackendSse(this.sessionPort, this.sessionSecret);
        this.writeAppLog(
          "info",
          `Live hot-swapped MCP backend to v${activated.version} on port ${this.sessionPort} preserving tunnel ${this.publicOrigin}`
        );
      } finally {
        this.backendHotSwapping = false;
      }
    }
    if (!this.disposed) {
      this.emitState();
    }
    return this.getSnapshot();
  }

  hasCloudflareCert() {
    return fs.existsSync(path.join(os.homedir(), ".cloudflared", "cert.pem"));
  }

  tryAdoptDownloadedCloudflareCert(opts = {}) {
    const res = adoptDownloadedCloudflareCert(opts);
    if (res.adopted) {
      this.writeAppLog("info", `Adopted browser-downloaded Cloudflare cert into ${res.certPath}`);
    }
    return res;
  }

  readCloudflareCertMeta() {
    const certPath = path.join(os.homedir(), ".cloudflared", "cert.pem");
    if (!fs.existsSync(certPath)) return null;
    try {
      const raw = fs.readFileSync(certPath, "utf8");
      const m = raw.match(/-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]+?)-----END ARGO TUNNEL TOKEN-----/);
      if (!m) return null;
      const decoded = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ""), "base64").toString("utf8"));
      return {
        zoneID: String(decoded?.zoneID || "").trim(),
        accountID: String(decoded?.accountID || "").trim(),
        apiToken: String(decoded?.apiToken || "").trim(),
      };
    } catch {
      return null;
    }
  }

  async resolveCloudflareZoneInfo({ force = false } = {}) {
    const meta = this.readCloudflareCertMeta();
    if (!meta?.zoneID || !meta?.apiToken) {
      return { zoneName: this.settings.cfAuthZoneName || "", zoneID: "" };
    }
    if (!force && this.settings.cfAuthZoneId === meta.zoneID && this.settings.cfAuthZoneName) {
      return { zoneName: this.settings.cfAuthZoneName, zoneID: meta.zoneID };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${meta.zoneID}`, {
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${meta.apiToken}`,
          Accept: "application/json",
        },
      });
      if (!res.ok) return { zoneName: this.settings.cfAuthZoneName || "", zoneID: meta.zoneID };
      const data = await res.json();
      const zoneName = String(data?.result?.name || "").trim().toLowerCase();
      if (!zoneName) return { zoneName: this.settings.cfAuthZoneName || "", zoneID: meta.zoneID };

      const hasSavedPrefix =
        this.settings.cfAuthPrefix !== undefined && this.settings.cfAuthPrefix !== null;
      const prefix = hasSavedPrefix
        ? sanitizeCfAuthPrefixInput(this.settings.cfAuthPrefix, {
            maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
          })
        : (this._suggestedCfPrefix || this.getDefaultCfAuthPrefix());
      const currentHost = String(this.settings.cfAuthHostname || "").trim().toLowerCase();
      const hostMatchesZone =
        Boolean(currentHost) && (currentHost === zoneName || currentHost.endsWith(`.${zoneName}`));
      const nextHost = hostMatchesZone
        ? currentHost
        : (prefix ? `${prefix}.${zoneName}` : zoneName);
      const nextPatch = {
        cfAuthZoneId: meta.zoneID,
        cfAuthZoneName: zoneName,
        cfAuthHostname: nextHost,
      };
      if (!hostMatchesZone && !hasSavedPrefix) {
        nextPatch.cfAuthPrefix = prefix;
      }
      this.saveSettings(nextPatch);
      this.emitState();
      return { zoneName, zoneID: meta.zoneID, hostname: nextHost };
    } finally {
      clearTimeout(timer);
    }
  }

  cancelCloudflareAuth() {
    if (this.cfAuthChild) {
      try {
        this.cfAuthChild.kill();
      } catch {}
      this.cfAuthChild = null;
    }
    this.cfAuthLoginUrl = "";
    this.emitState();
    return { ok: true };
  }

  async authorizeCloudflareLogin({ reset = false } = {}) {
    const cfBin = this.resolveCloudflaredBinary();
    const certPath = path.join(os.homedir(), ".cloudflared", "cert.pem");
    if (reset && fs.existsSync(certPath)) {
      try {
        fs.unlinkSync(certPath);
      } catch {}
    }
    this.cancelCloudflareAuth();
    const startedAt = Date.now();
    return await new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn(cfBin, ["tunnel", "login"], {
        cwd: this.dataDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.cfAuthChild = child;
      let errText = "";
      const inspectChunk = (chunk) => {
        const text = chunk.toString();
        errText += text;
        const urlMatch = text.match(/https:\/\/dash\.cloudflare\.com\/[^\s"'<>]+/i);
        if (urlMatch && urlMatch[0] !== this.cfAuthLoginUrl) {
          this.cfAuthLoginUrl = urlMatch[0];
          this.emitState();
        }
      };
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        stream.on("data", inspectChunk);
      }
      const finishSuccess = async () => {
        this.cfAuthChild = null;
        this.cfAuthLoginUrl = "";
        let zoneInfo = { zoneName: "", hostname: this.settings.cfAuthHostname || "" };
        try {
          zoneInfo = await this.resolveCloudflareZoneInfo({ force: true });
        } catch {}
        this.emitState();
        this.emit("cf-auth-succeeded", zoneInfo);
        resolve({ ok: true, ...zoneInfo });
      };
      const poll = setInterval(() => {
        if (settled) return;
        if (!this.hasCloudflareCert()) {
          this.tryAdoptDownloadedCloudflareCert({ startedAt });
        }
        if (this.hasCloudflareCert()) {
          settled = true;
          clearInterval(poll);
          setTimeout(() => {
            try {
              child.kill();
            } catch {}
          }, 800);
          void finishSuccess();
        }
      }, 500);
      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearInterval(poll);
          this.cfAuthChild = null;
          this.cfAuthLoginUrl = "";
          this.emitState();
          reject(err);
        }
      });
      child.once("exit", (code) => {
        clearInterval(poll);
        if (settled) return;
        settled = true;
        this.cfAuthChild = null;
        this.cfAuthLoginUrl = "";
        const adoptRes = this.hasCloudflareCert()
          ? { adopted: false }
          : this.tryAdoptDownloadedCloudflareCert({ startedAt });
        if (this.hasCloudflareCert() && (code === 0 || adoptRes.adopted)) {
          void finishSuccess();
        } else {
          this.emitState();
          reject(new Error(errText.trim().slice(-140) || "Cloudflare 浏览器授权未完成"));
        }
      });
    });
  }

  async testFrpConnection({ serverAddr, serverPort } = {}) {
    const host = String(serverAddr ?? this.settings.frpServerAddr ?? "").trim();
    const port = Number(serverPort ?? this.settings.frpServerPort) || 7000;
    if (!host) {
      throw new Error("请先填写 FRP 服务器地址");
    }
    const start = Date.now();
    return await new Promise((resolve) => {
      const sock = net.createConnection({ host, port });
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch {}
        resolve(result);
      };
      sock.setTimeout(5000);
      sock.once("connect", () => finish({ ok: true, latencyMs: Date.now() - start, host, port }));
      sock.once("timeout", () => finish({ ok: false, error: `连接超时 (${host}:${port})` }));
      sock.once("error", (err) => finish({ ok: false, error: err?.message || `无法连接到 ${host}:${port}` }));
    });
  }

  importFrpConfigFromFile(filePath) {
    const content = fs.readFileSync(filePath, "utf8");
    const parsed = parseSimpleFrpToml(content);
    if (!parsed.serverAddr) {
      return { found: false, error: "文件中未识别到 serverAddr / server_addr" };
    }
    return { found: true, ...parsed, sourceName: path.basename(filePath) };
  }

  async killTunnelOnly() {
    const tunnelPid = this.tunnelChild?.pid;
    this.tunnelChild = null;
    if (tunnelPid) {
      await this.killProcessTree(tunnelPid);
    }
  }

  getAutoProviderOrder() {
    const order = [];
    if (this.hasCloudflareCert() && String(this.settings.cfAuthHostname || "").trim()) {
      order.push("cloudflare_auth");
    }
    if (isFrpConfigReady(this.settings)) {
      order.push("frp_custom");
    }
    order.push("tunnl_gg", "localhost_run", "cloudflare_quick");
    return order;
  }

  getProviderLabel(id) {
    const map = {
      auto: "智能路由",
      tunnl_gg: "Tunnl.gg",
      localhost_run: "localhost.run",
      cloudflare_quick: "CF 临时隧道",
      cloudflare_auth: "CF 账号授权",
      frp_custom: "自定义 FRP",
    };
    return map[id] || id;
  }

  async connectAndVerifyTunnel(provider, gen, port, secret) {
    if (provider !== "auto") {
      this.activeProvider = provider;
      const origin = await this.spawnTunnelByProvider(provider, gen, port);
      if (this.generation !== gen) return "";
      this.publicOrigin = origin;
      this.phaseDetail = "正在验证公网端到端握手";
      this.emitState();
      await this.verifyPublicEndpoint(gen, `${origin}/mcp`, secret);
      return origin;
    }

    const candidates = this.getAutoProviderOrder();
    let lastError = "";
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      if (this.generation !== gen) return "";
      const label = this.getProviderLabel(candidate);
      this.phaseDetail = `智能路由 · 尝试 ${label} (${idx + 1}/${candidates.length})`;
      this.emitState();
      try {
        const origin = await this.spawnTunnelByProvider(candidate, gen, port);
        if (this.generation !== gen) return "";
        this.publicOrigin = origin;
        this.phaseDetail = `智能路由 · 验证 ${label}`;
        this.emitState();
        await this.verifyPublicEndpoint(gen, `${origin}/mcp`, secret);
        if (this.generation !== gen) return "";
        this.activeProvider = candidate;
        this.writeAppLog("info", `Smart route selected ${candidate} -> ${origin}`);
        return origin;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        this.writeAppLog("warn", `Smart route candidate ${candidate} failed: ${lastError}`);
        await this.killTunnelOnly();
      }
    }
    throw new Error(`智能路由全部通道不可用: ${lastError || "请检查网络"}`);
  }

  async spawnTunnelByProvider(provider, gen, port) {
    if (provider === "tunnl_gg") {
      return await this.spawnTunnlGgTunnel(gen, port);
    }
    if (provider === "cloudflare_auth") {
      return await this.spawnCloudflareAuthTunnel(gen, port);
    }
    if (provider === "frp_custom") {
      return await this.spawnFrpCustomTunnel(gen, port);
    }
    if (provider === "localhost_run") {
      return await this.spawnLocalhostRunTunnel(gen, port);
    }
    if (provider === "cloudflare" || provider === "cloudflare_quick") {
      return await this.spawnQuickTunnelAndWaitOrigin(gen, port);
    }
    throw new Error(`暂未启用隧道提供方: ${provider}`);
  }

  async spawnFrpCustomTunnel(gen, port) {
    const publicOrigin = normalizePublicOrigin(this.settings.frpPublicUrl);
    if (!publicOrigin) {
      throw new Error("请在系统设置中填写 FRP 对应的公网 HTTPS 地址");
    }

    const proxyName = `mcp-local-control-${crypto.randomBytes(2).toString("hex")}`;
    const toml = buildFrpcToml(this.settings, port, proxyName);

    const frpcBin = await ensureFrpcBinary({
      binDir: this.binDir,
      dataDir: this.dataDir,
      onProgress: (msg) => {
        if (this.generation !== gen) return;
        this.phaseDetail = msg;
        this.emitState();
      },
    });
    if (this.generation !== gen) return "";

    this.phaseDetail = "正在启动自定义 FRP 隧道";
    this.emitState();

    const cfgPath = path.join(this.artifactDir, "frpc-session.toml");
    fs.writeFileSync(cfgPath, toml, "utf8");

    return await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("自定义 FRP 隧道连接超时，请检查服务器地址、端口与 Token"));
        }
      }, 25000);

      const child = spawn(frpcBin, ["-c", cfgPath], {
        cwd: this.dataDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.tunnelChild = child;

      let lastErrLine = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        if (/error|failed|doesn't match|already used|refused|timeout/i.test(line)) {
          lastErrLine = line.trim();
        }
        if (/start proxy success/i.test(line) && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(publicOrigin);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 frpc 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        if (this.generation !== gen) return;
        this.tunnelChild = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          let reason = `FRP 隧道退出 (code=${code ?? 1})`;
          if (/token.*doesn't match|authorization failed/i.test(lastErrLine)) {
            reason = "FRP Token 校验失败，请检查鉴权密钥";
          } else if (/already used/i.test(lastErrLine)) {
            reason = "FRP 远端端口或域名已被占用，请更换后重试";
          } else if (/login to server failed/i.test(lastErrLine)) {
            reason = "无法连接 FRP 服务端，请检查地址与端口";
          } else if (lastErrLine) {
            reason = `FRP 连接失败: ${lastErrLine.slice(0, 80)}`;
          }
          reject(new Error(reason));
        } else if (this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "frp_custom", "自定义 FRP 隧道已断开");
        }
      });
    });
  }

  scheduleTunnelReconnect(gen, provider, reason) {
    if (this.generation !== gen) return;
    const targetMode = this.settings.tunnelProvider === "auto" ? "auto" : provider;
    const delays = [3000, 6000, 12000, 20000, 30000];
    const attempt = (this.reconnectAttempt || 0) + 1;
    if (attempt > delays.length) {
      this.reconnectAttempt = 0;
      this.phase = "error";
      this.phaseDetail = "";
      this.errorMessage = `${reason}（自动重连失败）`;
      void this.cleanupChildrenOnly();
      this.emitState();
      return;
    }
    this.reconnectAttempt = attempt;
    const waitMs = delays[attempt - 1];
    this.phase = "connecting";
    this.phaseDetail = `通道断开，${Math.round(waitMs / 1000)}秒后自动重连 (${attempt}/${delays.length})`;
    this.emitState();

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.generation !== gen || !this.sessionPort) return;
      try {
        const origin = await this.connectAndVerifyTunnel(targetMode, gen, this.sessionPort, this.sessionSecret);
        if (this.generation !== gen) return;
        this.reconnectAttempt = 0;
        this.publicOrigin = origin;
        this.writeSessionEnvFile(this.sessionPort, this.sessionSecret, {
          tunnelMode: this.activeProvider || "cloudflare_quick",
          publicMcpUrl: origin ? `${origin}/mcp` : "",
        });
        await this.notifyBackendReload(this.sessionPort, this.sessionSecret);
        this.phase = "connected";
        this.phaseDetail = "";
        this.errorMessage = "";
        this.writeAppLog("info", `Tunnel auto-reconnected on ${origin} (${this.activeProvider})`);
        this.emitState();
      } catch (err) {
        if (this.generation !== gen) return;
        this.scheduleTunnelReconnect(gen, targetMode, err.message || reason);
      }
    }, waitMs);
  }

  async spawnTunnlGgTunnel(gen, port) {
    const sshBin = this.resolveSshBinary();
    return await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Tunnl.gg 隧道建立超时，请检查网络"));
        }
      }, 30000);

      const child = spawn(
        sshBin,
        [
          "-n",
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          process.platform === "win32" ? "UserKnownHostsFile=NUL" : "UserKnownHostsFile=/dev/null",
          "-o",
          "ServerAliveInterval=30",
          "-o",
          "ServerAliveCountMax=3",
          "-o",
          "ExitOnForwardFailure=yes",
          "-R",
          `80:127.0.0.1:${port}`,
          "proxy.tunnl.gg",
        ],
        {
          cwd: this.dataDir,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );
      this.tunnelChild = child;

      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const match = line.match(/https:\/\/[a-zA-Z0-9.-]+\.tunnl\.gg\b/);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 ssh 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        if (this.generation !== gen) return;
        this.tunnelChild = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Tunnl.gg 通道退出 (code=${code ?? 1})`));
        } else if (this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "tunnl_gg", "Tunnl.gg 通道已断开");
        }
      });
    });
  }

  async spawnCloudflareAuthTunnel(gen, port) {
    if (!this.hasCloudflareCert()) {
      this.phaseDetail = "请在浏览器中点击授权 (仅此一次)";
      this.emitState();
      await this.authorizeCloudflareLogin();
      if (this.generation !== gen) return "";
    }
    const hostname = String(this.settings.cfAuthHostname || "").trim();
    if (!hostname) {
      throw new Error("请在设置中填写一次绑定域名");
    }

    const cfBin = this.resolveCloudflaredBinary();
    const cfDir = path.join(os.homedir(), ".cloudflared");
    const isActiveTunnel = (t) => Boolean(t?.id) && (!t.deleted_at || String(t.deleted_at).startsWith("0001-01-01"));
    const hasLocalCred = (id) => Boolean(id) && fs.existsSync(path.join(cfDir, `${id}.json`));
    let tunnelName = String(this.settings.cfAuthTunnelName || "mcp-local-control").trim() || "mcp-local-control";

    this.phaseDetail = "正在准备 Cloudflare 命名隧道";
    this.emitState();

    let activeTunnels = [];
    try {
      const { stdout } = await execFileAsync(cfBin, ["tunnel", "list", "--output", "json"], {
        timeout: 12000,
        windowsHide: true,
      });
      const rawOut = String(stdout || "");
      const arrIdx = rawOut.indexOf("[");
      const parsed = arrIdx >= 0 ? JSON.parse(rawOut.slice(arrIdx)) : [];
      if (Array.isArray(parsed)) {
        activeTunnels = parsed.filter(isActiveTunnel);
      }
    } catch {}

    let tunnelId = "";
    const exactMatch = activeTunnels.find((t) => t.name === tunnelName && hasLocalCred(t.id));
    if (exactMatch) {
      tunnelId = exactMatch.id;
    } else {
      const hostSlug = String(os.hostname() || "")
        .toLowerCase()
        .replace(/\.local$/i, "")
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 20);
      const hostTunnelName = hostSlug ? `mcp-local-control-${hostSlug}` : "";
      const hostMatch = hostTunnelName
        ? activeTunnels.find((t) => t.name === hostTunnelName && hasLocalCred(t.id))
        : null;
      if (hostMatch) {
        tunnelName = hostTunnelName;
        tunnelId = hostMatch.id;
        this.saveSettings({ cfAuthTunnelName: tunnelName });
      }
    }

    if (!tunnelId) {
      const remoteNames = new Set(activeTunnels.map((t) => t.name));
      if (remoteNames.has(tunnelName)) {
        const hostSlug = String(os.hostname() || "host")
          .toLowerCase()
          .replace(/\.local$/i, "")
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 18) || "host";
        let candidate = `mcp-local-control-${hostSlug}`;
        if (remoteNames.has(candidate)) {
          candidate = `mcp-local-control-${hostSlug}-${crypto.randomBytes(2).toString("hex")}`;
        }
        tunnelName = candidate;
      }

      const { stdout, stderr } = await execFileAsync(cfBin, ["tunnel", "create", tunnelName], {
        timeout: 15000,
        windowsHide: true,
      });
      const m = `${stdout}\n${stderr}`.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (!m) throw new Error("创建 Cloudflare 命名隧道失败");
      tunnelId = m[1];
      if (tunnelName !== this.settings.cfAuthTunnelName) {
        this.saveSettings({ cfAuthTunnelName: tunnelName });
      }
    }

    this.phaseDetail = "正在绑定 DNS 域名";
    this.emitState();

    try {
      await execFileAsync(cfBin, ["tunnel", "route", "dns", "--overwrite-dns", tunnelId, hostname], {
        timeout: 15000,
        windowsHide: true,
      });
    } catch {
      // Ignore if DNS record already points to this tunnel.
    }

    this.phaseDetail = "正在启动 Cloudflare 授权隧道";
    this.emitState();

    const credFile = path.join(cfDir, `${tunnelId}.json`);
    if (!fs.existsSync(credFile)) {
      throw new Error(`缺少隧道凭证文件: ${path.basename(credFile)}`);
    }
    const cfgPath = path.join(this.artifactDir, "cf-auth-session.yml");
    const yml = [
      `tunnel: ${tunnelId}`,
      `credentials-file: ${credFile.replace(/\\/g, "/")}`,
      "protocol: http2",
      "no-autoupdate: true",
      "ingress:",
      `  - hostname: ${hostname}`,
      `    service: http://127.0.0.1:${port}`,
      "  - service: http_status:404",
      "",
    ].join(os.EOL);
    fs.writeFileSync(cfgPath, yml, "utf8");

    return await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Cloudflare 授权隧道注册超时"));
        }
      }, 25000);

      const child = spawn(cfBin, ["tunnel", "--config", cfgPath, "--protocol", "http2", "--no-autoupdate", "run"], {
        cwd: this.dataDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.tunnelChild = child;

      let lastErrLine = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        if (/failed|error|ERR|FTL|unauthorized|invalid|timeout/i.test(line)) {
          lastErrLine = line.trim();
        }
        if (line.includes("Registered tunnel connection") && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(`https://${hostname}`);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 cloudflared 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        if (this.generation !== gen) return;
        this.tunnelChild = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const detail = lastErrLine ? `: ${lastErrLine.slice(0, 90)}` : "";
          reject(new Error(`Cloudflare 授权隧道退出 (code=${code ?? 1})${detail}`));
        } else if (this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "cloudflare_auth", "Cloudflare 授权隧道已断开");
        }
      });
    });
  }

  async spawnLocalhostRunTunnel(gen, port) {
    const sshBin = this.resolveSshBinary();

    return await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("localhost.run 连接超时, 请检查 22 端口或网络"));
        }
      }, 25000);

      const child = spawn(
        sshBin,
        [
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          "UserKnownHostsFile=/dev/null",
          "-o",
          "ServerAliveInterval=30",
          "-o",
          "ExitOnForwardFailure=yes",
          "-T",
          "-R",
          `80:127.0.0.1:${port}`,
          "nokey@localhost.run",
        ],
        {
          cwd: this.dataDir,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );
      this.tunnelChild = child;

      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const match = line.match(/https:\/\/[a-zA-Z0-9.-]+\.lhr\.life\b/);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 ssh 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        if (this.generation !== gen) return;
        this.tunnelChild = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`localhost.run 通道退出 (code=${code ?? 1})`));
        } else if (this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "localhost_run", "localhost.run 临时隧道已断开");
        }
      });
    });
  }

  async spawnQuickTunnelAndWaitOrigin(gen, port) {
    const cfBin = this.resolveCloudflaredBinary();
    const localUrl = `http://127.0.0.1:${port}`;

    return await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("申请 Cloudflare 临时隧道超时, 请检查网络或 DNS"));
        }
      }, 35000);

      const child = spawn(cfBin, ["tunnel", "--url", localUrl, "--protocol", "http2", "--no-autoupdate"], {
        cwd: this.dataDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.tunnelChild = child;

      let lastErrLine = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        if (/429|failed|error|ERR|FTL|no such host|timeout/i.test(line)) {
          lastErrLine = line.trim();
        }
        const match = line.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 cloudflared 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        if (this.generation !== gen) return;
        this.tunnelChild = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          let reason = `cloudflared 提前退出 (code=${code ?? 1})`;
          if (/429/.test(lastErrLine)) {
            reason = "CF 临时隧道限流 (429), 请稍后重试或切换出口 IP";
          } else if (lastErrLine) {
            reason = lastErrLine.slice(0, 72);
          }
          reject(new Error(reason));
        } else if (this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "cloudflare_quick", "Cloudflare 临时隧道已断开");
        }
      });
    });
  }

  async verifyPublicEndpoint(gen, endpointUrl, secret) {
    const sdkRoot = fs.existsSync(path.join(this.rootDir, "node_modules", "@modelcontextprotocol"))
      ? this.rootDir
      : this.getBundledAppDir();
    const clientMod = await import(
      pathToFileURL(
        path.join(
          sdkRoot,
          "node_modules",
          "@modelcontextprotocol",
          "sdk",
          "dist",
          "esm",
          "client",
          "index.js"
        )
      ).href
    );
    const transportMod = await import(
      pathToFileURL(
        path.join(
          sdkRoot,
          "node_modules",
          "@modelcontextprotocol",
          "sdk",
          "dist",
          "esm",
          "client",
          "streamableHttp.js"
        )
      ).href
    );

    const deadline = Date.now() + 30000;
    let lastErr = null;
    while (Date.now() < deadline && this.generation === gen) {
      const client = new clientMod.Client({ name: "quick-mcp-verify", version: "1.0.0" });
      try {
        const urlObj = new URL(endpointUrl);
        urlObj.searchParams.set("secret-key", secret);
        const transport = new transportMod.StreamableHTTPClientTransport(urlObj, {
          requestInit: { headers: { "x-secret-key": secret } },
          fetch: (input, init) =>
            fetch(input, {
              ...init,
              signal: AbortSignal.any([
                ...(init?.signal ? [init.signal] : []),
                AbortSignal.timeout(5000),
              ]),
            }),
        });
        await client.connect(transport);
        const tools = await client.listTools();
        if (!tools.tools?.some((t) => t.name === "computer_status")) {
          throw new Error("未识别到 MCP 工具列表");
        }
        return true;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 1500));
      } finally {
        await client.close().catch(() => {});
      }
    }
    throw new Error(
      `隧道地址暂未就绪: ${lastErr instanceof Error ? lastErr.message : "DNS 传播等待超时"}`
    );
  }

  pipeChildLogs(source, gen, child, logFile, onLine = null) {
    const redact = (s) =>
      String(s || "")
        .replace(/(secret-key=|x-secret-key[=: ]+)[^\s&"']+/gi, "$1[REDACTED]")
        .replace(/(token\s*[=:]\s*["']?)[^\s"']+/gi, "$1[REDACTED]");

    const handleLine = (line) => {
      if (this.generation !== gen) return;
      const safeLine = redact(line);
      const stamped = `${new Date().toISOString()} ${safeLine}\n`;
      this.appendBoundedLog(logFile, stamped);
      this.emit("log-line", { source, line: stamped.trimEnd() });
      if (onLine) onLine(line);
    };

    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.on("error", () => {});
      const rl = readline.createInterface({ input: stream });
      rl.on("error", () => {});
      rl.on("line", handleLine);
    }
  }

  ensureBackendSse(port, secret) {
    this.stopBackendSse();
    if (!port || !secret || this.disposed) return;

    const scheduleReconnect = () => {
      if (this.disposed || this.backendHotSwapping) return;
      if (this.sessionPort !== port || this.sessionSecret !== secret || !this.backendChild) return;
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = setTimeout(() => {
        this.sseReconnectTimer = null;
        if (!this.disposed && !this.backendHotSwapping && this.sessionPort === port && this.backendChild) {
          this.ensureBackendSse(port, secret);
        }
      }, 1500);
      this.sseReconnectTimer.unref?.();
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/__local_admin/events",
        method: "GET",
        headers: {
          "x-secret-key": secret,
          accept: "text/event-stream",
        },
      },
      (res) => {
        res.on("error", () => {
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
        });
        if (res.statusCode !== 200) {
          res.resume();
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
          return;
        }
        this.sseResponse = res;
        const rl = readline.createInterface({ input: res });
        this.sseReadline = rl;
        rl.on("error", () => {});
        rl.on("line", (line) => {
          if (!line.startsWith("data:")) return;
          const raw = line.slice(5).trim();
          if (!raw) return;
          try {
            const event = JSON.parse(raw);
            if (event.tool) {
              const prevShow = this.getCommunityPromptState().shouldShow;
              const nextCalls = (Number(this.settings.totalToolCalls) || 0) + 1;
              this.settings.totalToolCalls = nextCalls;
              if (
                nextCalls <= 5 ||
                COMMUNITY_PROMPT_MILESTONES.includes(nextCalls) ||
                nextCalls % 5 === 0
              ) {
                try {
                  this.writeSettingsAtomic(this.settings);
                } catch {}
              }
              this.emit("audit-event", event);
              if (!prevShow && this.getCommunityPromptState().shouldShow) {
                this.emitState();
              }
            }
          } catch {}
        });
        res.on("close", () => {
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
        });
      }
    );

    this.sseRequest = req;
    req.on("error", () => {
      if (this.sseRequest === req) {
        this.stopBackendSse();
        scheduleReconnect();
      }
    });
    req.end();
  }

  stopBackendSse() {
    clearTimeout(this.sseReconnectTimer);
    this.sseReconnectTimer = null;
    const rl = this.sseReadline;
    const res = this.sseResponse;
    const req = this.sseRequest;
    this.sseReadline = null;
    this.sseResponse = null;
    this.sseRequest = null;
    try {
      rl?.close();
    } catch {}
    try {
      res?.destroy();
    } catch {}
    try {
      req?.destroy();
    } catch {}
  }

  async notifyActiveBackendReload() {
    if (this.phase !== "connected" || !this.sessionPort || !this.sessionSecret) {
      return false;
    }
    this.writeSessionEnvFile(this.sessionPort, this.sessionSecret);
    try {
      const res = await fetch(`http://127.0.0.1:${this.sessionPort}/__local_admin/reload`, {
        method: "POST",
        headers: { "x-secret-key": this.sessionSecret },
        signal: AbortSignal.timeout(2000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async updatePermission(key, enabled) {
    const nextPerms = { ...this.settings.permissions, [key]: Boolean(enabled) };
    this.saveSettings({ permissions: nextPerms });
    await this.notifyActiveBackendReload();
    this.emitState();
    return this.getSnapshot();
  }

  async updatePermissionsBatch(permissionsMap) {
    this.saveSettings({ permissions: permissionsMap });
    await this.notifyActiveBackendReload();
    this.emitState();
    return this.getSnapshot();
  }

  async setWorkspaceRoots(roots) {
    this.saveSettings({ autoScanDrives: false, manualAllowedRoots: roots, allowedRoots: roots });
    await this.notifyActiveBackendReload();
    this.emitState();
    return this.getSnapshot();
  }

  async updateAllowedRoots(roots) {
    const drives = this.detectSystemDrives();
    const cleaned = Array.isArray(roots) ? roots.filter((p) => p && fs.existsSync(p)) : [];
    const manualOnly = cleaned.filter((p) => !drives.includes(p));
    const nextRoots = this.settings.autoScanDrives
      ? Array.from(new Set([...drives, ...cleaned]))
      : cleaned;
    this.saveSettings({
      allowedRoots: nextRoots,
      manualAllowedRoots: this.settings.autoScanDrives
        ? manualOnly.length > 0
          ? manualOnly
          : this.settings.manualAllowedRoots
        : cleaned,
    });
    await this.notifyActiveBackendReload();
    this.emitState();
    return this.getSnapshot();
  }

  async setAutoScanDrives(enabled) {
    const on = Boolean(enabled);
    const drives = this.detectSystemDrives();
    if (on) {
      const extra = (this.settings.allowedRoots || []).filter((p) => p && fs.existsSync(p));
      const merged = Array.from(new Set([...drives, ...extra]));
      this.saveSettings({ autoScanDrives: true, allowedRoots: merged });
    } else {
      const manual = Array.isArray(this.settings.manualAllowedRoots)
        ? this.settings.manualAllowedRoots.filter((p) => p && fs.existsSync(p) && !drives.includes(p))
        : [];
      const fallback = manual.length > 0 ? manual : [os.homedir()];
      this.saveSettings({ autoScanDrives: false, allowedRoots: fallback, manualAllowedRoots: fallback });
    }
    await this.notifyActiveBackendReload();
    this.emitState();
    return this.getSnapshot();
  }

  async rescanDrives() {
    const drives = this.detectSystemDrives();
    if (this.settings.autoScanDrives) {
      const extra = (this.settings.allowedRoots || []).filter((p) => p && fs.existsSync(p) && !drives.includes(p));
      this.saveSettings({ allowedRoots: Array.from(new Set([...drives, ...extra])) });
      await this.notifyActiveBackendReload();
    }
    this.emitState();
    return this.getSnapshot();
  }

  readGuideContent() {
    try {
      if (fs.existsSync(this.guidePath)) {
        return fs.readFileSync(this.guidePath, "utf8");
      }
    } catch {}
    return "";
  }

  saveGuideContent(content) {
    fs.writeFileSync(this.guidePath, String(content ?? ""), "utf8");
    void this.notifyActiveBackendReload();
    return { ok: true };
  }

  async buildInstructionPreview(guideRawOverride) {
    const { buildServerInstructions } = await this.importAppModule("src", "core", "context-discovery.js");
    const serverName = String(this.settings.deviceName || "").trim() || this.getDefaultDeviceName();
    const instructions = buildServerInstructions({
      config: {
        state: {
          platform: process.platform,
          serverName,
          version: this.appVersion,
          allowedRoots: this.settings.allowedRoots,
          guideFilePath: this.guidePath,
          primarySkillDir: this.settings.primarySkillDir || "",
          disabledSkills: this.settings.disabledSkills || [],
          uiLanguage: this.settings.language || "auto",
        },
      },
      ...(guideRawOverride !== undefined ? { guideRawOverride: String(guideRawOverride) } : {}),
    });
    return {
      instructions,
      length: instructions.length,
      firstWindowChars: 512,
    };
  }

  async setAutoInjectMesh(enabled, { homedir = os.homedir() } = {}) {
    const on = Boolean(enabled);
    const { autoSyncMesh, cleanupOwnedMeshEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const locale = this.settings.language || "auto";
    if (on) {
      const agents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
      const detectedEngines = new Set(agents.filter((a) => a.installed || a.running).map((a) => a.engine));
      const res = autoSyncMesh(this.settings.primarySkillDir, homedir, detectedEngines, locale);
      const primaryDir = path.resolve(this.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
      this.saveSettings({ autoInjectMesh: true, meshDir: res.ok ? primaryDir : this.settings.meshDir || "" });
    } else {
      cleanupOwnedMeshEverywhere(this.settings.meshDir || this.settings.primarySkillDir, homedir);
      this.saveSettings({ autoInjectMesh: false, meshDir: "" });
    }
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSkillPackEnabled(packId, enabled, { homedir = os.homedir() } = {}) {
    const id = String(packId || "").trim();
    const on = Boolean(enabled);
    const { installSkillPack, uninstallSkillPack } = await this.importAppModule("src", "core", "skill-packs.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const current = new Set(Array.isArray(this.settings.enabledSkillPacks) ? this.settings.enabledSkillPacks : []);
    if (on) {
      const agents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
      const detectedEngines = new Set(agents.filter((a) => a.installed || a.running).map((a) => a.engine));
      installSkillPack(id, {
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
        locale: this.settings.language || "auto",
        detectedEngines,
      });
      current.add(id);
    } else {
      uninstallSkillPack(id, {
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
      });
      current.delete(id);
    }
    this.saveSettings({ enabledSkillPacks: Array.from(current) });
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSessionEngineEnabled(engine, enabled, { homedir = os.homedir() } = {}) {
    const clean = String(engine || "").trim().toLowerCase();
    if (!clean) throw new Error("Missing engine id.");
    const next = new Set(
      (Array.isArray(this.settings.disabledSessionEngines) ? this.settings.disabledSessionEngines : []).map((s) =>
        String(s || "").trim().toLowerCase()
      )
    );
    if (enabled) next.delete(clean);
    else next.add(clean);
    this.saveSettings({ disabledSessionEngines: Array.from(next) });
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSkillExposed(name, exposed, { homedir = os.homedir() } = {}) {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("Missing skill name.");
    const key = clean.toLowerCase();
    const next = new Map(
      (Array.isArray(this.settings.disabledSkills) ? this.settings.disabledSkills : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s])
    );
    if (exposed) next.delete(key);
    else next.set(key, clean);
    this.saveSettings({ disabledSkills: Array.from(next.values()) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSkillsExposedBatch(names, exposed, { homedir = os.homedir() } = {}) {
    const list = Array.isArray(names)
      ? names.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    const next = new Map(
      (Array.isArray(this.settings.disabledSkills) ? this.settings.disabledSkills : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s])
    );
    for (const item of list) {
      const key = item.toLowerCase();
      if (exposed) next.delete(key);
      else next.set(key, item);
    }
    this.saveSettings({ disabledSkills: Array.from(next.values()) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async discoverLocalTools({ autoSync = true, homedir = os.homedir() } = {}) {
    const { discoverLocalSkills } = await this.importAppModule("src", "core", "context-discovery.js");
    const { TOOL_CATALOG, resolveCatalogParentDir, resolveCatalogSkillDir } = await this.importAppModule("src", "core", "tool-catalog.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const { autoSyncMesh, meshInstalled } = await this.importAppModule("src", "core", "mesh.js");
    const { listSkillPacks, syncEnabledSkillPacks } = await this.importAppModule("src", "core", "skill-packs.js");

    const agents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
    const detectedEngines = new Set(agents.filter((a) => a.installed || a.running).map((a) => a.engine));
    const autoInject = this.settings.autoInjectMesh !== false;
    const locale = this.settings.language || "auto";

    if (autoSync) {
      if (autoInject) {
        const syncRes = autoSyncMesh(this.settings.primarySkillDir, homedir, detectedEngines, locale);
        if (syncRes.ok) {
          const primaryDir = path.resolve(this.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
          if (this.settings.meshDir !== primaryDir) {
            this.saveSettings({ meshDir: primaryDir });
          }
        }
      }
      syncEnabledSkillPacks({
        enabledPackIds: this.settings.enabledSkillPacks || [],
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
        locale,
        detectedEngines,
      });
    }

    const skills = discoverLocalSkills({
      homedir,
      primarySkillDir: this.settings.primarySkillDir,
      disabledSkills: this.settings.disabledSkills || [],
      includeDisabled: true,
    });
    const installed = meshInstalled(this.settings.meshDir || this.settings.primarySkillDir, homedir);
    const skillPacks = listSkillPacks({
      primarySkillDir: this.settings.primarySkillDir,
      homedir,
      locale,
      enabledPackIds: this.settings.enabledSkillPacks || [],
    });

    const statusRank = {
      primary: 0,
      running: 1,
      ready: 2,
      session: 3,
      linked: 4,
      detected: 5,
      missing: 6,
    };

    const disabledSet = new Set(
      (Array.isArray(this.settings.disabledSessionEngines) ? this.settings.disabledSessionEngines : []).map((s) =>
        String(s || "").trim().toLowerCase()
      )
    );

    const catalogRows = [];
    if (skills.activeDirectory.id === "custom") {
      const customDirRec = skills.directories.find((d) => d.id === "custom");
      catalogRows.push({
        id: "custom",
        label: skills.activeDirectory.label,
        engine: "",
        isPrimary: true,
        installedProgram: false,
        sessionEnabled: false,
        detected: true,
        status: "primary",
        skillDir: skills.activeDirectory.path,
        executable: "",
        openTargetPath: skills.activeDirectory.path,
        skillCount: skills.activeDirectory.skillCount,
        dirSkills: customDirRec?.skills || [],
        linked: false,
        hasMesh: installed,
      });
    }

    for (const entry of TOOL_CATALOG) {
      const skillDir = resolveCatalogSkillDir(entry, homedir);
      const parentDir = resolveCatalogParentDir(entry, homedir);
      const dirRecord = skills.directories.find((d) => d.id === entry.id) || null;
      const agentRecord = entry.engine ? agents.find((a) => a.engine === entry.engine) || null : null;
      const isPrimary = path.relative(skillDir, skills.activeDirectory.path) === "";
      const skillDirExists = fs.existsSync(skillDir);
      const parentExists = skillDirExists || fs.existsSync(parentDir);
      const installedProgram = Boolean(agentRecord?.installed || agentRecord?.running);
      const detected = Boolean(isPrimary || dirRecord || parentExists || installedProgram);
      const executable = agentRecord?.executable || "";
      const openTargetPath = skillDirExists
        ? skillDir
        : fs.existsSync(parentDir)
        ? parentDir
        : executable && fs.existsSync(executable)
        ? path.dirname(executable)
        : "";

      let status = "missing";
      if (isPrimary) status = "primary";
      else if (agentRecord?.running) status = "running";
      else if (agentRecord?.available) status = "ready";
      else if (agentRecord?.installed) status = "session";
      else if (dirRecord?.linked) status = "linked";
      else if (detected) status = "detected";

      catalogRows.push({
        id: entry.id,
        label: entry.label,
        engine: entry.engine || "",
        isPrimary,
        installedProgram,
        sessionEnabled: Boolean(entry.engine && !disabledSet.has(String(entry.engine).toLowerCase())),
        detected,
        status,
        skillDir,
        executable,
        openTargetPath,
        skillCount: dirRecord?.skillCount ?? 0,
        dirSkills: dirRecord?.skills || [],
        linked: Boolean(dirRecord?.linked),
        hasMesh: Boolean(dirRecord?.hasMesh || (isPrimary && installed)),
      });
    }

    catalogRows.sort((a, b) => {
      const ra = statusRank[a.status] ?? 9;
      const rb = statusRank[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      if (b.skillCount !== a.skillCount) return b.skillCount - a.skillCount;
      return a.label.localeCompare(b.label);
    });

    return {
      ...skills,
      installed,
      autoInjectMesh: autoInject,
      disabledSkills: Array.isArray(this.settings.disabledSkills) ? [...this.settings.disabledSkills] : [],
      disabledSessionEngines: Array.from(disabledSet),
      skillPacks,
      agents,
      catalogRows,
    };
  }

  readLogs(source = "audit", limit = 300) {
    const redact = (text) =>
      String(text || "").replace(/(secret-key=|x-secret-key[=: ]+)[^\s&"']+/gi, "$1[REDACTED]");

    if (source === "audit") {
      const file = path.join(this.auditDir, "actions.jsonl");
      if (!fs.existsSync(file)) return [];
      const lines = fs
        .readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-limit);
      return lines.map((line, idx) => {
        try {
          const obj = JSON.parse(line);
          const isError =
            obj.ok === false ||
            obj.status === "error" ||
            (typeof obj.exitCode === "number" && obj.exitCode !== 0);
          const parts = [];
          if (isError) parts.push("调用失败");
          if (typeof obj.durationMs === "number") parts.push(`${obj.durationMs}ms`);
          if (obj.authKind) {
            parts.push(
              obj.authKind === "secret-key"
                ? "密钥鉴权"
                : obj.authKind === "oauth"
                ? "OAuth"
                : String(obj.authKind)
            );
          }
          if (obj.path) parts.push(obj.path);
          if (Array.isArray(obj.command)) parts.push(obj.command.join(" "));
          if (obj.target && parts.length === 0) parts.push(obj.target);
          if (obj.x !== undefined && obj.y !== undefined) parts.push(`(${obj.x}, ${obj.y})`);
          if (Array.isArray(obj.keys)) parts.push(obj.keys.join("+"));
          const toolName = obj.tool || "call";
          return {
            id: `${obj.time || idx}-${idx}`,
            time: obj.time || "",
            level: isError ? "error" : "info",
            tool: toolName,
            message: parts.length > 0 ? `[${toolName}]  ${parts.join(" · ")}` : `[${toolName}]`,
            raw: redact(line),
          };
        } catch {
          return { id: `raw-${idx}`, time: "", level: "info", tool: "call", message: redact(line), raw: redact(line) };
        }
      });
    }

    const file =
      source === "tunnel"
        ? this.tunnelLogPath
        : source === "backend"
        ? this.serverLogPath
        : this.mainLogPath;

    if (!fs.existsSync(file)) return [];
    const lines = fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-limit);

    return lines.map((rawLine, idx) => {
      const clean = redact(rawLine);
      let level = "info";
      if (/\b(ERR|ERROR|FTL|FATAL)\b/i.test(clean)) level = "error";
      else if (/\b(WARN|WARNING)\b/i.test(clean)) level = "warn";
      const timeMatch = clean.match(/^(\d{4}-\d{2}-\d{2}T[^\s]+)/);
      return {
        id: `${source}-${idx}`,
        time: timeMatch ? timeMatch[1] : "",
        level,
        message: clean,
        raw: clean,
      };
    });
  }

  async clearLog(source = "audit") {
    if (source === "audit") {
      this._cachedAuditCalls = 0;
      const f = path.join(this.auditDir, "actions.jsonl");
      if (fs.existsSync(f)) {
        await fsp.writeFile(f, "", "utf8").catch(() => {});
      }
      return { ok: true };
    }
    const file =
      source === "tunnel"
        ? this.tunnelLogPath
        : source === "backend"
        ? this.serverLogPath
        : this.mainLogPath;
    if (fs.existsSync(file)) {
      await fsp.writeFile(file, "", "utf8").catch(() => {});
    }
    return { ok: true };
  }

  async waitForHttpReady(url, timeoutMs, gen) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && this.generation === gen) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return true;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  async killProcessTree(pid) {
    if (!pid || !Number.isFinite(Number(pid))) return;
    if (process.platform === "win32") {
      try {
        await execFileAsync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
          timeout: 5000,
          windowsHide: true,
        });
      } catch {
        try { process.kill(Number(pid)); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
      return;
    }
    try {
      process.kill(Number(pid), "SIGTERM");
    } catch (err) {
      if (err?.code === "ESRCH") return;
    }
    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      try {
        process.kill(Number(pid), 0);
      } catch (err) {
        if (err?.code === "ESRCH") return;
      }
    }
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {}
  }

  async dispose() {
    this.disposed = true;
    if (this.hotSwapTimer) {
      clearTimeout(this.hotSwapTimer);
      this.hotSwapTimer = null;
    }
    if (this.agentDiscoveryTimer) {
      clearInterval(this.agentDiscoveryTimer);
      this.agentDiscoveryTimer = null;
    }
    this.generation += 1;
    await this.cleanupChildrenOnly();
    if (this.activeHotSwapPromise) {
      await Promise.race([
        this.activeHotSwapPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
      await this.cleanupChildrenOnly();
    }
  }
}

module.exports = {
  RuntimeManager,
  adoptDownloadedCloudflareCert,
  TUNNEL_SUBDOMAIN_MAX_LENGTH,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeTunnelSubdomainPrefix,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
};
