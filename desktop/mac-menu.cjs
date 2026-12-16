"use strict";

const DEFAULT_TRAY_COPY = {
  showWindow: "显示主窗口",
  copyUrl: "复制连接地址",
  openCockpit: "打开远程工作台",
  disconnect: "断开连接",
  connectLast: "开启连接 (沿用上次权限)",
  quit: "退出",
};

const DEFAULT_APP_MENU_COPY = {
  about: "关于 LocalMCP",
  hide: "隐藏 LocalMCP",
  hideOthers: "隐藏其他",
  unhide: "全部显示",
  edit: "编辑",
  undo: "撤销",
  redo: "重做",
  cut: "剪切",
  copy: "拷贝",
  paste: "粘贴",
  selectAll: "全选",
  window: "窗口",
  resetZoom: "重置缩放",
  reloadWindow: "重新加载窗口",
  minimize: "最小化",
  close: "关闭窗口",
  front: "前置全部窗口",
};

function resolveMenuText(copy, defaultAppName = "LocalMCP") {
  const appTitle = String(copy?.brand?.name || defaultAppName || "LocalMCP").trim() || "LocalMCP";
  const tray = {
    ...DEFAULT_TRAY_COPY,
    ...(copy?.desktop?.tray && typeof copy.desktop.tray === "object" ? copy.desktop.tray : {}),
  };
  const appMenu = {
    ...DEFAULT_APP_MENU_COPY,
    ...(copy?.desktop?.appMenu && typeof copy.desktop.appMenu === "object" ? copy.desktop.appMenu : {}),
  };
  return { appTitle, tray, appMenu };
}

/**
 * Compute a deterministic fingerprint for the macOS top application menu so rebuilds run only on changes.
 */
function buildMacAppMenuKey(snapshot = {}, copy = null, platform = process.platform) {
  if (platform !== "darwin") return "";
  const { appTitle, tray, appMenu } = resolveMenuText(copy);
  const phase = String(snapshot?.phase || "idle");
  const isConnected = phase === "connected";
  const isBusy = phase === "connecting" || phase === "disconnecting";
  const hasConnectorUrl = Boolean(snapshot?.hasConnectorUrl);
  return JSON.stringify({
    appTitle,
    isConnected,
    isBusy,
    hasConnectorUrl,
    tray: {
      showWindow: tray.showWindow,
      copyUrl: tray.copyUrl,
      openCockpit: tray.openCockpit,
      disconnect: tray.disconnect,
      connectLast: tray.connectLast,
      quit: tray.quit,
    },
    appMenu,
  });
}

/**
 * Build a 3-menu (App / Edit / Window) localized macOS native top application menu template.
 */
function buildMacAppMenuTemplate({
  platform = process.platform,
  snapshot = {},
  copy = null,
  defaultAppName = "LocalMCP",
  handlers = {},
} = {}) {
  if (platform !== "darwin") return null;
  const { appTitle, tray, appMenu } = resolveMenuText(copy, defaultAppName);
  const phase = String(snapshot?.phase || "idle");
  const isConnected = phase === "connected";
  const isBusy = phase === "connecting" || phase === "disconnecting";
  const hasConnectorUrl = Boolean(snapshot?.hasConnectorUrl);

  return [
    {
      id: "app",
      label: appTitle,
      submenu: [
        { id: "about", label: appMenu.about, role: "about" },
        { type: "separator" },
        {
          id: "toggleConnection",
          label: isConnected ? tray.disconnect : tray.connectLast,
          enabled: !isBusy,
          click: () => handlers.onToggleConnection?.(),
        },
        {
          id: "copyUrl",
          label: tray.copyUrl,
          accelerator: "CommandOrControl+Shift+C",
          enabled: hasConnectorUrl,
          click: () => handlers.onCopyUrl?.(),
        },
        {
          id: "openCockpit",
          label: tray.openCockpit,
          accelerator: "CommandOrControl+Shift+O",
          enabled: hasConnectorUrl,
          click: () => handlers.onOpenCockpit?.(),
        },
        { type: "separator" },
        { id: "hide", label: appMenu.hide, role: "hide" },
        { id: "hideOthers", label: appMenu.hideOthers, role: "hideOthers" },
        { id: "unhide", label: appMenu.unhide, role: "unhide" },
        { type: "separator" },
        {
          id: "quit",
          label: tray.quit,
          accelerator: "CommandOrControl+Q",
          click: () => handlers.onQuit?.(),
        },
      ],
    },
    {
      id: "edit",
      label: appMenu.edit,
      submenu: [
        { id: "undo", label: appMenu.undo, role: "undo" },
        { id: "redo", label: appMenu.redo, role: "redo" },
        { type: "separator" },
        { id: "cut", label: appMenu.cut, role: "cut" },
        { id: "copy", label: appMenu.copy, role: "copy" },
        { id: "paste", label: appMenu.paste, role: "paste" },
        { id: "selectAll", label: appMenu.selectAll, role: "selectAll" },
      ],
    },
    {
      id: "window",
      label: appMenu.window,
      submenu: [
        {
          id: "showWindow",
          label: tray.showWindow,
          click: () => handlers.onShowWindow?.(),
        },
        {
          id: "resetZoom",
          label: appMenu.resetZoom,
          accelerator: "CommandOrControl+0",
          click: () => handlers.onResetZoom?.(),
        },
        {
          id: "reloadWindow",
          label: appMenu.reloadWindow,
          accelerator: "CommandOrControl+R",
          click: () => handlers.onReloadWindow?.(),
        },
        { type: "separator" },
        { id: "minimize", label: appMenu.minimize, role: "minimize" },
        { id: "close", label: appMenu.close, role: "close" },
        { type: "separator" },
        { id: "front", label: appMenu.front, role: "front" },
      ],
    },
  ];
}

module.exports = {
  buildMacAppMenuKey,
  buildMacAppMenuTemplate,
};
