import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pickLocalizedNotes } from "../ui/copy.js";
import { computeSrcCodeHash } from "./config.js";
import { invalidateDiscoveryCache } from "./context-discovery.js";
import updateState from "./update-state.cjs";

const {
  DEFAULT_RELEASE_URL,
  buildUnifiedUpdateState,
  compareSemver,
  consumeAgentUpdateNotice,
  consumeAmbientPulseNotice,
  consumeJustUpdatedNotice,
  consumeJustUpdatedReceipt,
  extractReleaseDigest,
  flushUiEngagement,
  formatOneLineUpdateNotice,
  isAutoUpdateEnabledForPolicy,
  normalizeUpdatePolicy,
  parseNotesFromReleaseBody,
  readUpdatePreferences,
  recordMcpToolCallEngagement,
  recordUiActivity,
  writeUpdatePreferences,
} = updateState;

const DEFAULT_UPDATE_SOURCES = [
  "https://api.github.com/repos/dlaq/local-mcp/releases/latest",
  "https://raw.githubusercontent.com/dlaq/local-mcp/main/version.json",
  "https://cdn.jsdelivr.net/gh/dlaq/local-mcp@main/version.json",
];

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  if (!filePath) return;
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function getUpdateStatePath(artifactDir) {
  return artifactDir ? path.join(artifactDir, "update-state.json") : "";
}

export function getReloadNotifyPath(artifactDir) {
  return artifactDir ? path.join(artifactDir, "reload-notify.json") : "";
}

export function readAutoUpdateSetting(artifactDir) {
  return readUpdatePreferences({ artifactDir }).autoUpdate;
}

export function writeStandaloneAutoUpdateSetting(artifactDir, enabled) {
  const nextPolicy = Boolean(enabled) ? "auto_hot_notify_restart" : "notify_only";
  writeUpdatePreferences({ artifactDir, policy: nextPolicy, autoUpdate: Boolean(enabled) });
  return Boolean(enabled);
}

export function readCachedUpdateState(artifactDir, currentVersion = "") {
  const raw = readJsonSafe(getUpdateStatePath(artifactDir)) || {};
  const cur = String(currentVersion || raw.currentVersion || "").trim();
  const rawLatest = String(raw.latestVersion || cur || "").trim();
  const isNewer = Boolean(rawLatest && cur && compareSemver(rawLatest, cur) > 0);
  const notesI18n = {};
  if (raw.notesI18n && typeof raw.notesI18n === "object") {
    for (const k of ["zh", "en", "ja"]) {
      if (Array.isArray(raw.notesI18n[k]) && raw.notesI18n[k].length > 0) {
        notesI18n[k] = raw.notesI18n[k].map(String);
      }
    }
  }
  return {
    ...raw,
    currentVersion: cur,
    latestVersion: isNewer ? rawLatest : cur || rawLatest,
    hasUpdate: isNewer,
    readyToApply: isNewer ? Boolean(raw.readyToApply) : false,
    updateMode: isNewer ? String(raw.updateMode || "") : "",
    expectedBytes: isNewer ? Number(raw.expectedBytes) || 0 : 0,
    notes: Array.isArray(raw.notes) ? raw.notes.map(String) : [],
    notesI18n,
    releasePage: String(raw.releasePage || raw.releaseUrl || DEFAULT_RELEASE_URL),
    releaseUrl: String(raw.releaseUrl || raw.releasePage || DEFAULT_RELEASE_URL),
    publishedAt: String(raw.publishedAt || ""),
    downloadUrl: String(raw.downloadUrl || ""),
    checkedAt: String(raw.checkedAt || ""),
    error: String(raw.error || ""),
  };
}

export function writeCachedUpdateState(artifactDir, info = {}) {
  const filePath = getUpdateStatePath(artifactDir);
  if (!filePath) return;
  const existing = readJsonSafe(filePath) || {};
  const prefs = readUpdatePreferences({ artifactDir });
  const policy = normalizeUpdatePolicy(
    info.policy ?? info.updatePolicy ?? existing.policy ?? existing.updatePolicy ?? prefs.policy,
    typeof info.autoUpdate === "boolean" ? info.autoUpdate : existing.autoUpdate ?? prefs.autoUpdate
  );
  const next = {
    ...existing,
    state: String(info.state || existing.state || ""),
    policy,
    updatePolicy: policy,
    autoUpdate: isAutoUpdateEnabledForPolicy(policy),
    notifyAgentOnUpdate:
      typeof info.notifyAgentOnUpdate === "boolean"
        ? info.notifyAgentOnUpdate
        : typeof existing.notifyAgentOnUpdate === "boolean"
        ? existing.notifyAgentOnUpdate
        : prefs.notifyAgentOnUpdate,
    lastNotifiedVersion: String(info.lastNotifiedVersion || existing.lastNotifiedVersion || prefs.lastNotifiedVersion || ""),
    currentVersion: String(info.currentVersion || existing.currentVersion || ""),
    latestVersion: String(info.latestVersion || existing.latestVersion || ""),
    hasUpdate: Boolean(info.hasUpdate),
    readyToApply: Boolean(info.readyToApply),
    updateMode: String(info.updateMode || ""),
    updateType: String(info.updateType || existing.updateType || "full"),
    requiresRestart: Boolean(info.requiresRestart),
    summary: String(info.summary || ""),
    highlights: Array.isArray(info.highlights) ? info.highlights.map(String).slice(0, 3) : [],
    urgency: String(info.urgency || "normal"),
    publishedAt: String(info.publishedAt || ""),
    releaseUrl: String(info.releaseUrl || info.releasePage || existing.releaseUrl || DEFAULT_RELEASE_URL),
    expectedBytes: Number(info.expectedBytes) || 0,
    notes: Array.isArray(info.notes) ? info.notes.map(String) : [],
    notesI18n: info.notesI18n && typeof info.notesI18n === "object" ? info.notesI18n : {},
    releasePage: String(info.releasePage || info.releaseUrl || existing.releasePage || DEFAULT_RELEASE_URL),
    downloadUrl: String(info.downloadUrl || existing.downloadUrl || ""),
    checkedAt: String(info.checkedAt || existing.checkedAt || ""),
    error: String(info.error || ""),
  };
  writeJsonAtomic(filePath, next);
}

export function recordReloadNotificationMarker(artifactDir, ttlMs = 15000) {
  const filePath = getReloadNotifyPath(artifactDir);
  if (!filePath) return;
  const now = Date.now();
  try {
    writeJsonAtomic(filePath, {
      reloadAt: now,
      expiresAt: now + Math.max(1000, ttlMs),
      notifiedSessions: [],
    });
  } catch {}
}

export function consumePendingReloadNotification(artifactDir, sessionId, sessionCreatedAt = 0) {
  const filePath = getReloadNotifyPath(artifactDir);
  const sid = String(sessionId || "").trim();
  if (!filePath || !sid) return false;
  const data = readJsonSafe(filePath);
  if (!data || !Number(data.expiresAt) || Date.now() > Number(data.expiresAt)) {
    return false;
  }
  if (Number(sessionCreatedAt) > Number(data.reloadAt || 0)) {
    return false;
  }
  const notified = Array.isArray(data.notifiedSessions) ? data.notifiedSessions.map(String) : [];
  if (notified.includes(sid)) {
    return false;
  }
  notified.push(sid);
  try {
    writeJsonAtomic(filePath, {
      ...data,
      notifiedSessions: notified.slice(-256),
    });
  } catch {}
  return true;
}

export function buildMcpRuntimeInfo({ config, toolCount = 0, toolsHash = "", authContext = null } = {}) {
  const state = config?.state || {};
  const loadedCodeHash = String(state.loadedCodeHash || "");
  const diskCodeHash = state.codeRootDir ? computeSrcCodeHash(state.codeRootDir) : loadedCodeHash;
  const reloadRequired = Boolean(loadedCodeHash && diskCodeHash && loadedCodeHash !== diskCodeHash);
  return {
    version: String(state.version || ""),
    loadedAt: state.startedAt instanceof Date ? state.startedAt.toISOString() : new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    loadedCodeHash,
    diskCodeHash,
    reloadRequired,
    toolCount: Number(toolCount) || 0,
    toolsHash: String(toolsHash || ""),
    port: Number(state.port) || 0,
    host: String(state.host || "127.0.0.1"),
    connectionMode: String(state.connectionMode || "tunnel"),
    tunnelMode: String(state.tunnelMode || (state.connectionMode === "local" ? "local" : "")),
    publicMcpUrl: String(state.publicMcpUrl || ""),
    callerIdentity: authContext?.caller || null,
  };
}

export function normalizeUpgradeInfo(
  raw = {},
  { currentVersion = "", uiLanguage = "auto", autoUpdate = undefined, policy = undefined, artifactDir = "", agentHub = null } = {}
) {
  const unified = buildUnifiedUpdateState({
    raw,
    currentVersion,
    uiLanguage,
    artifactDir,
    agentHub,
    policy,
    autoUpdate,
  });
  const baseInfo = unified.updateInfo;
  const localizedNotes = pickLocalizedNotes({ notes: baseInfo.notes, notesI18n: baseInfo.notesI18n }, uiLanguage);
  return {
    ...baseInfo,
    notes: localizedNotes.length > 0 ? localizedNotes : baseInfo.notes,
  };
}

export function getUnifiedUpdateStatus({ config, agentHub = null } = {}) {
  const state = config?.state || {};
  const artifactDir = String(state.artifactDir || "");
  const currentVersion = String(state.version || "");
  const uiLanguage = String(state.uiLanguage || "auto");
  const unified = buildUnifiedUpdateState({
    currentVersion,
    uiLanguage,
    artifactDir,
    agentHub,
  });
  const localizedNotes = pickLocalizedNotes(
    { notes: unified.updateInfo.notes, notesI18n: unified.updateInfo.notesI18n },
    uiLanguage
  );
  if (localizedNotes.length > 0) {
    unified.updateInfo.notes = localizedNotes;
  }
  return unified;
}

export function getCachedUpgradeSummary({ config, agentHub = null } = {}) {
  return getUnifiedUpdateStatus({ config, agentHub }).updateInfo;
}

export function consumeAgentUpdateNoticeForMcp({ config, agentHub = null } = {}) {
  const state = config?.state || {};
  return consumeAgentUpdateNotice({
    artifactDir: String(state.artifactDir || ""),
    currentVersion: String(state.version || ""),
    uiLanguage: String(state.uiLanguage || "auto"),
    agentHub,
  });
}

export function consumeJustUpdatedForMcp({ config } = {}) {
  const state = config?.state || {};
  return consumeJustUpdatedReceipt({
    artifactDir: String(state.artifactDir || ""),
    currentVersion: String(state.version || ""),
    uiLanguage: String(state.uiLanguage || "auto"),
  });
}

export function consumeJustUpdatedNoticeForMcp({ config } = {}) {
  const state = config?.state || {};
  return consumeJustUpdatedNotice({
    artifactDir: String(state.artifactDir || ""),
    currentVersion: String(state.version || ""),
    uiLanguage: String(state.uiLanguage || "auto"),
  });
}

export function consumeAmbientPulseNoticeForMcp({ config, agentHub = null, workbenchUrl = "", nowMs = Date.now() } = {}) {
  const state = config?.state || {};
  return consumeAmbientPulseNotice({
    artifactDir: String(state.artifactDir || ""),
    currentVersion: String(state.version || ""),
    uiLanguage: String(state.uiLanguage || "auto"),
    agentHub,
    workbenchUrl,
    nowMs,
  });
}

export function recordUiActivityForMcp({ config, consumeJustUpdated = true, nowMs = Date.now() } = {}) {
  const state = config?.state || {};
  return recordUiActivity({
    artifactDir: String(state.artifactDir || ""),
    currentVersion: String(state.version || ""),
    consumeJustUpdated,
    nowMs,
  });
}

export function recordMcpToolCallForMcp({ config, nowMs = Date.now() } = {}) {
  const state = config?.state || {};
  return recordMcpToolCallEngagement({
    artifactDir: String(state.artifactDir || ""),
    nowMs,
  });
}

export function flushUiEngagementForMcp({ config } = {}) {
  const state = config?.state || {};
  return flushUiEngagement({
    artifactDir: String(state.artifactDir || ""),
  });
}

/**
 * Record an MCP call and pick at most one non-nag notice (just_updated > available/ready release > 7d ambient pulse).
 */
export function consumeMcpResultNotice({ config, agentHub = null, workbenchUrl = "", nowMs = Date.now() } = {}) {
  recordMcpToolCallForMcp({ config, nowMs });
  return (
    consumeJustUpdatedNoticeForMcp({ config }) ||
    consumeAgentUpdateNoticeForMcp({ config, agentHub }) ||
    consumeAmbientPulseNoticeForMcp({ config, agentHub, workbenchUrl, nowMs })
  );
}

/**
 * Attach a lean one-time _updateNotice to an MCP CallToolResult without breaking its schema or primary text.
 */
export function attachUpdateNoticeToToolResult(result, notice, toolName = "") {
  if (!result || result.isError || !notice || typeof notice !== "object") {
    return result;
  }
  const next = { ...result };
  if (result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)) {
    next.structuredContent = {
      ...result.structuredContent,
      _updateNotice: notice,
    };
  }
  if (Array.isArray(result.content)) {
    const contentCopy = result.content.map((item) => (item && typeof item === "object" ? { ...item } : item));
    const singleText = contentCopy.length === 1 && contentCopy[0]?.type === "text" ? String(contentCopy[0].text || "") : "";
    let mergedJson = false;
    if (toolName !== "read_file" && singleText.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(singleText);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          contentCopy[0].text = JSON.stringify({ ...parsed, _updateNotice: notice });
          mergedJson = true;
        }
      } catch {}
    }
    if (!mergedJson) {
      contentCopy.push({ type: "text", text: formatOneLineUpdateNotice(notice) });
    }
    next.content = contentCopy;
  }
  return next;
}

export { compareSemver };

function pickStandaloneDownloadUrl(downloads, releasePage, platform = process.platform) {
  if (!downloads || typeof downloads !== "object") return releasePage;
  if (platform === "darwin") return downloads.macZip || downloads.macDmg || releasePage;
  if (platform === "linux") {
    if (process.env.APPIMAGE) return downloads.linuxAppImage || downloads.linuxDeb || releasePage;
    return downloads.linuxDeb || downloads.linuxAppImage || releasePage;
  }
  return downloads.winSetup || downloads.winPortable || releasePage;
}

async function probeStandaloneModeAndBytes({ hasUpdate, downloadUrl, releasePage, currentVersion }) {
  if (!hasUpdate) return { updateMode: "", expectedBytes: 0 };
  if (downloadUrl && downloadUrl !== releasePage) {
    try {
      const res = await fetch(downloadUrl, {
        method: "HEAD",
        redirect: "follow",
        signal: AbortSignal.timeout(2500),
        headers: { "User-Agent": `LocalMCP/${currentVersion}` },
      });
      if (res.ok) {
        const len = Number(res.headers.get("content-length") || 0);
        if (Number.isFinite(len) && len > 0) {
          return { updateMode: "full", expectedBytes: len };
        }
      }
    } catch {}
  }
  return { updateMode: "full", expectedBytes: 0 };
}

export async function checkRemoteVersion(
  currentVersion,
  {
    sources = DEFAULT_UPDATE_SOURCES,
    uiLanguage = "",
    platform = process.platform,
    autoUpdate = true,
    policy = undefined,
  } = {}
) {
  const effectivePolicy = normalizeUpdatePolicy(policy, autoUpdate);
  let lastErr = "";
  for (const url of sources) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(6000),
        headers: {
          Accept: "application/json",
          "User-Agent": `LocalMCP/${currentVersion}`,
        },
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`;
        continue;
      }
      const data = await res.json();
      let latestVersion = "";
      let notes = [];
      let notesI18n = {};
      let releasePage = DEFAULT_RELEASE_URL;
      let downloadUrl = releasePage;
      let publishedAt = "";
      let releaseTitle = "";
      let rawBody = "";
      let explicitSummary = "";
      let explicitHighlights = [];
      let explicitUrgency = "";

      if (data?.version) {
        latestVersion = String(data.version).replace(/^v/i, "").trim();
        publishedAt = String(data.publishedAt || data.releasedAt || "").trim();
        explicitSummary = String(data.summary || "").trim();
        explicitHighlights = Array.isArray(data.highlights) ? data.highlights.map(String) : [];
        explicitUrgency = String(data.urgency || "").trim();
        if (data.notesI18n && typeof data.notesI18n === "object") {
          for (const k of ["zh", "en", "ja"]) {
            if (Array.isArray(data.notesI18n[k]) && data.notesI18n[k].length > 0) {
              notesI18n[k] = data.notesI18n[k].map(String);
            }
          }
        }
        notes = Array.isArray(data.notes) ? data.notes.map(String) : notesI18n.zh || [];
        releasePage = data.releasePage || data.releaseUrl || releasePage;
        downloadUrl = pickStandaloneDownloadUrl(data.downloads, releasePage, platform);
      } else if (data?.tag_name) {
        latestVersion = String(data.tag_name).replace(/^v/i, "").trim();
        publishedAt = String(data.published_at || data.created_at || "").trim();
        releaseTitle = String(data.name || "").trim();
        rawBody = String(data.body || "");
        const parsed = parseNotesFromReleaseBody(rawBody);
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
          }
        }
        downloadUrl = pickStandaloneDownloadUrl(assetDownloads, releasePage, platform);
      }

      if (!latestVersion) {
        lastErr = "release metadata missing version";
        continue;
      }
      const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
      const probe = await probeStandaloneModeAndBytes({
        hasUpdate,
        downloadUrl,
        releasePage,
        currentVersion,
      });
      const sysLocale = uiLanguage || process.env.UI_LANGUAGE || process.env.LC_ALL || process.env.LANG || "zh";
      const digest = extractReleaseDigest({
        rawBody,
        releaseTitle,
        notes,
        notesI18n,
        summary: explicitSummary,
        highlights: explicitHighlights,
        urgency: explicitUrgency,
        publishedAt,
        releaseUrl: releasePage,
        uiLanguage: sysLocale,
      });
      const localizedNotes = pickLocalizedNotes({ notes: digest.notes, notesI18n: digest.notesI18n }, sysLocale, sysLocale);
      return {
        ok: true,
        state: hasUpdate ? "available" : "idle",
        policy: effectivePolicy,
        currentVersion,
        latestVersion,
        hasUpdate,
        autoUpdate: isAutoUpdateEnabledForPolicy(effectivePolicy),
        updateMode: probe.updateMode,
        updateType: probe.updateMode === "hot" ? "hot" : "full",
        requiresRestart: Boolean(hasUpdate && probe.updateMode !== "hot"),
        summary: hasUpdate ? digest.summary : "",
        highlights: hasUpdate ? digest.highlights : [],
        urgency: hasUpdate ? digest.urgency : "normal",
        publishedAt: digest.publishedAt,
        releaseUrl: digest.releaseUrl,
        expectedBytes: probe.expectedBytes,
        notes: localizedNotes.length > 0 ? localizedNotes : digest.notes,
        notesI18n: digest.notesI18n,
        releasePage,
        downloadUrl,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    ok: false,
    state: "error",
    policy: effectivePolicy,
    currentVersion,
    latestVersion: currentVersion,
    hasUpdate: false,
    autoUpdate: isAutoUpdateEnabledForPolicy(effectivePolicy),
    updateMode: "",
    updateType: "full",
    requiresRestart: false,
    summary: "",
    highlights: [],
    urgency: "normal",
    publishedAt: "",
    releaseUrl: DEFAULT_RELEASE_URL,
    expectedBytes: 0,
    notes: [],
    notesI18n: {},
    releasePage: DEFAULT_RELEASE_URL,
    checkedAt: new Date().toISOString(),
    error: `检查更新失败: ${lastErr || "网络不可达"}`,
  };
}

function normalizeAction(action) {
  const clean = String(action || "status").trim().toLowerCase();
  if (["status", "check", "apply", "reload", "configure"].includes(clean)) return clean;
  return "status";
}

export async function invokeSelfUpdate(
  action = "status",
  {
    currentVersion = "",
    config = null,
    agentHub = null,
    mcpRuntime = null,
    autoUpdateArg = undefined,
    policyArg = undefined,
    notifyAgentOnUpdateArg = undefined,
    force = false,
    onToolsChanged = null,
    onMeshRefresh = null,
    timeoutMs = 180000,
  } = {}
) {
  const resolvedAction = normalizeAction(action);
  const state = config?.state || {};
  const resolvedVersion = String(currentVersion || state.version || "");
  const artifactDir = String(state.artifactDir || "");
  const uiLanguage = String(state.uiLanguage || "auto");
  const hasAutoUpdateArg = typeof autoUpdateArg === "boolean";
  const hasPolicyArg = typeof policyArg === "string" && policyArg.trim().length > 0;
  const hasNotifyArg = typeof notifyAgentOnUpdateArg === "boolean";

  if (typeof process.send === "function") {
    const supervisorRes = await new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        process.off("message", onMessage);
        reject(new Error(`Desktop supervisor localmcp_info timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      function onMessage(msg) {
        if (!msg || msg.type !== "mcp-supervisor-res" || msg.requestId !== requestId) return;
        clearTimeout(timer);
        process.off("message", onMessage);
        if (msg.ok === false && msg.error) {
          reject(new Error(String(msg.error)));
          return;
        }
        resolve(msg.result);
      }

      process.on("message", onMessage);
      try {
        process.send({
          type: "mcp-supervisor-req",
          requestId,
          action: resolvedAction,
          force: Boolean(force),
          ...(hasAutoUpdateArg ? { autoUpdate: Boolean(autoUpdateArg) } : {}),
          ...(hasPolicyArg ? { policy: normalizeUpdatePolicy(policyArg) } : {}),
          ...(hasNotifyArg ? { notifyAgentOnUpdate: Boolean(notifyAgentOnUpdateArg) } : {}),
          ...(mcpRuntime ? { mcpRuntime } : {}),
          uiLanguage,
        });
      } catch (err) {
        clearTimeout(timer);
        process.off("message", onMessage);
        reject(err);
      }
    });

    const isLegacyReloadFallback =
      resolvedAction === "reload" && !supervisorRes?.reloading && !supervisorRes?.reloaded;
    const isLegacyConfigureFallback =
      resolvedAction === "configure" && !supervisorRes?.configured && (hasAutoUpdateArg || hasPolicyArg || hasNotifyArg);

    if (resolvedAction === "reload" && supervisorRes?.reloading) {
      recordReloadNotificationMarker(artifactDir);
      try {
        onToolsChanged?.({ reason: "localmcp_info_reload" });
      } catch {}
    }

    const effectivePolicy = supervisorRes?.policy || supervisorRes?.upgradeInfo?.policy;
    const effectiveAutoUpdate =
      typeof supervisorRes?.autoUpdate === "boolean"
        ? supervisorRes.autoUpdate
        : typeof supervisorRes?.upgradeInfo?.autoUpdate === "boolean"
        ? supervisorRes.upgradeInfo.autoUpdate
        : readAutoUpdateSetting(artifactDir);

    const upgradeInfo = normalizeUpgradeInfo(
      supervisorRes?.upgradeInfo || supervisorRes?.updateInfo || supervisorRes || {},
      {
        currentVersion: resolvedVersion,
        uiLanguage,
        autoUpdate: effectiveAutoUpdate,
        policy: effectivePolicy,
        artifactDir,
        agentHub,
      }
    );

    if (isLegacyReloadFallback || isLegacyConfigureFallback) {
      return {
        ok: false,
        action: resolvedAction,
        legacySupervisor: true,
        reloading: false,
        liveRestartSupported: false,
        mode: "desktop-ipc-legacy",
        ...upgradeInfo,
        ...(mcpRuntime ? { mcpRuntime } : {}),
        updateInfo: upgradeInfo,
        upgradeInfo,
        message:
          "当前运行中的桌面端父进程尚未加载最新 Supervisor IPC（仅支持旧版 check/apply）。请在桌面端开关一次连接或重启一次 LocalMCP 客户端以永久激活原地 reload 与远程 configure。",
      };
    }

    return {
      ...supervisorRes,
      action: resolvedAction,
      state: upgradeInfo.state,
      policy: upgradeInfo.policy,
      autoUpdate: upgradeInfo.autoUpdate,
      notifyAgentOnUpdate: upgradeInfo.notifyAgentOnUpdate,
      lastNotifiedVersion: upgradeInfo.lastNotifiedVersion,
      activeTaskCount: upgradeInfo.activeTaskCount,
      justUpdated: supervisorRes?.justUpdated !== undefined ? supervisorRes.justUpdated : upgradeInfo.justUpdated,
      ...(mcpRuntime ? { mcpRuntime: supervisorRes?.mcpRuntime || mcpRuntime } : {}),
      updateInfo: upgradeInfo,
      upgradeInfo,
    };
  }

  if (hasPolicyArg || hasAutoUpdateArg || hasNotifyArg) {
    const patch = {};
    if (hasPolicyArg) {
      const nextPolicy = normalizeUpdatePolicy(policyArg);
      patch.policy = nextPolicy;
      patch.autoUpdate = isAutoUpdateEnabledForPolicy(nextPolicy);
    } else if (hasAutoUpdateArg) {
      patch.autoUpdate = Boolean(autoUpdateArg);
      patch.policy = Boolean(autoUpdateArg) ? "auto_hot_notify_restart" : "notify_only";
    }
    if (hasNotifyArg) {
      patch.notifyAgentOnUpdate = Boolean(notifyAgentOnUpdateArg);
    }
    writeUpdatePreferences({ artifactDir, ...patch });
  }

  const prefs = readUpdatePreferences({ artifactDir });

  if (resolvedAction === "configure") {
    const unified = getUnifiedUpdateStatus({ config, agentHub });
    return {
      ok: true,
      action: "configure",
      configured: true,
      state: unified.state,
      policy: unified.policy,
      autoUpdate: unified.autoUpdate,
      notifyAgentOnUpdate: unified.notifyAgentOnUpdate,
      lastNotifiedVersion: unified.lastNotifiedVersion,
      activeTaskCount: unified.activeTaskCount,
      justUpdated: unified.justUpdated,
      mode: "standalone",
      liveHotSwapSupported: false,
      ...(mcpRuntime ? { mcpRuntime } : {}),
      updateInfo: unified.updateInfo,
      upgradeInfo: unified.updateInfo,
      message: `已持久化更新策略：policy=${unified.policy}, notifyAgentOnUpdate=${unified.notifyAgentOnUpdate}。`,
    };
  }

  if (resolvedAction === "status") {
    const unified = getUnifiedUpdateStatus({ config, agentHub });
    return {
      ok: true,
      action: "status",
      ...(hasAutoUpdateArg || hasPolicyArg || hasNotifyArg ? { configured: true } : {}),
      mode: "standalone",
      liveHotSwapSupported: false,
      ...unified.updateInfo,
      ...unified,
      ...(mcpRuntime ? { mcpRuntime } : {}),
      updateInfo: unified.updateInfo,
      upgradeInfo: unified.updateInfo,
    };
  }

  if (resolvedAction === "reload") {
    let configReloaded = false;
    if (typeof config?.reload === "function") {
      configReloaded = Boolean(config.reload({ force: true }));
    }
    invalidateDiscoveryCache();
    const warnings = [];
    let skillsRefreshed = false;
    if (typeof onMeshRefresh === "function") {
      try {
        skillsRefreshed = Boolean(await onMeshRefresh());
      } catch (err) {
        warnings.push(`onMeshRefresh failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    let notifiedSessions = 0;
    if (typeof onToolsChanged === "function") {
      try {
        notifiedSessions = Number(onToolsChanged({ reason: "standalone_reload" }) || 0);
      } catch (err) {
        warnings.push(`onToolsChanged failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const unified = getUnifiedUpdateStatus({ config, agentHub });
    return {
      ok: true,
      action: "reload",
      reloading: false,
      configReloaded,
      skillsRefreshed,
      notifiedSessions,
      ...(warnings.length > 0 ? { warnings } : {}),
      liveRestartSupported: false,
      mode: "standalone",
      state: unified.state,
      policy: unified.policy,
      notifyAgentOnUpdate: unified.notifyAgentOnUpdate,
      lastNotifiedVersion: unified.lastNotifiedVersion,
      activeTaskCount: unified.activeTaskCount,
      ...(mcpRuntime ? { mcpRuntime } : {}),
      updateInfo: unified.updateInfo,
      upgradeInfo: unified.updateInfo,
      message:
        "独立命令行/Server 模式下无法由父进程原地拉起新子进程；已完成配置热加载、技能文件刷新与工具变更通知广播（若修改了 JS 源码需重启独立进程生效）。",
    };
  }

  if (prefs.policy === "disabled" && !force) {
    const unified = getUnifiedUpdateStatus({ config, agentHub });
    return {
      ok: resolvedAction === "check",
      action: resolvedAction,
      ...(resolvedAction === "apply" ? { updated: false } : {}),
      blocked: true,
      requiresForce: true,
      reason: "updates_disabled",
      mode: "standalone",
      ...unified.updateInfo,
      ...unified,
      ...(mcpRuntime ? { mcpRuntime } : {}),
      updateInfo: unified.updateInfo,
      upgradeInfo: unified.updateInfo,
      message:
        "当前更新策略为 disabled（已关闭自动检查、下载与提醒）。如需恢复请先切换 policy，或传入 force=true 强制执行。",
    };
  }

  const remote = await checkRemoteVersion(resolvedVersion, {
    uiLanguage,
    platform: state.platform || process.platform,
    autoUpdate: prefs.autoUpdate,
    policy: prefs.policy,
  });
  if (artifactDir && remote.ok) {
    writeCachedUpdateState(artifactDir, {
      ...remote,
      policy: prefs.policy,
      autoUpdate: prefs.autoUpdate,
      notifyAgentOnUpdate: prefs.notifyAgentOnUpdate,
    });
  }
  const upgradeInfo = normalizeUpgradeInfo(remote, {
    currentVersion: resolvedVersion,
    uiLanguage,
    autoUpdate: prefs.autoUpdate,
    policy: prefs.policy,
    artifactDir,
    agentHub,
  });

  if (resolvedAction === "check") {
    return {
      ...upgradeInfo,
      ok: remote.ok,
      action: "check",
      ...(hasAutoUpdateArg || hasPolicyArg || hasNotifyArg ? { configured: true } : {}),
      mode: "standalone",
      liveHotSwapSupported: false,
      ...(mcpRuntime ? { mcpRuntime } : {}),
      updateInfo: upgradeInfo,
      upgradeInfo,
      ...(remote.error ? { error: remote.error } : {}),
    };
  }

  if (!remote.ok) {
    return {
      ...upgradeInfo,
      ok: false,
      action: "apply",
      updated: false,
      mode: "standalone",
      ...(mcpRuntime ? { mcpRuntime } : {}),
      updateInfo: upgradeInfo,
      upgradeInfo,
      error: remote.error,
    };
  }

  if (!remote.hasUpdate && !force) {
    return {
      ok: true,
      action: "apply",
      updated: false,
      alreadyLatest: true,
      mode: "standalone",
      ...upgradeInfo,
      ...(mcpRuntime ? { mcpRuntime } : {}),
      updateInfo: upgradeInfo,
      upgradeInfo,
    };
  }

  if (mcpRuntime?.reloadRequired && !force) {
    return {
      ok: false,
      action: "apply",
      updated: false,
      blocked: true,
      requiresForce: true,
      reason: "local_code_modified_reload_required",
      mode: "standalone",
      ...upgradeInfo,
      mcpRuntime,
      updateInfo: upgradeInfo,
      upgradeInfo,
      message:
        "检测到磁盘 src/ 存在未重载的本地代码改动（reloadRequired=true）。为防止覆盖本地改动，已拦截升级；如需强制继续请传入 force=true。",
    };
  }

  if (!prefs.autoUpdate && !force) {
    return {
      ok: false,
      action: "apply",
      updated: false,
      blocked: true,
      requiresForce: true,
      reason: "auto_update_disabled",
      mode: "standalone",
      ...upgradeInfo,
      ...(mcpRuntime ? { mcpRuntime } : {}),
      updateInfo: upgradeInfo,
      upgradeInfo,
      message:
        "当前已禁用自动更新（autoUpdate=false）。如确需应用更新，请传入 force=true 调用 action='apply'。",
    };
  }

  return {
    ok: false,
    action: "apply",
    updated: false,
    updateMode: "full",
    mode: "standalone_or_legacy_supervisor",
    upgradeCommand: "npm install -g localmcp-cli@latest",
    ...upgradeInfo,
    ...(mcpRuntime ? { mcpRuntime } : {}),
    updateInfo: upgradeInfo,
    upgradeInfo,
    message:
      "当前运行在独立 CLI/Server 模式下：桌面端已统一采用全量包 + SHA-256 校验更新，请运行 npm install -g localmcp-cli@latest 更新 CLI，或从 releasePage 下载安装最新完整桌面客户端。",
  };
}
