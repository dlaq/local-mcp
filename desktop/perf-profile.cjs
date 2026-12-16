"use strict";

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const GPU_CRASH_WINDOW_MS = 10 * 60 * 1000;
const GPU_CRASH_FALLBACK_THRESHOLD = 2;
const GPU_FALLBACK_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const LOW_SPEC_MAX_CPU_CORES = 4;
const LOW_SPEC_MAX_MEM_GB = 8.5;

const DISABLED_CHROMIUM_FEATURES = [
  "CalculateNativeWinOcclusion",
  "SpareRendererForSitePerProcess",
  "BackForwardCache",
  "MediaRouter",
  "OptimizationHints",
  "Translate",
  "AutofillServerCommunication",
  "HeavyAdIntervention",
  "InterestFeedContentSuggestions",
  "AudioServiceOutOfProcess",
  "WebGPU",
].join(",");

function normalizeLiteUiMode(raw) {
  if (raw === true) return "on";
  if (raw === false) return "off";
  const str = String(raw || "auto").trim().toLowerCase();
  if (str === "on" || str === "off" || str === "auto") return str;
  return "auto";
}

function normalizeWindowBounds(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const width = Math.round(Number(raw.width));
  const height = Math.round(Number(raw.height));
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width < 800 || height < 500 || width > 7680 || height > 4320) return null;
  const x = Number.isFinite(Number(raw.x)) ? Math.round(Number(raw.x)) : null;
  const y = Number.isFinite(Number(raw.y)) ? Math.round(Number(raw.y)) : null;
  if (x === null || y === null) {
    return { width, height };
  }
  if (x < -7680 || x > 7680 || y < -4320 || y > 4320) {
    return { width, height };
  }
  return { x, y, width, height };
}

function computeAdaptiveZoomFactor(contentWidth, contentHeight) {
  const w = Number(contentWidth) || 0;
  const h = Number(contentHeight) || 0;
  if (w < 2360 || h < 1280) return 1;
  const raw = Math.min(w / 2400, h / 1300);
  const quantized = Math.round(raw * 20) / 20;
  return Math.max(1, Math.min(1.15, Number(quantized.toFixed(2))));
}

function getGpuFallbackStatePath(userDataDir) {
  if (!userDataDir) return "";
  return path.join(userDataDir, "gpu-fallback-state.json");
}

function readGpuFallbackState(statePath, nowMs = Date.now()) {
  const empty = { crashes: [], fallbackActive: false, updatedAt: 0, reason: "" };
  if (!statePath) return empty;
  try {
    if (!fs.existsSync(statePath)) return empty;
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!raw || typeof raw !== "object") return empty;
    const crashes = Array.isArray(raw.crashes)
      ? raw.crashes.map((n) => Number(n)).filter((n) => Number.isFinite(n) && nowMs - n <= GPU_CRASH_WINDOW_MS)
      : [];
    const updatedAt = Number(raw.updatedAt) || 0;
    const expired = Boolean(raw.fallbackActive) && updatedAt > 0 && nowMs - updatedAt > GPU_FALLBACK_EXPIRY_MS;
    const fallbackActive = !expired && Boolean(raw.fallbackActive || crashes.length >= GPU_CRASH_FALLBACK_THRESHOLD);
    return {
      crashes,
      fallbackActive,
      updatedAt,
      reason: fallbackActive ? String(raw.reason || "gpu_crash_loop") : "",
    };
  } catch {
    return empty;
  }
}

function writeGpuFallbackStateAtomic(statePath, stateObj) {
  if (!statePath) return;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(stateObj, null, 2), "utf8");
    fs.renameSync(tmpPath, statePath);
  } catch {}
}

function recordGpuCrash(statePath, details = {}, nowMs = Date.now()) {
  const prev = readGpuFallbackState(statePath, nowMs);
  const crashes = [...prev.crashes, nowMs].filter((ts) => nowMs - ts <= GPU_CRASH_WINDOW_MS);
  const fallbackActive = prev.fallbackActive || crashes.length >= GPU_CRASH_FALLBACK_THRESHOLD;
  const reason = String(details?.reason || prev.reason || "crashed");
  const next = {
    crashes,
    fallbackActive,
    updatedAt: nowMs,
    reason,
  };
  writeGpuFallbackStateAtomic(statePath, next);
  return next;
}

function clearGpuCrashState(statePath) {
  if (!statePath) return;
  try {
    if (fs.existsSync(statePath)) {
      fs.rmSync(statePath, { force: true });
    }
  } catch {}
}

function isSoftwareCompositingStatus(gpuFeatureStatus) {
  if (!gpuFeatureStatus || typeof gpuFeatureStatus !== "object") return false;
  const comp = String(gpuFeatureStatus.gpu_compositing || "").toLowerCase();
  return comp === "disabled_software" || comp === "disabled_off" || comp === "unavailable_software";
}

function detectHardwareProfile({
  cpus,
  totalmem,
  env = process.env,
  platform = process.platform,
  gpuFallbackActive = false,
  gpuFeatureStatus = null,
} = {}) {
  const cpuCores =
    typeof cpus === "number"
      ? Math.max(1, Math.floor(cpus))
      : Array.isArray(cpus)
      ? Math.max(1, cpus.length)
      : Math.max(1, (os.cpus() || []).length || 1);
  const rawBytes = typeof totalmem === "number" ? totalmem : os.totalmem();
  const totalMemGb = Number((Math.max(0, Number(rawBytes) || 0) / (1024 ** 3)).toFixed(1));
  const sessionName = String(env?.SESSIONNAME || "").trim();
  const isRdp = platform === "win32" && /^rdp/i.test(sessionName);
  const softwareFallback = Boolean(gpuFallbackActive || isSoftwareCompositingStatus(gpuFeatureStatus));

  const reasons = [];
  if (cpuCores <= LOW_SPEC_MAX_CPU_CORES) reasons.push("low_cpu");
  if (totalMemGb > 0 && totalMemGb <= LOW_SPEC_MAX_MEM_GB) reasons.push("low_mem");
  if (isRdp) reasons.push("rdp");
  if (softwareFallback) reasons.push("gpu_fallback");

  return {
    cpuCores,
    totalMemGb,
    isRdp,
    gpuFallbackActive: softwareFallback,
    hardwareAccelerated: !softwareFallback,
    reasons,
    autoLiteRecommended: reasons.length > 0,
  };
}

function resolveEffectiveLiteMode(modePref, hardwareProfile) {
  const mode = normalizeLiteUiMode(modePref);
  if (mode === "on") return true;
  if (mode === "off") return false;
  return Boolean(hardwareProfile?.autoLiteRecommended);
}

function shouldDisableDirectComposition({ platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32") return false;
  return String(env?.LOCAL_MCP_ENABLE_DIRECT_COMPOSITION || "").trim() !== "1";
}

function applyChromiumStartupSwitches(
  app,
  { userDataDir = "", env = process.env, platform = process.platform } = {}
) {
  const gpuStatePath = getGpuFallbackStatePath(userDataDir);
  const forcedSoftware = String(env?.LOCAL_MCP_DISABLE_GPU || "").trim() === "1";
  const persisted = readGpuFallbackState(gpuStatePath);
  const gpuFallbackActive = forcedSoftware || Boolean(persisted.fallbackActive);
  const gpuFallbackReason = forcedSoftware ? "env_override" : persisted.reason || "";
  const directCompositionDisabled = shouldDisableDirectComposition({ platform, env });

  if (gpuFallbackActive) {
    app.disableHardwareAcceleration();
  }

  try {
    app.commandLine.appendSwitch("disable-features", DISABLED_CHROMIUM_FEATURES);
    app.commandLine.appendSwitch("disk-cache-size", String(16 * 1024 * 1024));
    app.commandLine.appendSwitch("media-cache-size", String(4 * 1024 * 1024));
    app.commandLine.appendSwitch("disable-spell-checking");
    app.commandLine.appendSwitch("disable-webgl");
    app.commandLine.appendSwitch("disable-webgl2");
    app.commandLine.appendSwitch("disable-3d-apis");
    app.commandLine.appendSwitch("disable-accelerated-video-decode");
    app.commandLine.appendSwitch("disable-accelerated-video-encode");
    app.commandLine.appendSwitch("disable-gpu-memory-buffer-video-frames");
    if (!gpuFallbackActive) {
      app.commandLine.appendSwitch("enable-gpu-rasterization");
    }
    if (directCompositionDisabled) {
      app.commandLine.appendSwitch("disable-direct-composition");
    }
    app.commandLine.appendSwitch("js-flags", "--max-old-space-size=256");
  } catch {}

  const hardwareProfile = detectHardwareProfile({
    env,
    platform,
    gpuFallbackActive,
  });

  return {
    gpuStatePath,
    gpuFallbackActive,
    gpuFallbackReason,
    directCompositionDisabled,
    hardwareProfile,
  };
}

function trimWindowsProcessWorkingSets(pids = []) {
  if (process.platform !== "win32") return Promise.resolve(false);
  const cleanPids = Array.from(
    new Set(pids.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0))
  );
  if (cleanPids.length === 0) return Promise.resolve(false);

  const script = [
    "$sig = '[DllImport(\"kernel32.dll\")] public static extern bool SetProcessWorkingSetSize(IntPtr h, IntPtr min, IntPtr max);'",
    "$k32 = Add-Type -MemberDefinition $sig -Name 'LocalMcpMemTrim' -Namespace 'Win32' -PassThru",
    `foreach ($id in @(${cleanPids.join(",")})) {`,
    "  try { $p = [System.Diagnostics.Process]::GetProcessById($id); [void]$k32::SetProcessWorkingSetSize($p.Handle, [IntPtr](-1), [IntPtr](-1)) } catch {}",
    "}",
  ].join("\n");

  return new Promise((resolve) => {
    const child = execFile(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 5000 },
      (err) => resolve(!err)
    );
    child.unref?.();
  });
}

async function reclaimMemoryAfterWindowClosed({
  app,
  session,
  backendPid = 0,
  trimWorkingSet = process.platform === "win32",
} = {}) {
  try {
    const defSession = session?.defaultSession;
    if (defSession) {
      await Promise.allSettled([
        typeof defSession.clearCodeCaches === "function" ? defSession.clearCodeCaches({}) : Promise.resolve(),
        typeof defSession.clearCache === "function" ? defSession.clearCache() : Promise.resolve(),
        typeof defSession.closeAllConnections === "function" ? defSession.closeAllConnections() : Promise.resolve(),
      ]);
      try {
        defSession.flushStorageData?.();
      } catch {}
    }
  } catch {}

  try {
    if (typeof global.gc === "function") {
      global.gc();
    }
  } catch {}

  if (trimWorkingSet && process.platform === "win32") {
    const pids = [process.pid];
    try {
      const metrics = typeof app?.getAppMetrics === "function" ? app.getAppMetrics() : [];
      for (const m of metrics) {
        if (m && Number.isInteger(m.pid) && m.pid > 0) {
          pids.push(m.pid);
        }
      }
    } catch {}
    if (Number.isInteger(backendPid) && backendPid > 0) {
      pids.push(backendPid);
    }
    await trimWindowsProcessWorkingSets(pids).catch(() => {});
  }
}

module.exports = {
  DISABLED_CHROMIUM_FEATURES,
  GPU_CRASH_FALLBACK_THRESHOLD,
  GPU_CRASH_WINDOW_MS,
  GPU_FALLBACK_EXPIRY_MS,
  LOW_SPEC_MAX_CPU_CORES,
  LOW_SPEC_MAX_MEM_GB,
  applyChromiumStartupSwitches,
  clearGpuCrashState,
  computeAdaptiveZoomFactor,
  detectHardwareProfile,
  getGpuFallbackStatePath,
  isSoftwareCompositingStatus,
  normalizeLiteUiMode,
  normalizeWindowBounds,
  readGpuFallbackState,
  reclaimMemoryAfterWindowClosed,
  recordGpuCrash,
  resolveEffectiveLiteMode,
  shouldDisableDirectComposition,
  trimWindowsProcessWorkingSets,
};
