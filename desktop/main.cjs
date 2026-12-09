"use strict";

const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  Tray,
} = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  activateStagedHotPatch,
  cleanupLegacyNsisUserInstall,
  cleanupLegacyProgramFilesInstall,
  consumeReconnectMarker,
  ejectMountedLocalMcpDmgs,
  isRunningFromMacDmgVolume,
  isSafeIdleWindow,
  launchLinuxSilentInstaller,
  launchLinuxUninstallScript,
  launchMacDmgMoveToApplications,
  launchMacSilentInstaller,
  launchMacUninstallScript,
  launchWindowsSilentInstaller,
  launchWindowsUninstallScript,
  resolveLinuxAppImagePath,
  resolveMacAppBundlePath,
  resolveMacDmgVolumePath,
  tryBootHotOverride,
  writeReconnectMarker,
} = require("./hot-updater.cjs");

if (tryBootHotOverride(__dirname)) {
  return;
}

const { createAppIconPng, createMacTrayIconPng } = require("./icon-gen.cjs");
const { migrateLegacyUserData } = require("./migration.cjs");
const { RuntimeManager } = require("./runtime-manager.cjs");

const APP_DISPLAY_NAME = "本地智控";
const APP_WINDOW_TITLE = "本地智控 · LocalMCP";
const APP_DIR = path.resolve(__dirname, "..");
const EXE_DIR = path.dirname(process.execPath);
const IS_PORTABLE_MODE = fs.existsSync(path.join(EXE_DIR, "portable.flag"));
const IS_DEV_REPO = fs.existsSync(path.join(APP_DIR, ".git")) && !IS_PORTABLE_MODE;
const IS_SILENT_LAUNCH = process.argv.includes("--silent");
const IS_SMOKE_TEST = process.argv.includes("--smoke-test");
const IS_HOT_RELAUNCH = process.argv.includes("--hot-relaunch");
const IS_RECONNECT_ONCE = process.argv.includes("--reconnect-once");

function shouldDisableLinuxSandbox() {
  if (process.platform !== "linux") return false;
  if (process.env.LOCAL_MCP_FORCE_SANDBOX === "1") return false;
  if (process.env.LOCAL_MCP_NO_SANDBOX === "1" || process.env.APPIMAGE) return true;
  try {
    const restricted = fs.readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim();
    if (restricted === "1") {
      const sandboxBin = path.join(path.dirname(process.execPath), "chrome-sandbox");
      try {
        const st = fs.statSync(sandboxBin);
        const hasSuidRoot = st.uid === 0 && (st.mode & 0o4000) !== 0;
        if (!hasSuidRoot) return true;
      } catch {
        return true;
      }
    }
  } catch {}
  return false;
}

// Fix userData to a pure-ASCII, space-free directory (%APPDATA%\local-mcp / ~/Library/Application Support/local-mcp / ~/.config/local-mcp).
if (shouldDisableLinuxSandbox()) {
  app.commandLine.appendSwitch("no-sandbox");
}
app.disableHardwareAcceleration();
app.setName(APP_DISPLAY_NAME);
if (process.platform === "linux" && typeof app.setDesktopName === "function") {
  app.setDesktopName("local-mcp.desktop");
}
const FIXED_USER_DATA_DIR = path.join(app.getPath("appData"), "local-mcp");
app.setPath("userData", FIXED_USER_DATA_DIR);
if (process.platform === "win32") {
  app.setAppUserModelId("dev.localmcp.desktop");
}

function resolveRuntimePaths() {
  let migrationResult = null;
  if (!IS_PORTABLE_MODE && !IS_DEV_REPO) {
    try {
      migrationResult = migrateLegacyUserData({
        appDataDir: app.getPath("appData"),
        targetDataDir: FIXED_USER_DATA_DIR,
      });
    } catch {
      migrationResult = null;
    }
  }

  const dataDir = IS_PORTABLE_MODE
    ? path.join(EXE_DIR, "data")
    : IS_DEV_REPO
    ? APP_DIR
    : FIXED_USER_DATA_DIR;
  const binCandidates = [
    process.resourcesPath ? path.join(process.resourcesPath, "bin") : "",
    path.join(EXE_DIR, "resources", "bin"),
    path.join(APP_DIR, "bin"),
  ];
  const binDir = binCandidates.find((d) => d && fs.existsSync(d)) || "";
  return {
    appDir: APP_DIR,
    dataDir,
    binDir,
    isBundled: !IS_DEV_REPO,
    mode: IS_PORTABLE_MODE ? "portable" : IS_DEV_REPO ? "dev" : "installed",
    migrationResult,
  };
}

let activeRuntimeForErrors = null;
process.on("uncaughtException", (err) => {
  const code = err && err.code ? String(err.code) : "";
  const msg = err && err.message ? String(err.message) : String(err);
  if (msg === "aborted" || code === "ECONNRESET" || code === "EPIPE") {
    return;
  }
  activeRuntimeForErrors?.writeAppLog("error", `uncaughtException: ${err?.stack || msg}`);
});
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
  if (msg === "aborted" || msg.includes("AbortError")) {
    return;
  }
  activeRuntimeForErrors?.writeAppLog("error", `unhandledRejection: ${msg}`);
});

let gotSingleInstanceLock = IS_SMOKE_TEST ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock && IS_HOT_RELAUNCH) {
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 20 && !gotSingleInstanceLock; i += 1) {
    Atomics.wait(waitBuf, 0, 0, 150);
    gotSingleInstanceLock = app.requestSingleInstanceLock();
  }
}
if (!gotSingleInstanceLock) {
  app.quit();
}

class McpDesktopApplication {
  constructor() {
    this.win = null;
    this.tray = null;
    this.quitting = false;
    this.disposedDone = false;
    this.startedAtMs = Date.now();
    this.updatePollTimer = null;
    this.idleUpdateTimer = null;
    this.overrideRendererIndex = "";
    this.lastTrayLevel = "";
    this.rendererWatcher = null;
    this.uiCopyMod = null;
    this.cfAuthOverlayWin = null;
    this.cfAuthOverlayKey = "";
    this.macDmgPromptShown = false;
    const paths = resolveRuntimePaths();
    this.runtimePaths = paths;
    this.runtime = new RuntimeManager(paths.appDir, {
      bundledAppDir: process.env.LOCAL_MCP_BUNDLED_APP_DIR || paths.appDir,
      dataDir: paths.dataDir,
      binDir: paths.binDir,
      isBundled: paths.isBundled,
      mode: paths.mode,
    });
    activeRuntimeForErrors = this.runtime;
    if (paths.migrationResult?.migrated) {
      this.runtime.writeAppLog(
        "info",
        `已从旧版目录安全复制迁移配置 (${paths.migrationResult.copiedItems.length} 项): ${paths.migrationResult.sourceDir}`
      );
    }

    this.appIcon = nativeImage.createFromBuffer(createAppIconPng(64, null));
    const makeTrayIcon = (level) => {
      if (process.platform === "darwin") {
        const img = nativeImage.createFromBuffer(createMacTrayIconPng(36, level), {
          width: 18,
          height: 18,
          scaleFactor: 2,
        });
        img.setTemplateImage(true);
        return img;
      }
      return nativeImage.createFromBuffer(createAppIconPng(32, level));
    };
    this.trayIcons = {
      healthy: makeTrayIcon("healthy"),
      partial: makeTrayIcon("partial"),
      error: makeTrayIcon("error"),
      stopped: makeTrayIcon("stopped"),
    };
  }

  isEffectiveDark() {
    const mode = this.runtime.settings?.theme || "auto";
    if (mode === "dark") return true;
    if (mode === "light") return false;
    return nativeTheme.shouldUseDarkColors;
  }

  getOverlayColors() {
    const dark = this.isEffectiveDark();
    return dark
      ? { color: "#151412", symbolColor: "#9e988e", height: 40 }
      : { color: "#ffffff", symbolColor: "#666159", height: 40 };
  }

  syncWindowOverlayTheme() {}

  async bootstrap() {
    Menu.setApplicationMenu(null);
    try {
      this.uiCopyMod = await import("../src/ui/copy.js");
    } catch {}
    this.registerIpcHandlers();
    this.bindRuntimeEvents();
    const silent = IS_SILENT_LAUNCH || Boolean(this.runtime.settings.silentStartup);
    const lightweight = this.runtime.settings.lightweightModeOnClose !== false;
    if (!silent || IS_SMOKE_TEST || !lightweight) {
      this.createMainWindow({ forceShow: false });
    } else if (process.platform === "darwin") {
      app.dock?.hide();
    }
    this.createTray();
    if (IS_DEV_REPO) {
      this.watchRendererFiles();
    }
    await this.runtime.initialize();
    this.updateTray(this.runtime.getSnapshot());
    if (!IS_SMOKE_TEST) {
      if (this.runtimePaths.mode === "installed") {
        if (this.runtime.settings.launchAtStartup) {
          this.applyAutoLaunchSetting(true, this.runtime.settings.silentStartup);
        }
        try {
          cleanupLegacyProgramFilesInstall({
            execPath: process.execPath,
            dataDir: this.runtimePaths.dataDir,
          });
          cleanupLegacyNsisUserInstall({
            execPath: process.execPath,
            dataDir: this.runtimePaths.dataDir,
          });
        } catch {}
      }
      if (process.platform === "darwin") {
        const ejectTimer = setTimeout(() => {
          try {
            ejectMountedLocalMcpDmgs();
          } catch {}
        }, 1500);
        ejectTimer.unref?.();
        if (isRunningFromMacDmgVolume()) {
          const dmgPromptTimer = setTimeout(() => {
            void this.promptMoveFromMacDmg();
          }, 600);
          dmgPromptTimer.unref?.();
        }
      }
      const shouldReconnect = IS_RECONNECT_ONCE || consumeReconnectMarker(this.runtimePaths.dataDir);
      if (this.runtime.settings.autoConnect || shouldReconnect) {
        void this.runtime.startSession();
      }
      const pollAndStage = async () => {
        if (this.quitting || this.runtime.settings.autoUpdate === false) return;
        try {
          const info = await this.runtime.checkForUpdates({ silent: true });
          if (info?.hasUpdate && this.runtime.settings.autoUpdate !== false && !info.readyToApply) {
            await this.runtime.stageHotUpdateIfCompatible({ silent: true });
          }
        } catch {}
      };
      setTimeout(() => {
        void pollAndStage();
      }, 4000);
      this.updatePollTimer = setInterval(() => {
        void pollAndStage();
      }, 90 * 60 * 1000);
      this.updatePollTimer.unref?.();

      this.idleUpdateTimer = setInterval(() => {
        if (this.quitting || this.runtime.settings.autoUpdate === false) return;
        if (!this.runtime.updateInfo?.readyToApply) return;
        const isWindowActive = Boolean(
          this.win && !this.win.isDestroyed() && this.win.isVisible() && this.win.isFocused()
        );
        const check = isSafeIdleWindow({
          dataDir: this.runtimePaths.dataDir,
          startedAtMs: this.startedAtMs,
          isWindowActive,
        });
        if (check.safe) {
          const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
          this.runtime.writeAppLog(
            "info",
            `Auto-applying staged hot-update v${this.runtime.updateInfo.latestVersion} during idle window`
          );
          void this.applyOrRelaunchHotUpdate({ forceSilent: !wasVisible });
        }
      }, 3 * 60 * 1000);
      this.idleUpdateTimer.unref?.();
    }

    nativeTheme.on("updated", () => {
      this.syncWindowOverlayTheme();
    });

    if (IS_SMOKE_TEST) {
      setTimeout(async () => {
        const snap = this.runtime.getSnapshot();
        process.stdout.write(
            `MCP_DESKTOP_SMOKE_OK:${JSON.stringify({
              phase: snap.phase,
              hasTray: Boolean(this.tray),
              hasWindow: Boolean(this.win && !this.win.isDestroyed()),
              mode: this.runtimePaths.mode,
              dataDir: this.runtimePaths.dataDir,
              hasBundledSsh: fs.existsSync(this.runtime.resolveSshBinary()),
              hasBundledCloudflared: fs.existsSync(this.runtime.resolveCloudflaredBinary()),
            })}\n`
        );
        this.quitting = true;
        this.disposedDone = true;
        this.closeCfAuthOverlay();
        this.rendererWatcher?.close?.();
        await this.runtime.dispose();
        app.exit(0);
      }, 900);
    }
  }

  async promptMoveFromMacDmg() {
    if (this.macDmgPromptShown || this.quitting || IS_SMOKE_TEST) return;
    if (!isRunningFromMacDmgVolume()) return;
    this.macDmgPromptShown = true;
    const copy = this.getTrayCopy(this.runtime.getSnapshot());
    const p = copy?.desktop?.dmgPrompt || {
      title: "本地智控 · 磁盘映像运行提示",
      message: "当前正在只读 DMG 磁盘映像内运行",
      detail:
        "直接从 DMG 磁盘运行会导致桌面残留挂载磁盘，且无法保存自动更新。是否一键移入「应用程序」文件夹、清除隔离标记并推出磁盘？",
      confirmBtn: "一键移入应用程序并推出磁盘",
      cancelBtn: "暂不",
    };
    const parentWin = this.win && !this.win.isDestroyed() ? this.win : undefined;
    try {
      const result = await dialog.showMessageBox(parentWin, {
        type: "info",
        title: p.title,
        message: p.message,
        detail: p.detail,
        buttons: [p.confirmBtn, p.cancelBtn],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (result.response !== 0) return;
      const currentAppPath = resolveMacAppBundlePath(process.execPath);
      const volumePath = resolveMacDmgVolumePath(process.execPath);
      if (!currentAppPath) return;
      launchMacDmgMoveToApplications({
        currentAppPath,
        volumePath,
        targetAppPath: "/Applications/LocalMCP.app",
        currentPid: process.pid,
      });
      setTimeout(() => {
        this.quitting = true;
        app.quit();
      }, 250);
    } catch (err) {
      this.runtime.writeAppLog("error", `DMG move prompt failed: ${err?.message || err}`);
    }
  }

  buildCfAuthOverlayHtml({ dark, copy }) {
    const esc = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const bg = dark ? "#191815" : "#ffffff";
    const fg = dark ? "#f2efe9" : "#161513";
    const muted = dark ? "#9e988e" : "#5e5a52";
    const border = dark ? "rgba(223, 176, 83, 0.45)" : "rgba(22, 21, 19, 0.2)";
    const cancelBg = dark ? "#24221d" : "#efede7";
    const cancelFg = dark ? "#dcd6cb" : "#2f2d29";
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; user-select: none; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: ${bg};
    color: ${fg};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", sans-serif;
  }
  .shell {
    width: 100%;
    height: 100%;
    border: 1px solid ${border};
    border-top: 3px solid #dfb053;
    padding: 9px 12px 10px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    -webkit-app-region: drag;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
    font-weight: 700;
    line-height: 1.25;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #dfb053;
    flex: 0 0 auto;
  }
  .desc {
    font-size: 13px;
    line-height: 1.32;
    color: ${muted};
    margin: 2px 0 4px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    -webkit-app-region: no-drag;
  }
  button {
    border: 0;
    border-radius: 2px;
    height: 30px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    padding: 0 12px;
    font-family: inherit;
  }
  .primary {
    flex: 1 1 auto;
    background: #dfb053;
    color: #16130d;
  }
  .primary:hover { filter: brightness(1.04); }
  .cancel {
    flex: 0 0 auto;
    background: ${cancelBg};
    color: ${cancelFg};
  }
  .cancel:hover { filter: brightness(0.95); }
</style>
</head>
<body>
  <div class="shell">
    <div>
      <div class="head"><span class="dot"></span><span>${esc(copy.title)}</span></div>
      <div class="desc">${esc(copy.desc)}</div>
    </div>
    <div class="actions">
      <button type="button" class="primary" id="btn-go">${esc(copy.primaryBtn)}</button>
      <button type="button" class="cancel" id="btn-cancel">${esc(copy.cancelBtn)}</button>
    </div>
  </div>
  <script>
    document.getElementById("btn-go").addEventListener("click", function () {
      window.mcpDesktop && window.mcpDesktop.invoke("continueCloudflareAuth");
    });
    document.getElementById("btn-cancel").addEventListener("click", function () {
      window.mcpDesktop && window.mcpDesktop.invoke("cancelCloudflareAuth");
    });
  </script>
</body>
</html>`;
  }

  closeCfAuthOverlay() {
    this.cfAuthOverlayKey = "";
    const overlay = this.cfAuthOverlayWin;
    this.cfAuthOverlayWin = null;
    if (overlay && !overlay.isDestroyed()) {
      try {
        overlay.destroy();
      } catch {
        try {
          overlay.close();
        } catch {}
      }
    }
  }

  showCfAuthOverlay(authUrl, snapshot) {
    if (IS_SMOKE_TEST || this.quitting || !authUrl) return;
    const dark = this.isEffectiveDark();
    const copyRoot = this.getTrayCopy(snapshot);
    const copy = copyRoot?.desktop?.cfOverlay || {
      title: "等待 Cloudflare 域名授权…",
      desc: "若首次登录完停在了 Cloudflare 首页，点下方按钮直接进入选域名页（无需重新发起）：",
      primaryBtn: "已登录 → 继续选域名 ↗",
      cancelBtn: "取消",
    };
    const renderKey = `${dark ? "dark" : "light"}|${copy.title}|${copy.primaryBtn}`;
    const html = this.buildCfAuthOverlayHtml({ dark, copy });
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    if (this.cfAuthOverlayWin && !this.cfAuthOverlayWin.isDestroyed()) {
      if (this.cfAuthOverlayKey !== renderKey) {
        this.cfAuthOverlayKey = renderKey;
        void this.cfAuthOverlayWin.loadURL(dataUrl);
      }
      return;
    }

    const width = 390;
    const height = 124;
    let x = 40;
    let y = 40;
    try {
      const workArea = screen.getPrimaryDisplay().workArea;
      x = Math.max(workArea.x + 8, workArea.x + workArea.width - width - 16);
      y = Math.max(workArea.y + 8, workArea.y + workArea.height - height - 16);
    } catch {}

    const overlay = new BrowserWindow({
      width,
      height,
      x,
      y,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: true,
      backgroundColor: dark ? "#191815" : "#ffffff",
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    try {
      overlay.setAlwaysOnTop(true, "floating");
    } catch {}
    this.cfAuthOverlayWin = overlay;
    this.cfAuthOverlayKey = renderKey;
    overlay.once("ready-to-show", () => {
      if (!overlay.isDestroyed() && this.cfAuthOverlayWin === overlay) {
        try {
          overlay.showInactive();
        } catch {
          overlay.show();
        }
      }
    });
    overlay.on("closed", () => {
      if (this.cfAuthOverlayWin === overlay) {
        this.cfAuthOverlayWin = null;
        this.cfAuthOverlayKey = "";
      }
    });
    void overlay.loadURL(dataUrl);
  }

  resolveRendererIndex() {
    if (this.overrideRendererIndex && fs.existsSync(this.overrideRendererIndex)) {
      return this.overrideRendererIndex;
    }
    return path.join(__dirname, "renderer-dist", "index.html");
  }

  watchRendererFiles() {
    const watchDir = path.join(__dirname, "renderer-dist");
    if (!fs.existsSync(watchDir)) return;
    let reloadDebounce = null;
    try {
      this.rendererWatcher = fs.watch(watchDir, () => {
        clearTimeout(reloadDebounce);
        reloadDebounce = setTimeout(() => {
          if (this.win && !this.win.isDestroyed() && !this.quitting) {
            this.win.webContents.reloadIgnoringCache();
          }
        }, 180);
      });
    } catch {}
  }

  createMainWindow({ forceShow = false } = {}) {
    const silent = !forceShow && (IS_SILENT_LAUNCH || Boolean(this.runtime.settings.silentStartup));
    const dark = this.isEffectiveDark();
    const isMac = process.platform === "darwin";

    const win = new BrowserWindow({
      title: APP_WINDOW_TITLE,
      icon: this.appIcon,
      width: 880,
      height: 560,
      minWidth: 800,
      minHeight: 500,
      show: false,
      frame: isMac ? true : false,
      ...(isMac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 11 } } : {}),
      backgroundColor: dark ? "#111110" : "#f5f4f1",
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.overridePreloadPath && fs.existsSync(this.overridePreloadPath)
          ? this.overridePreloadPath
          : path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.win = win;

    win.once("ready-to-show", () => {
      if (this.win !== win || win.isDestroyed()) return;
      if ((forceShow || !silent) && !IS_SMOKE_TEST && !this.quitting) {
        if (process.platform === "darwin") {
          app.dock?.show();
        }
        win.show();
        win.focus();
      } else if (process.platform === "darwin" && silent) {
        app.dock?.hide();
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("https://") || url.startsWith("http://")) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    win.on("close", (event) => {
      if (this.quitting) return;
      const lightweight = this.runtime.settings.lightweightModeOnClose !== false;
      if (lightweight) {
        if (process.platform === "darwin") {
          app.dock?.hide();
        }
        return;
      }
      event.preventDefault();
      win.hide();
      if (process.platform === "darwin") {
        app.dock?.hide();
      }
    });

    win.on("closed", () => {
      if (this.win === win) {
        this.win = null;
      }
    });

    win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      if (errorCode === -3 || this.quitting || win.isDestroyed()) return;
      if (String(validatedURL || "").startsWith("data:")) return;
      this.loadRecoveryPage(win, `did-fail-load (${errorCode}): ${errorDescription || "Renderer failed to load"}`);
    });

    win.webContents.on("render-process-gone", (_event, details) => {
      if (this.quitting || win.isDestroyed()) return;
      this.loadRecoveryPage(win, `render-process-gone: ${details?.reason || "crashed"} (exitCode=${details?.exitCode ?? "?"})`);
    });

    void win.loadFile(this.resolveRendererIndex());
  }

  buildDiagnosticReport(extraError = "") {
    const lines = [
      `LocalMCP Diagnostic Report`,
      `Time: ${new Date().toISOString()}`,
      `App Version: ${this.runtime?.appVersion || "unknown"}`,
      `Platform: ${process.platform} ${process.arch} (Electron ${process.versions.electron || "?"}, Node ${process.versions.node || "?"})`,
      `Data Dir: ${this.runtimePaths?.dataDir || ""}`,
      `Settings Path: ${this.runtime?.settingsPath || ""}`,
    ];
    if (extraError) {
      lines.push("", "--- Error ---", String(extraError));
    }
    try {
      const backendLogs = this.runtime.readLogs("backend", 40);
      if (backendLogs.length > 0) {
        lines.push("", "--- Recent Backend Logs ---");
        for (const item of backendLogs.slice(-25)) {
          lines.push(`[${item.time || ""}] ${item.title || ""} ${item.detail || ""}`.trim());
        }
      }
    } catch {}
    return lines.join("\n");
  }

  buildCliRepairCommand() {
    if (process.platform === "darwin") {
      return 'curl -fSL "https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-mac-arm64.zip" -o /tmp/LocalMCP.zip && rm -rf /tmp/LocalMCP-fix && ditto -x -k /tmp/LocalMCP.zip /tmp/LocalMCP-fix && rm -rf /Applications/LocalMCP.app "/Applications/本地智控.app" && mv /tmp/LocalMCP-fix/*.app /Applications/LocalMCP.app && xattr -cr /Applications/LocalMCP.app && open -a /Applications/LocalMCP.app';
    }
    if (process.platform === "win32") {
      return '$f="$env:TEMP\\LocalMCP-latest.msi"; Invoke-WebRequest "https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-win-x64.msi" -OutFile $f; Start-Process msiexec -ArgumentList "/i `"$f`" /passive"';
    }
    if (process.platform === "linux") {
      return "curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash";
    }
    return "npx -y localmcp-cli@latest --ui";
  }

  buildRecoveryContext(reason = "") {
    const report = this.buildDiagnosticReport(reason);
    const releaseUrl = "https://github.com/dlaq/local-mcp/releases/latest";
    const cliRepairCmd = this.buildCliRepairCommand();
    const agentPrompt = [
      "LocalMCP 桌面客户端进入了崩溃恢复页，请帮我排查并修复（优先尝试在线更新或覆盖安装最新版，保留原有配置与密钥）：",
      "",
      `- Platform: ${process.platform} ${process.arch}`,
      `- Current Version: ${this.runtime.appVersion || "unknown"}`,
      `- Data Dir: ${this.runtimePaths.dataDir}`,
      `- Latest Release: ${releaseUrl}`,
      `- CLI One-Line Repair Command:`,
      `  ${cliRepairCmd}`,
      "",
      "建议动作：如果 LocalMCP MCP 工具仍在线可先调用 self_update；否则在终端执行上述单行修复命令覆盖安装最新版，或根据下方堆栈定位源码问题。",
      "",
      report,
    ].join("\n");
    return {
      report,
      agentPrompt,
      cliRepairCmd,
      releaseUrl,
      platform: process.platform,
      version: this.runtime.appVersion || "",
      dataDir: this.runtimePaths.dataDir,
    };
  }

  loadRecoveryPage(win, reason = "") {
    if (!win || win.isDestroyed()) return;
    const ctx = this.buildRecoveryContext(reason);
    const escapedReport = ctx.report
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const escapedCli = ctx.cliRepairCmd
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const payloadJson = JSON.stringify({
      releaseUrl: ctx.releaseUrl,
      cliRepairCmd: ctx.cliRepairCmd,
      agentPrompt: ctx.agentPrompt,
    }).replace(/</g, "\\u003c");
    const isMac = process.platform === "darwin";
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>LocalMCP 恢复模式</title>
<style>
  body{margin:0;background:#111110;color:#ecebe6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:${isMac ? "44px 28px 28px" : "28px"};line-height:1.5}
  .box{max-width:740px;margin:0 auto;border:1px solid #2c2a24;border-top:2px solid #dfb053;background:#181714;border-radius:3px;padding:22px}
  h1{margin:0 0 8px;font-size:18px;color:#dfb053}
  p{margin:0 0 14px;font-size:13.5px;color:#a8a498}
  .btns{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}
  button{cursor:pointer;border-radius:2px;padding:7px 13px;font-size:13px;font-weight:600;border:1px solid #3a372e;background:#24221c;color:#ecebe6}
  button:hover{border-color:#dfb053}
  button.primary{background:#dfb053;color:#16130d;border-color:#dfb053}
  .cli{margin:10px 0;padding:8px 10px;background:#0e0e0c;border:1px solid #2c2a24;border-radius:2px;font-family:Consolas,monospace;font-size:12px;color:#dfb053;word-break:break-all;user-select:all}
  textarea{width:100%;height:210px;box-sizing:border-box;background:#0e0e0c;color:#c9c5b8;border:1px solid #2c2a24;border-radius:2px;padding:10px;font-family:Consolas,monospace;font-size:12.5px;resize:vertical}
  #msg{font-size:13px;color:#dfb053;min-height:20px;margin-top:8px}
</style></head><body><div class="box">
<h1>界面加载异常 · 恢复救生艇</h1>
<p>若因版本代码异常导致白屏，优先点击「一键拉取最新修复版」在线更新；也可打开下载页、复制终端单行修复命令或发给 AI 助手自动处理。</p>
<div class="btns">
  <button class="primary" onclick="doRepairUpdate()">一键拉取最新修复版</button>
  <button onclick="doCopyAgent()">复制给 AI 助手（解锁/自动修复）</button>
  <button onclick="doOpenRelease()">打开最新下载页</button>
  <button onclick="doReload()">重新加载界面</button>
</div>
<div class="btns">
  <button onclick="doCopyCli()">复制终端命令</button>
  <button onclick="doReset()">重置默认配置</button>
  <button onclick="doOpenDir()">打开配置目录</button>
</div>
<details style="margin:10px 0;"><summary style="cursor:pointer;font-size:12.5px;color:#a8a498;">查看终端一键重装命令</summary><div class="cli" title="终端单行覆盖安装最新修复版">${escapedCli}</div></details>
<textarea id="log" readonly>${escapedReport}</textarea>
<div id="msg"></div>
<script>
const api = window.mcpDesktop;
const RECOVERY = ${payloadJson};
function tip(t){ document.getElementById('msg').textContent = t; }
async function copyStr(txt, okTip){
  try { if (api) await api.invoke('copyText', { text: txt }); else await navigator.clipboard.writeText(txt); tip(okTip); } catch(e){ tip('复制失败：' + e); }
}
function doCopyCli(){ return copyStr(RECOVERY.cliRepairCmd, '已复制终端一键重装命令，粘贴到终端回车即可覆盖升级'); }
function doCopyAgent(){ return copyStr(RECOVERY.agentPrompt, '已复制 AI 诊断修复包，直接发给 Codex / Claude / Antigravity 即可'); }
async function doOpenRelease(){
  try { if (api) await api.invoke('openExternalUrl', { url: RECOVERY.releaseUrl }); else window.open(RECOVERY.releaseUrl, '_blank'); } catch(e){ tip('打开失败：' + e); }
}
async function doRepairUpdate(){
  tip('正在检查并拉取最新修复版...');
  try {
    const res = await api.invoke('repairViaUpdate');
    if (res && res.upToDate) tip('当前已是最新版本，请尝试点击「打开最新下载页」或执行上方终端命令覆盖安装。');
    else tip('已拉取修复版，正在自动应用并重启...');
  } catch(e){ tip('在线修复失败：' + (e && e.message ? e.message : e) + '，请尝试打开下载页或终端命令'); }
}
async function doReload(){
  try { if (api) await api.invoke('reloadMainWindow'); else location.reload(); } catch(e){ tip('重载失败：' + e); }
}
async function doReset(){
  try { if (api) { await api.invoke('resetSettingsToDefaults', { reload: true }); tip('已重置默认配置，正在重新加载...'); } } catch(e){ tip('重置失败：' + e); }
}
async function doOpenDir(){
  try { if (api) await api.invoke('openDataDir'); } catch(e){ tip('打开失败：' + e); }
}
</script></div></body></html>`;
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    if (!win.isVisible() && !IS_SMOKE_TEST) {
      win.show();
    }
  }

  showMainWindow() {
    if (this.quitting) return;
    if (!this.win || this.win.isDestroyed()) {
      this.createMainWindow({ forceShow: true });
      return;
    }
    if (process.platform === "darwin") {
      app.dock?.show();
    }
    if (this.win.isMinimized()) {
      this.win.restore();
    }
    this.win.show();
    this.win.focus();
  }

  createTray() {
    const snap = this.runtime.getSnapshot();
    const icon = this.trayIcons[snap.trayLevel] || this.trayIcons.stopped;
    this.tray = new Tray(icon);
    this.tray.setToolTip(APP_WINDOW_TITLE);
    this.tray.on("click", () => this.showMainWindow());
    this.tray.on("double-click", () => this.showMainWindow());
    this.rebuildTrayMenu(snap);
  }

  getTrayCopy(snapshot) {
    const pref = snapshot?.settings?.language || this.runtime.settings?.language || "auto";
    const sysLocale = (() => {
      try {
        return app.getLocale();
      } catch {
        return "zh";
      }
    })();
    if (this.uiCopyMod?.getUiCopy) {
      return this.uiCopyMod.getUiCopy(pref, sysLocale);
    }
    return null;
  }

  updateTray(snapshot) {
    if (!this.tray) return;
    const level = snapshot.trayLevel || "stopped";
    if (level !== this.lastTrayLevel) {
      this.tray.setImage(this.trayIcons[level] || this.trayIcons.stopped);
      this.lastTrayLevel = level;
    }
    const copy = this.getTrayCopy(snapshot);
    const t = copy?.desktop?.tray || {
      idle: "未连接",
      connecting: "正在建立隧道",
      connected: "已连接",
      disconnecting: "正在断开",
      error: "连接未成功",
    };
    const appTitle = copy?.brand?.name || APP_DISPLAY_NAME;
    this.tray.setToolTip(`${appTitle} - ${t[snapshot.phase] || t.idle}`);
    this.rebuildTrayMenu(snapshot, copy);
  }

  rebuildTrayMenu(snapshot, copy = this.getTrayCopy(snapshot)) {
    if (!this.tray) return;
    const isConnected = snapshot.phase === "connected";
    const isBusy = snapshot.phase === "connecting" || snapshot.phase === "disconnecting";
    const t = copy?.desktop?.tray || {
      showWindow: "显示主窗口",
      copyUrl: "复制连接地址",
      openCockpit: "打开远程工作台",
      disconnect: "断开连接",
      connectLast: "开启连接 (沿用上次权限)",
      quit: "退出",
    };

    const menu = Menu.buildFromTemplate([
      {
        label: t.showWindow,
        click: () => this.showMainWindow(),
      },
      {
        label: t.copyUrl,
        enabled: snapshot.hasConnectorUrl,
        click: () => {
          const full = this.runtime.getConnectorUrl({ masked: false });
          if (full) clipboard.writeText(full);
        },
      },
      {
        label: t.openCockpit,
        enabled: snapshot.hasConnectorUrl,
        click: () => {
          const uiUrl = this.runtime.getWebUiUrl({ masked: false });
          if (uiUrl) shell.openExternal(uiUrl);
        },
      },
      { type: "separator" },
      {
        label: isConnected ? t.disconnect : t.connectLast,
        enabled: !isBusy,
        click: () => {
          if (isConnected) {
            void this.runtime.stopSession();
          } else {
            this.showMainWindow();
            void this.runtime.startSession();
          }
        },
      },
      { type: "separator" },
      {
        label: t.quit,
        click: () => {
          this.quitting = true;
          app.quit();
        },
      },
    ]);
    this.tray.setContextMenu(menu);
  }

  bindRuntimeEvents() {
    this.runtime.on("state", (state) => {
      this.updateTray(state);
      this.syncWindowOverlayTheme();
      if (!IS_SMOKE_TEST && !this.quitting) {
        const cfAuthUrl = String(state?.settings?.cfAuthLoginUrl || "").trim();
        if (cfAuthUrl) {
          this.showCfAuthOverlay(cfAuthUrl, state);
        } else {
          this.closeCfAuthOverlay();
        }
      }
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send("mcp-desktop:state", state);
      }
    });
    this.runtime.on("cf-auth-succeeded", () => {
      this.closeCfAuthOverlay();
      if (!IS_SMOKE_TEST && !this.quitting) {
        this.showMainWindow();
      }
    });
    this.runtime.on("audit-event", (entry) => {
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send("mcp-desktop:audit-event", entry);
      }
    });
    this.runtime.on("log-line", (entry) => {
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send("mcp-desktop:log-line", entry);
      }
    });
    this.runtime.on("request-hot-apply", () => {
      const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
      void this.applyOrRelaunchHotUpdate({ forceSilent: !wasVisible }).catch((err) => {
        this.runtime.writeAppLog("error", `MCP self_update hot-apply failed: ${err?.message || err}`);
      });
    });
  }

  applyAutoLaunchSetting(launchAtStartup, silentStartup) {
    if (process.platform === "linux") {
      try {
        const os = require("node:os");
        const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
        const autostartDir = path.join(configHome, "autostart");
        const desktopFile = path.join(autostartDir, "local-mcp.desktop");
        if (!launchAtStartup) {
          fs.rmSync(desktopFile, { force: true });
          return;
        }
        const execTarget = resolveLinuxAppImagePath() || process.execPath;
        const quotedExec = /\s/.test(execTarget) ? `"${execTarget.replace(/"/g, '\\"')}"` : execTarget;
        const execCmd = silentStartup ? `${quotedExec} --silent` : quotedExec;
        const content = [
          "[Desktop Entry]",
          "Type=Application",
          "Version=1.0",
          "Name=LocalMCP",
          `Name[zh_CN]=${APP_DISPLAY_NAME}`,
          "Comment=LocalMCP Desktop Client",
          `Exec=${execCmd}`,
          "Icon=local-mcp",
          "Terminal=false",
          "StartupNotify=false",
          "X-GNOME-Autostart-enabled=true",
        ].join("\n") + "\n";
        fs.mkdirSync(autostartDir, { recursive: true });
        fs.writeFileSync(desktopFile, content, "utf8");
      } catch {}
      return;
    }
    try {
      app.setLoginItemSettings({
        openAtLogin: Boolean(launchAtStartup),
        openAsHidden: Boolean(silentStartup),
        args: silentStartup ? ["--silent"] : [],
      });
    } catch {}
  }

  async applyOrRelaunchHotUpdate({ forceSilent = false } = {}) {
    const activated = activateStagedHotPatch({
      dataDir: this.runtimePaths.dataDir,
      currentVersion: this.runtime.appVersion,
      bundledAppDir: this.runtime.getBundledAppDir(),
    });
    if (!activated) {
      throw new Error("No staged hot update available to activate.");
    }

    // Preserve active tunnel (especially ephemeral temporary domains!) and secret key by hot-swapping backend + UI in place!
    if (this.runtime.phase === "connected") {
      await this.runtime.hotSwapBackendAndVersion(activated);
      this.overrideRendererIndex = path.join(activated.appDir, "desktop", "renderer-dist", "index.html");
      const nextPreload = path.join(activated.appDir, "desktop", "preload.cjs");
      if (fs.existsSync(nextPreload)) {
        this.overridePreloadPath = nextPreload;
      }
      if (this.win && !this.win.isDestroyed()) {
        // Defer reload slightly so IPC response resolves cleanly in renderer before navigation
        setTimeout(() => {
          if (!this.win || this.win.isDestroyed() || this.quitting) return;
          if (!fs.existsSync(path.join(__dirname, "preload.cjs"))) {
            const wasVisible = this.win.isVisible();
            this.win.destroy();
            this.win = null;
            if (wasVisible) this.createMainWindow({ forceShow: true });
          } else {
            void this.win.loadFile(this.resolveRendererIndex()).catch(() => {});
          }
        }, 120);
      }
      try {
        this.uiCopyMod = await import(
          pathToFileURL(path.join(activated.appDir, "src", "ui", "copy.js")).href
        );
      } catch {}
      return { ok: true, inPlace: true, version: activated.version };
    }

    const relaunchArgs = ["--hot-relaunch"];
    if (forceSilent) relaunchArgs.push("--silent");

    this.quitting = true;
    this.disposedDone = true;
    clearInterval(this.updatePollTimer);
    clearInterval(this.idleUpdateTimer);
    this.rendererWatcher?.close?.();
    await this.runtime.dispose().catch(() => {});
    try { app.releaseSingleInstanceLock(); } catch {}
    app.relaunch({ args: relaunchArgs });
    app.exit(0);
    return { ok: true, inPlace: false, version: activated.version };
  }

  registerIpcHandlers() {
    ipcMain.handle("mcp-desktop:invoke", async (_event, action, payload = {}) => {
      switch (action) {
        case "getState":
          return this.runtime.getSnapshot();
        case "winMinimize":
          this.win?.minimize();
          return { ok: true };
        case "winToggleMaximize":
          if (this.win?.isMaximized()) this.win.unmaximize();
          else this.win?.maximize();
          return { ok: true, maximized: Boolean(this.win?.isMaximized()) };
        case "winClose":
          this.win?.close();
          return { ok: true };
        case "startSession":
          return await this.runtime.startSession(payload);
        case "stopSession":
          return await this.runtime.stopSession();
        case "authorizeCloudflare":
          return await this.runtime.authorizeCloudflareLogin({ reset: Boolean(payload?.reset) });
        case "suggestCfPrefix":
          return { prefix: this.runtime.suggestCloudflarePrefix() };
        case "cancelCloudflareAuth":
          this.closeCfAuthOverlay();
          return this.runtime.cancelCloudflareAuth();
        case "continueCloudflareAuth": {
          const cfUrl = String(this.runtime.cfAuthLoginUrl || "").trim();
          if (cfUrl && /^https:\/\/[a-zA-Z0-9.-]+/.test(cfUrl)) {
            await shell.openExternal(cfUrl);
            return { ok: true };
          }
          return { ok: false };
        }
        case "copyConnectorUrl": {
          const full = this.runtime.getConnectorUrl({ masked: false });
          if (!full) throw new Error("当前尚未建立连接");
          clipboard.writeText(full);
          return { ok: true };
        }
        case "copyText":
          clipboard.writeText(String(payload.text ?? ""));
          return { ok: true };
        case "updatePermission":
          return await this.runtime.updatePermission(payload.key, Boolean(payload.enabled));
        case "updatePermissionsBatch":
          return await this.runtime.updatePermissionsBatch(payload.permissions || {});
        case "pickDirectory": {
          const res = await dialog.showOpenDialog(this.win, {
            title: "选择授权访问的目录",
            properties: ["openDirectory"],
          });
          if (res.canceled || !res.filePaths?.[0]) return { canceled: true, path: null };
          return { canceled: false, path: res.filePaths[0] };
        }
        case "setWorkspaceRoots":
          return await this.runtime.setWorkspaceRoots(payload.roots);
        case "updateAllowedRoots":
          return await this.runtime.updateAllowedRoots(payload.roots);
        case "setAutoScanDrives":
          return await this.runtime.setAutoScanDrives(Boolean(payload.enabled));
        case "rescanDrives":
          return await this.runtime.rescanDrives();
        case "updateDesktopSettings": {
          const updated = this.runtime.saveSettings(payload);
          if (payload.launchAtStartup !== undefined || payload.silentStartup !== undefined) {
            this.applyAutoLaunchSetting(updated.launchAtStartup, updated.silentStartup);
          }
          this.syncWindowOverlayTheme();
          this.runtime.emitState();
          return this.runtime.getSnapshot();
        }
        case "getGuide":
          return {
            content: this.runtime.readGuideContent(),
            preview: await this.runtime.buildInstructionPreview(),
          };
        case "saveGuide": {
          const saved = this.runtime.saveGuideContent(payload.content);
          return {
            ...saved,
            preview: await this.runtime.buildInstructionPreview(),
          };
        }
        case "previewGuide":
          return await this.runtime.buildInstructionPreview(payload?.content);
        case "setAutoInjectMesh":
          return await this.runtime.setAutoInjectMesh(Boolean(payload?.enabled));
        case "toggleSkillPack":
          return await this.runtime.setSkillPackEnabled(payload?.id, Boolean(payload?.enabled));
        case "setSessionEngineEnabled":
          return await this.runtime.setSessionEngineEnabled(payload?.engine, Boolean(payload?.enabled));
        case "setSkillExposed":
          return await this.runtime.setSkillExposed(payload?.name, Boolean(payload?.exposed));
        case "setSkillsExposedBatch":
          return await this.runtime.setSkillsExposedBatch(payload?.names, Boolean(payload?.exposed));
        case "getDiagnosticReport":
          return this.buildRecoveryContext(payload?.error || "");
        case "repairViaUpdate": {
          const info = await this.runtime.checkForUpdates({ silent: false });
          if (!info?.hasUpdate && !payload?.force) {
            return { ok: true, upToDate: true, currentVersion: info?.currentVersion || this.runtime.appVersion };
          }
          const hotRes = await this.runtime.stageHotUpdateIfCompatible({ silent: false }).catch(() => null);
          if (hotRes?.mode === "hot") {
            setTimeout(() => {
              void this.applyOrRelaunchHotUpdate({ forceSilent: false });
            }, 250);
            return { ok: true, hotApplied: true, version: hotRes.version || info?.latestVersion };
          }
          const prep = await this.runtime.downloadAndPrepareUpdate();
          const relaunchArgs = [];
          if (
            process.platform === "win32" &&
            (prep.ext === ".exe" || prep.ext === ".msi") &&
            this.runtimePaths.mode === "installed"
          ) {
            launchWindowsSilentInstaller({
              installerPath: prep.installerPath,
              currentPid: process.pid,
              relaunchArgs,
            });
            setTimeout(() => {
              this.quitting = true;
              app.quit();
            }, 350);
            return { ok: true, launchedInstaller: true, silent: true };
          }
          if (process.platform === "darwin" && prep.ext === ".zip") {
            const appBundlePath = resolveMacAppBundlePath(process.execPath);
            if (appBundlePath) {
              launchMacSilentInstaller({
                zipPath: prep.installerPath,
                currentPid: process.pid,
                appBundlePath,
                relaunchArgs,
              });
              setTimeout(() => {
                this.quitting = true;
                app.quit();
              }, 350);
              return { ok: true, launchedInstaller: true, silent: true };
            }
          }
          if (process.platform === "linux" && (prep.ext === ".appimage" || prep.ext === ".deb")) {
            const appImagePath = resolveLinuxAppImagePath();
            if (prep.ext === ".deb" || appImagePath) {
              launchLinuxSilentInstaller({
                installerPath: prep.installerPath,
                currentPid: process.pid,
                appImagePath,
                relaunchArgs,
              });
              setTimeout(() => {
                this.quitting = true;
                app.quit();
              }, 350);
              return { ok: true, launchedInstaller: true, silent: true };
            }
          }
          await shell.openPath(prep.installerPath);
          return { ok: true, launchedInstaller: false, installerPath: prep.installerPath };
        }
        case "openDataDir":
          await shell.openPath(this.runtimePaths.dataDir);
          return { ok: true };
        case "reloadMainWindow":
          if (this.win && !this.win.isDestroyed()) {
            void this.win.loadFile(this.resolveRendererIndex());
          }
          return { ok: true };
        case "resetSettingsToDefaults": {
          const snap = this.runtime.resetSettingsToDefaults();
          if (payload?.reload && this.win && !this.win.isDestroyed()) {
            void this.win.loadFile(this.resolveRendererIndex());
          }
          return snap;
        }
        case "cleanCachesAndInjections":
          return await this.runtime.cleanCachesAndInjections();
        case "factoryReset": {
          this.closeCfAuthOverlay();
          this.applyAutoLaunchSetting(false, false);
          const snap = await this.runtime.factoryReset({
            clearGuide: Boolean(payload?.clearGuide),
          });
          this.syncWindowOverlayTheme();
          return snap;
        }
        case "uninstallApp": {
          const purgeAllData = Boolean(payload?.purgeAllData);
          if (this.runtimePaths.mode === "dev") {
            throw new Error("当前运行在源码开发目录，不支持应用内卸载，请手动清理开发目录。");
          }
          this.closeCfAuthOverlay();
          this.applyAutoLaunchSetting(false, false);
          const prep = await this.runtime.prepareUninstall({ purgeAllData });
          if (process.platform === "win32") {
            launchWindowsUninstallScript({
              currentPid: process.pid,
              installDir: EXE_DIR,
              dataDir: this.runtimePaths.dataDir,
              purgeAllData,
            });
          } else if (process.platform === "darwin") {
            const appBundlePath = resolveMacAppBundlePath(process.execPath);
            if (!appBundlePath) {
              throw new Error("未能定位当前 macOS 应用包路径，请手动将应用移入废纸篓。");
            }
            launchMacUninstallScript({
              currentPid: process.pid,
              appBundlePath,
              dataDir: this.runtimePaths.dataDir,
              purgeAllData,
            });
          } else if (process.platform === "linux") {
            launchLinuxUninstallScript({
              currentPid: process.pid,
              appImagePath: resolveLinuxAppImagePath(),
              dataDir: this.runtimePaths.dataDir,
              purgeAllData,
            });
          } else {
            throw new Error("当前平台暂不支持应用内自动卸载，请手动移除程序目录。");
          }
          setTimeout(() => {
            this.quitting = true;
            app.quit();
          }, 300);
          return { ok: true, launched: true, ...prep };
        }
        case "setPrimarySkillDir": {
          const { invalidateDiscoveryCache } = await this.runtime.importAppModule("src", "core", "context-discovery.js");
          const { cleanupOwnedMeshEverywhere, meshInstalled } = await this.runtime.importAppModule("src", "core", "mesh.js");
          const { uninstallSkillPack } = await this.runtime.importAppModule("src", "core", "skill-packs.js");
          const oldPrimary = this.runtime.settings.primarySkillDir;
          let dir = "";
          if (payload?.dir) {
            dir = String(payload.dir).trim();
          } else if (!payload.reset) {
            const result = await dialog.showOpenDialog(this.win, { properties: ["openDirectory"] });
            if (result.canceled) return { canceled: true };
            dir = result.filePaths[0];
          }
          const homedir = require("node:os").homedir();
          const prevResolved = path.resolve(oldPrimary || path.join(homedir, ".agents", "skills"));
          const nextResolved = path.resolve(dir || path.join(homedir, ".agents", "skills"));
          if (prevResolved !== nextResolved) {
            if (this.runtime.settings.autoInjectMesh !== false) {
              cleanupOwnedMeshEverywhere(this.runtime.settings.meshDir || oldPrimary, homedir);
            }
            for (const packId of this.runtime.settings.enabledSkillPacks || []) {
              try {
                uninstallSkillPack(packId, { primarySkillDir: oldPrimary, homedir });
              } catch {}
            }
          }
          const meshDir =
            this.runtime.settings.autoInjectMesh !== false
              ? nextResolved
              : this.runtime.settings.meshDir || (meshInstalled(oldPrimary) ? prevResolved : "");
          this.runtime.saveSettings({ primarySkillDir: dir, meshDir });
          invalidateDiscoveryCache();
          await this.runtime.discoverLocalTools({ autoSync: true });
          await this.runtime.notifyActiveBackendReload();
          this.runtime.emitState();
          return { canceled: false };
        }
        case "openAuditFile": {
          const file = path.join(this.runtime.auditDir, "actions.jsonl");
          fs.mkdirSync(this.runtime.auditDir, { recursive: true });
          fs.closeSync(fs.openSync(file, "a"));
          const error = await shell.openPath(file);
          if (error) throw Error(error);
          return;
        }
        case "discoverLocalTools":
          return this.runtime.discoverLocalTools();
        case "importFrpConfigFile": {
          const res = await dialog.showOpenDialog(this.win, {
            title: "选择 frpc 配置文件",
            properties: ["openFile"],
            filters: [
              { name: "FRP 配置文件", extensions: ["toml", "ini", "conf", "txt"] },
              { name: "所有文件", extensions: ["*"] },
            ],
          });
          if (res.canceled || !res.filePaths?.[0]) return { canceled: true, found: false };
          return this.runtime.importFrpConfigFromFile(res.filePaths[0]);
        }
        case "testFrpConnection":
          return await this.runtime.testFrpConnection(payload || {});
        case "respondCommunityPrompt":
          return this.runtime.respondCommunityPrompt(payload?.action);
        case "checkUpdates":
          return await this.runtime.checkForUpdates({ silent: Boolean(payload?.silent) });
        case "installUpdate": {
          if (!payload?.forceFull) {
            const hotRes = await this.runtime.stageHotUpdateIfCompatible({ silent: false });
            if (hotRes?.mode === "hot") {
              if (this.runtime.phase === "connected") {
                const swapRes = await this.applyOrRelaunchHotUpdate({ forceSilent: false });
                return { ok: true, hotApplied: true, inPlace: swapRes.inPlace, version: swapRes.version };
              }
              setTimeout(() => {
                void this.applyOrRelaunchHotUpdate({ forceSilent: false });
              }, 250);
              return { ok: true, hotApplied: true, inPlace: false };
            }
            if (hotRes?.mode === "error") {
              const dlUrl = String(this.runtime.updateInfo?.downloadUrl || "").trim();
              const trustedHostRe = this.runtime.getTrustedReleaseHostRegex();
              const hasDirectInstaller = Boolean(
                dlUrl &&
                  trustedHostRe.test(dlUrl) &&
                  [".exe", ".dmg", ".zip", ".msi", ".deb", ".appimage"].includes(
                    path.extname(new URL(dlUrl).pathname).toLowerCase()
                  )
              );
              if (!hasDirectInstaller) {
                throw new Error(`增量更新包下载失败 (${hotRes.reason || "network_error"})，请稍后重试`);
              }
              this.runtime.writeAppLog(
                "warn",
                `Hot-update stage failed (${hotRes.reason || "error"}), falling back to full installer: ${dlUrl}`
              );
            }
          }
          const prep = await this.runtime.downloadAndPrepareUpdate();
          const wasConnected = this.runtime.phase === "connected";
          const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
          const relaunchArgs = [];
          if (!wasVisible) relaunchArgs.push("--silent");
          if (wasConnected) {
            relaunchArgs.push("--reconnect-once");
            writeReconnectMarker(this.runtimePaths.dataDir);
          }

          if (
            process.platform === "win32" &&
            (prep.ext === ".exe" || prep.ext === ".msi") &&
            this.runtimePaths.mode === "installed"
          ) {
            launchWindowsSilentInstaller({
              installerPath: prep.installerPath,
              currentPid: process.pid,
              relaunchArgs,
            });
            setTimeout(() => {
              this.quitting = true;
              app.quit();
            }, 350);
            return { ok: true, launchedInstaller: true, silent: true, installerPath: prep.installerPath };
          }
          if (process.platform === "darwin" && prep.ext === ".zip") {
            const appBundlePath = resolveMacAppBundlePath(process.execPath);
            if (appBundlePath) {
              launchMacSilentInstaller({
                zipPath: prep.installerPath,
                currentPid: process.pid,
                appBundlePath,
                relaunchArgs,
              });
              setTimeout(() => {
                this.quitting = true;
                app.quit();
              }, 350);
              return { ok: true, launchedInstaller: true, silent: true, installerPath: prep.installerPath };
            }
          }
          if (process.platform === "linux" && (prep.ext === ".appimage" || prep.ext === ".deb")) {
            const appImagePath = resolveLinuxAppImagePath();
            if (prep.ext === ".deb" || appImagePath) {
              launchLinuxSilentInstaller({
                installerPath: prep.installerPath,
                currentPid: process.pid,
                appImagePath,
                relaunchArgs,
              });
              setTimeout(() => {
                this.quitting = true;
                app.quit();
              }, 350);
              return { ok: true, launchedInstaller: true, silent: true, installerPath: prep.installerPath };
            }
          }
          await shell.openPath(prep.installerPath);
          return { ok: true, launchedInstaller: false, installerPath: prep.installerPath };
        }
        case "openExternalUrl": {
          const rawUrl = String(payload?.url || "").trim();
          const isAllowed =
            /^https:\/\/[a-zA-Z0-9.-]+/.test(rawUrl) ||
            /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(rawUrl);
          if (!isAllowed) {
            throw new Error("仅允许打开 HTTPS 或本机回环链接");
          }
          await shell.openExternal(rawUrl);
          return { ok: true };
        }
        case "getLogs":
          return { records: this.runtime.readLogs(payload.source || "audit", payload.limit || 300) };
        case "clearLogs":
          return await this.runtime.clearLog(payload.source || "audit");
        case "openPath": {
          const target =
            payload.which === "logs"
              ? this.runtime.logDir
              : payload.which === "audit"
              ? this.runtime.auditDir
              : payload.path || this.runtimePaths.dataDir;
          if (payload?.reveal && target) {
            shell.showItemInFolder(target);
          } else {
            await shell.openPath(target);
          }
          return { ok: true };
        }
        default:
          throw new Error(`Unknown action: ${action}`);
      }
    });
  }
}

if (gotSingleInstanceLock) {
  let desktopApp = null;

  app.on("window-all-closed", (event) => {
    event.preventDefault();
  });

  app.on("second-instance", () => {
    desktopApp?.showMainWindow();
  });

  app.on("activate", () => {
    desktopApp?.showMainWindow();
  });

  app.whenReady().then(async () => {
    desktopApp = new McpDesktopApplication();
    await desktopApp.bootstrap();
  });

  app.on("before-quit", (event) => {
    if (desktopApp && !desktopApp.disposedDone) {
      event.preventDefault();
      desktopApp.quitting = true;
      desktopApp.disposedDone = true;
      desktopApp.closeCfAuthOverlay?.();
      desktopApp.rendererWatcher?.close?.();
      void desktopApp.runtime.dispose().finally(() => {
        app.exit(0);
      });
    }
  });
}
