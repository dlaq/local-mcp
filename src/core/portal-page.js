import { htmlEscape } from "./auth-page.js";

const PORTAL_I18N = {
  zh: {
    pageTitle: "LocalMCP · 服务门户",
    brand: "LocalMCP",
    portalTitle: "服务索引",
    nodeTag: "HOST // ONLINE",
    statusOnline: "LINK ACTIVE",
    modeLocal: "仅本机",
    modeTunnel: "公网隧道",
    deviceAliasLabel: "设备别名",
    platformLabel: "系统平台",
    deviceIdLabel: "设备 ID",
    channelLabel: "接入通道",
    copyId: "复制 ID",
    copiedId: "已复制",
    sectionTag: "SERVICES // WORKBENCH",
    sectionTitle: "远程服务入口",
    remoteChatTag: "01 // REMOTE CHAT",
    remoteChatStatus: "READY",
    remoteChatTitle: "Remote Chat",
    remoteChatDesc: "远程对话工作台：多智能体会话、工作区文件、Git 变更与保活终端",
    remoteChatCaps: "Agents · Files · Diff · Shell",
    remoteChatCta: "进入工作台",
    extSlotTag: "02 // EXTENSIBLE",
    extSlotTitle: "预留扩展位",
    extSlotDesc: "面向后续远程模块与多设备切换预留网格槽位",
    logout: "退出",
    loggingOut: "退出中...",
    langAuto: "自动",
    themeAuto: "自动",
    themeLight: "极昼·浅",
    themeDark: "曜黑·暗",
    themeLightCode: "ZENITH",
    themeDarkCode: "ECLIPSE",
    themeAutoHint: "自动（跟随系统）",
    themeLightHint: "极昼 · 浅 (ZENITH)",
    themeDarkHint: "曜黑 · 暗 (ECLIPSE)",
    themeSwitchTip: "外观：{current}，点击切换至{next}",
  },
  en: {
    pageTitle: "LocalMCP · Service Portal",
    brand: "LocalMCP",
    portalTitle: "Portal",
    nodeTag: "HOST // ONLINE",
    statusOnline: "LINK ACTIVE",
    modeLocal: "Local Only",
    modeTunnel: "Public Tunnel",
    deviceAliasLabel: "Host",
    platformLabel: "Platform",
    deviceIdLabel: "Device ID",
    channelLabel: "Channel",
    copyId: "Copy ID",
    copiedId: "Copied",
    sectionTag: "SERVICES // WORKBENCH",
    sectionTitle: "Remote Services",
    remoteChatTag: "01 // REMOTE CHAT",
    remoteChatStatus: "READY",
    remoteChatTitle: "Remote Chat",
    remoteChatDesc: "Remote AI chat workbench: multi-agent sessions, workspace files, diff & shell",
    remoteChatCaps: "Agents · Files · Diff · Shell",
    remoteChatCta: "Open Remote Chat",
    extSlotTag: "02 // EXTENSIBLE",
    extSlotTitle: "Reserved Slot",
    extSlotDesc: "Grid slot reserved for future remote modules and multi-device switching",
    logout: "Sign Out",
    loggingOut: "Signing out...",
    langAuto: "Auto",
    themeAuto: "Auto",
    themeLight: "Zenith",
    themeDark: "Eclipse",
    themeLightCode: "ZENITH",
    themeDarkCode: "ECLIPSE",
    themeAutoHint: "Auto (Follow System)",
    themeLightHint: "Zenith · Light",
    themeDarkHint: "Eclipse · Dark",
    themeSwitchTip: "Theme: {current}, click to switch to {next}",
  },
  ja: {
    pageTitle: "LocalMCP · サービスポータル",
    brand: "LocalMCP",
    portalTitle: "ポータル",
    nodeTag: "HOST // ONLINE",
    statusOnline: "LINK ACTIVE",
    modeLocal: "ローカルのみ",
    modeTunnel: "公開トンネル",
    deviceAliasLabel: "ホスト名",
    platformLabel: "OS",
    deviceIdLabel: "デバイス ID",
    channelLabel: "接続方式",
    copyId: "ID をコピー",
    copiedId: "コピー済み",
    sectionTag: "SERVICES // WORKBENCH",
    sectionTitle: "リモートサービス",
    remoteChatTag: "01 // REMOTE CHAT",
    remoteChatStatus: "READY",
    remoteChatTitle: "Remote Chat",
    remoteChatDesc: "リモート会話作業台：マルチエージェント、ファイル、差分・常駐シェル",
    remoteChatCaps: "Agents · Files · Diff · Shell",
    remoteChatCta: "作業台を開く",
    extSlotTag: "02 // EXTENSIBLE",
    extSlotTitle: "拡張スロット",
    extSlotDesc: "今後のリモートモジュールや複数端末切替向けの予約グリッド枠",
    logout: "ログアウト",
    loggingOut: "終了中...",
    langAuto: "自動",
    themeAuto: "自動",
    themeLight: "白昼·明",
    themeDark: "曜黒·暗",
    themeLightCode: "ZENITH",
    themeDarkCode: "ECLIPSE",
    themeAutoHint: "自動（システム連動）",
    themeLightHint: "白昼 · 明 (ZENITH)",
    themeDarkHint: "曜黒 · 暗 (ECLIPSE)",
    themeSwitchTip: "外観: {current}（クリックで{next}へ切替）",
  },
};

function formatPlatformDisplay(platform) {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return String(platform || "Unix");
}

export function renderPortalPageHtml({
  lang = "zh",
  langPref = "auto",
  hasExplicitLang = false,
  serverName = "LocalMCP",
  deviceId = "",
  platform = process.platform,
  version = "",
  connectionMode = "tunnel",
  assetVersion = "",
} = {}) {
  const resolvedLang = PORTAL_I18N[lang] ? lang : "zh";
  const t = PORTAL_I18N[resolvedLang];
  const normalizedPref = ["auto", "zh", "en", "ja"].includes(String(langPref || "").toLowerCase())
    ? String(langPref || "").toLowerCase()
    : "auto";
  const isLocal = connectionMode === "local";
  const platformText = formatPlatformDisplay(platform);
  const modeText = isLocal ? t.modeLocal : t.modeTunnel;
  const ver = String(assetVersion || "").trim();
  const assetUrl = (p) => (ver ? `${p}?v=${encodeURIComponent(ver)}` : p);

  const i18nPayload = JSON.stringify(PORTAL_I18N).replaceAll("</", "<\\/");
  const metaPayload = JSON.stringify({
    lang: resolvedLang,
    langPref: normalizedPref,
    hasExplicitLang: Boolean(hasExplicitLang),
    serverName: String(serverName || "LocalMCP"),
    deviceId: String(deviceId || ""),
    platform: String(platform || ""),
    platformText,
    version: String(version || ""),
    connectionMode: isLocal ? "local" : "tunnel",
  }).replaceAll("</", "<\\/");

  return `<!doctype html>
<html lang="${resolvedLang === "zh" ? "zh-CN" : htmlEscape(resolvedLang)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="referrer" content="no-referrer" />
  <meta name="theme-color" content="#151412" />
  <title>${htmlEscape(t.pageTitle)}</title>
  <link rel="icon" href="/favicon.ico" sizes="any" />
  <link rel="icon" href="/favicon.png" type="image/png" sizes="192x192" />
  <link rel="icon" href="${htmlEscape(assetUrl("/assets/icon.svg"))}" type="image/svg+xml" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  <link rel="preload" as="font" type="font/woff2" href="${htmlEscape(assetUrl("/assets/fonts/chakra-petch-600.woff2"))}" crossorigin />
  <script>
    (function () {
      try {
        var raw = localStorage.getItem("lmcp_ui_theme");
        var mode = raw === "auto" || raw === "light" || raw === "dark" ? raw : "auto";
        var mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
        var isDark = mode === "dark" || (mode === "auto" && Boolean(mq && mq.matches));
        var root = document.documentElement;
        root.classList.toggle("dark", isDark);
        root.dataset.themeMode = mode;
        root.style.colorScheme = isDark ? "dark" : "light";
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute("content", isDark ? "#151412" : "#ffffff");
      } catch (e) {}
    })();
  </script>
  <style>
    @font-face {
      font-family: "Chakra Petch";
      font-style: normal;
      font-weight: 500;
      font-display: swap;
      src: url("${htmlEscape(assetUrl("/assets/fonts/chakra-petch-500.woff2"))}") format("woff2");
    }
    @font-face {
      font-family: "Chakra Petch";
      font-style: normal;
      font-weight: 600;
      font-display: swap;
      src: url("${htmlEscape(assetUrl("/assets/fonts/chakra-petch-600.woff2"))}") format("woff2");
    }
    @font-face {
      font-family: "Chakra Petch";
      font-style: normal;
      font-weight: 700;
      font-display: swap;
      src: url("${htmlEscape(assetUrl("/assets/fonts/chakra-petch-700.woff2"))}") format("woff2");
    }
    :root {
      color-scheme: light;
      --bg: #f5f4f1;
      --rail: #ffffff;
      --card: #ffffff;
      --elevated: #eeece6;
      --fg: #161513;
      --muted: #666159;
      --border: rgba(22, 21, 19, 0.13);
      --border-strong: rgba(22, 21, 19, 0.26);
      --gold: #e0ac42;
      --gold-hover: #cf992f;
      --gold-ink: #16130d;
      --gold-soft: rgba(224, 172, 66, 0.15);
      --ok: #1b8a5a;
      --ok-soft: rgba(27, 138, 90, 0.12);
      --dot-inactive: rgba(22, 21, 19, 0.22);
      --grid-line: rgba(22, 21, 19, 0.032);
      --hatch-line: rgba(22, 21, 19, 0.045);
      --shadow: 0 10px 28px -16px rgba(22, 21, 19, 0.14);
      --grid-unit: 64px;
      --grid-gap: 8px;
      --btn-h: 32px;
      --btn-mod-w: 128px;
      --font-display: "Chakra Petch", "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
      --font-sans: "Segoe UI Variable", "Segoe UI", "PingFang SC", "Hiragino Sans", "Microsoft YaHei UI", system-ui, sans-serif;
      --font-mono: "Cascadia Mono", "SFMono-Regular", "Consolas", monospace;
    }
    html.dark {
      color-scheme: dark;
      --bg: #111110;
      --rail: #151412;
      --card: #191815;
      --elevated: #22201c;
      --fg: #f2efe9;
      --muted: #9e988e;
      --border: rgba(242, 239, 233, 0.11);
      --border-strong: rgba(242, 239, 233, 0.22);
      --gold: #dfb053;
      --gold-hover: #e7bc66;
      --gold-ink: #16130d;
      --gold-soft: rgba(223, 176, 83, 0.15);
      --ok: #3fb984;
      --ok-soft: rgba(63, 185, 132, 0.14);
      --dot-inactive: rgba(242, 239, 233, 0.22);
      --grid-line: rgba(242, 239, 233, 0.022);
      --hatch-line: rgba(242, 239, 233, 0.04);
      --shadow: 0 14px 34px -16px rgba(0, 0, 0, 0.72);
    }
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      width: 100%;
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      color: var(--fg);
      background-color: var(--bg);
      background-image:
        linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
        linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
      background-size: 28px 28px;
      -webkit-font-smoothing: antialiased;
    }
    .portal-shell {
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
    }
    .topbar {
      min-height: calc(50px + env(safe-area-inset-top, 0px));
      padding: env(safe-area-inset-top, 0px) 20px 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: var(--rail);
      border-bottom: 1px solid var(--border);
    }
    .brand-group {
      display: flex;
      align-items: center;
      gap: 9px;
      min-width: 0;
    }
    .brand-mark {
      width: 24px;
      height: 24px;
      border-radius: 2px;
      background: var(--gold);
      color: var(--gold-ink);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .brand-mark svg { width: 15px; height: 15px; }
    .brand-title {
      font-family: var(--font-display);
      font-size: 15.5px;
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .brand-title-suffix {
      color: var(--muted);
      font-weight: 500;
    }
    .brand-code {
      font-family: var(--font-display);
      font-size: 13px;
      font-weight: 500;
      letter-spacing: 0.04em;
      color: var(--muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .topbar-actions {
      display: flex;
      align-items: center;
      gap: var(--grid-gap);
      flex-shrink: 0;
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    .lang-seg {
      display: inline-grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      width: calc(var(--grid-unit) * 4);
      height: var(--btn-h);
      border: 1px solid var(--border);
      border-radius: 2px;
      overflow: hidden;
      background: var(--elevated);
      flex-shrink: 0;
    }
    .lang-opt {
      appearance: none;
      border: 0;
      height: 100%;
      background: transparent;
      color: var(--muted);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1;
      padding: 0 4px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .lang-opt + .lang-opt { border-left: 1px solid var(--border); }
    .lang-opt[aria-checked="true"] {
      background: var(--card);
      color: var(--fg);
    }
    .ctl-btn {
      appearance: none;
      width: var(--btn-mod-w);
      height: var(--btn-h);
      padding: 0 8px;
      border: 1px solid var(--border);
      border-radius: 2px;
      background: var(--elevated);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 13px;
      font-weight: 500;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      white-space: nowrap;
      flex-shrink: 0;
      cursor: pointer;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .ctl-btn:hover { border-color: var(--gold); }
    .ctl-btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .ctl-btn svg { width: 14px; height: 14px; flex-shrink: 0; }
    #js-theme-icon { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
    .theme-dots { display: inline-flex; align-items: center; gap: 3px; }
    .theme-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--dot-inactive); }
    .theme-dot.is-active { background: var(--gold); }

    .portal-main {
      flex: 1;
      width: 100%;
      max-width: 980px;
      margin: 0 auto;
      padding: 24px 20px calc(28px + env(safe-area-inset-bottom, 0px));
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .hg-hatch {
      background-image: repeating-linear-gradient(
        -45deg,
        var(--hatch-line),
        var(--hatch-line) 4px,
        transparent 4px,
        transparent 10px
      );
    }
    .identity-panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-top: 2px solid var(--gold);
      border-radius: 3px;
      box-shadow: var(--shadow);
      overflow: hidden;
    }
    .identity-head {
      padding: 9px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .kicker {
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 3px 9px;
      border-radius: 2px;
      border: 1px solid var(--border);
      background: var(--ok-soft);
      color: var(--ok);
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 600;
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--ok);
    }
    .identity-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      padding: 14px 16px;
    }
    .id-cell {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .id-label {
      font-size: 13px;
      color: var(--muted);
    }
    .id-value {
      font-size: 14px;
      font-weight: 600;
      color: var(--fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .id-value-mono {
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .id-code {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      user-select: all;
    }
    .copy-mini {
      appearance: none;
      border: 1px solid var(--border);
      border-radius: 2px;
      background: var(--elevated);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1;
      padding: 4px 8px;
      cursor: pointer;
      flex-shrink: 0;
      transition: border-color 120ms ease;
    }
    .copy-mini:hover { border-color: var(--gold); }

    .section-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .section-title {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      color: var(--fg);
    }

    .portal-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
    }
    .portal-card {
      display: flex;
      flex-direction: column;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 3px;
      box-shadow: var(--shadow);
      overflow: hidden;
      text-decoration: none;
      color: inherit;
      transition: border-color 140ms ease, transform 120ms ease;
    }
    .portal-card.is-primary {
      border-top: 2px solid var(--gold);
    }
    .portal-card.is-primary:hover {
      border-color: var(--gold);
      transform: translateY(-1px);
    }
    .portal-card.is-slot {
      border-style: dashed;
      background: transparent;
      box-shadow: none;
      opacity: 0.72;
    }
    .card-head {
      padding: 10px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .card-badge {
      padding: 2px 8px;
      border-radius: 2px;
      background: var(--gold-soft);
      color: var(--fg);
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 600;
    }
    .card-body {
      padding: 18px 16px 16px;
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card-title-row {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .card-icon {
      width: 34px;
      height: 34px;
      border-radius: 2px;
      background: var(--gold);
      color: var(--gold-ink);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .card-icon svg { width: 18px; height: 18px; }
    .card-icon.is-muted {
      background: var(--elevated);
      color: var(--muted);
      border: 1px solid var(--border);
    }
    .card-title {
      margin: 0;
      font-family: var(--font-display);
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    .card-desc {
      margin: 0;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted);
    }
    .card-foot {
      padding: 11px 16px;
      border-top: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      background: var(--elevated);
    }
    .card-caps {
      font-family: var(--font-mono);
      font-size: 13px;
      color: var(--muted);
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .card-cta {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 11px;
      border-radius: 2px;
      background: var(--gold);
      color: var(--gold-ink);
      font-size: 13.5px;
      font-weight: 600;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .card-cta svg { width: 14px; height: 14px; }

    @media (max-width: 959px) {
      .brand-code { display: none; }
      .identity-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
    @media (max-width: 767px) {
      .topbar {
        padding-top: calc(8px + env(safe-area-inset-top, 0px));
        padding-bottom: 8px;
        flex-wrap: wrap;
        row-gap: 8px;
      }
      .brand-title-suffix { display: none; }
    }
    @media (max-width: 639px) {
      .topbar {
        padding: calc(8px + env(safe-area-inset-top, 0px)) 12px 8px;
        flex-wrap: wrap;
        row-gap: 8px;
      }
      .brand-code, .brand-title-suffix { display: none; }
      .topbar-actions {
        width: 100%;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--grid-gap);
      }
      .lang-seg {
        grid-column: 1 / -1;
        width: 100%;
        height: var(--btn-h);
      }
      .ctl-btn {
        width: 100%;
        height: var(--btn-h);
        padding: 0 8px;
      }
      .topbar-actions > .ctl-btn:only-of-type {
        grid-column: 1 / -1;
      }
      .portal-main { padding: 14px 12px calc(20px + env(safe-area-inset-bottom, 0px)); gap: 14px; }
      .identity-grid { grid-template-columns: 1fr; gap: 10px; padding: 12px 14px; }
      .portal-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="portal-shell">
    <header class="topbar">
      <div class="brand-group">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>
        </span>
        <span class="brand-title"><span id="js-brand-name">${htmlEscape(t.brand)}</span><span class="brand-title-suffix"> · <span id="js-portal-title">${htmlEscape(t.portalTitle)}</span></span></span>
        <span class="brand-code" id="js-theme-code">// ${htmlEscape(t.themeLightCode)}</span>
      </div>
      <div class="topbar-actions">
        <div class="lang-seg" role="radiogroup" aria-label="Language">
          <button type="button" class="lang-opt" role="radio" data-lang="auto" aria-checked="${normalizedPref === "auto" ? "true" : "false"}"><span id="js-lang-auto">${htmlEscape(t.langAuto)}</span></button>
          <button type="button" class="lang-opt" role="radio" data-lang="zh" aria-checked="${normalizedPref === "zh" ? "true" : "false"}">中文</button>
          <button type="button" class="lang-opt" role="radio" data-lang="en" aria-checked="${normalizedPref === "en" ? "true" : "false"}">EN</button>
          <button type="button" class="lang-opt" role="radio" data-lang="ja" aria-checked="${normalizedPref === "ja" ? "true" : "false"}">日本語</button>
        </div>
        <button type="button" class="ctl-btn" id="js-theme-btn" data-theme-mode="auto" title="${htmlEscape(t.themeAutoHint)}" aria-label="${htmlEscape(t.themeAutoHint)}">
          <span id="js-theme-icon" aria-hidden="true"></span>
          <span id="js-theme-label">${htmlEscape(t.themeAuto)}</span>
          <span class="theme-dots" id="js-theme-dots" aria-hidden="true">
            <span class="theme-dot is-active"></span><span class="theme-dot"></span><span class="theme-dot"></span>
          </span>
        </button>
        ${!isLocal ? `<button type="button" class="ctl-btn" id="js-logout-btn">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/></svg>
          <span id="js-logout-label">${htmlEscape(t.logout)}</span>
        </button>` : ""}
      </div>
    </header>

    <main class="portal-main">
      <section class="identity-panel" aria-label="Device Identity">
        <div class="identity-head hg-hatch">
          <span class="kicker" id="js-node-tag">[ ${htmlEscape(t.nodeTag)} ]</span>
          <span class="status-pill">
            <span class="status-dot" aria-hidden="true"></span>
            <span id="js-status-online">${htmlEscape(t.statusOnline)}</span>
          </span>
        </div>
        <div class="identity-grid">
          <div class="id-cell">
            <span class="id-label" id="js-alias-label">${htmlEscape(t.deviceAliasLabel)}</span>
            <span class="id-value" style="display:inline-flex;align-items:center;gap:8px;"><span aria-hidden="true" style="display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:3px;background:var(--gold);color:var(--gold-ink);font-family:var(--font-mono);font-size:13px;font-weight:700;flex-shrink:0;">${htmlEscape(String(serverName || "PC").slice(0, 2).toUpperCase())}</span><span>${htmlEscape(serverName || "LocalMCP")}</span></span>
          </div>
          <div class="id-cell">
            <span class="id-label" id="js-platform-label">${htmlEscape(t.platformLabel)}</span>
            <span class="id-value">${htmlEscape(platformText)}${version ? ` · v${htmlEscape(version)}` : ""}</span>
          </div>
          <div class="id-cell">
            <span class="id-label" id="js-device-id-label">${htmlEscape(t.deviceIdLabel)}</span>
            <span class="id-value id-value-mono">
              <span class="id-code" id="js-device-id">${htmlEscape(deviceId || "—")}</span>
              ${deviceId ? `<button type="button" class="copy-mini" id="js-copy-device-id">${htmlEscape(t.copyId)}</button>` : ""}
            </span>
          </div>
          <div class="id-cell">
            <span class="id-label" id="js-channel-label">${htmlEscape(t.channelLabel)}</span>
            <span class="id-value" id="js-mode-label">${htmlEscape(modeText)}</span>
          </div>
        </div>
      </section>

      <div class="section-head">
        <h1 class="section-title" id="js-section-title">${htmlEscape(t.sectionTitle)}</h1>
        <span class="kicker">[ ${htmlEscape(t.sectionTag)} ]</span>
      </div>

      <section class="portal-grid" aria-label="Services">
        <a href="${htmlEscape(deviceId ? `/remote/chat/${encodeURIComponent(deviceId)}` : "/remote/chat")}" class="portal-card is-primary" id="js-remote-chat-card">
          <div class="card-head hg-hatch">
            <span class="kicker">[ ${htmlEscape(t.remoteChatTag)} ]</span>
            <span class="card-badge" id="js-rc-status">${htmlEscape(t.remoteChatStatus)}</span>
          </div>
          <div class="card-body">
            <div class="card-title-row">
              <span class="card-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="m10 8-2 2 2 2"/><path d="m14 8 2 2-2 2"/></svg>
              </span>
              <h2 class="card-title">${htmlEscape(t.remoteChatTitle)}</h2>
            </div>
            <p class="card-desc" id="js-rc-desc">${htmlEscape(t.remoteChatDesc)}</p>
          </div>
          <div class="card-foot">
            <span class="card-caps">${htmlEscape(t.remoteChatCaps)}</span>
            <span class="card-cta">
              <span id="js-rc-cta">${htmlEscape(t.remoteChatCta)}</span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>
            </span>
          </div>
        </a>

        <div class="portal-card is-slot" aria-hidden="true">
          <div class="card-head hg-hatch">
            <span class="kicker">[ ${htmlEscape(t.extSlotTag)} ]</span>
          </div>
          <div class="card-body">
            <div class="card-title-row">
              <span class="card-icon is-muted">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>
              </span>
              <h2 class="card-title" id="js-slot-title">${htmlEscape(t.extSlotTitle)}</h2>
            </div>
          </div>
        </div>
      </section>
    </main>
  </div>
  <script>
    (function () {
      var I18N = ${i18nPayload};
      var META = ${metaPayload};

      try {
        var u = new URL(window.location.href);
        var changed = false;
        if (u.searchParams.has("secret-key") || u.searchParams.has("secret_key") || u.searchParams.has("key")) {
          u.searchParams.delete("secret-key");
          u.searchParams.delete("secret_key");
          u.searchParams.delete("key");
          changed = true;
        }
        if (u.hash && u.hash.charAt(0) === "#") {
          var hp = new URLSearchParams(u.hash.slice(1));
          if (hp.has("k") || hp.has("secret-key") || hp.has("key")) {
            u.hash = "";
            changed = true;
          }
        }
        if (changed && window.history && window.history.replaceState) {
          window.history.replaceState(null, "", u.pathname + u.search);
        }
      } catch (_) {}

      function detectNavigatorLang() {
        if (typeof navigator !== "undefined" && navigator.language) {
          var nav = String(navigator.language).toLowerCase();
          if (nav.indexOf("zh") === 0) return "zh";
          if (nav.indexOf("ja") === 0) return "ja";
          if (nav.indexOf("en") === 0) return "en";
        }
        return "";
      }

      var THEME_ORDER = ["auto", "light", "dark"];
      var THEME_ICONS = {
        auto: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>',
        light: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
        dark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>'
      };

      function readThemeMode() {
        try {
          var v = localStorage.getItem("lmcp_ui_theme");
          if (v === "auto" || v === "light" || v === "dark") return v;
        } catch (_) {}
        return "auto";
      }

      var mqDark = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
      var currentThemeMode = readThemeMode();

      function syncThemeUi() {
        var mode = currentThemeMode;
        var isDark = mode === "dark" || (mode === "auto" && Boolean(mqDark && mqDark.matches));
        var root = document.documentElement;
        root.classList.toggle("dark", isDark);
        root.dataset.themeMode = mode;
        root.style.colorScheme = isDark ? "dark" : "light";
        var metaTheme = document.querySelector('meta[name="theme-color"]');
        if (metaTheme) metaTheme.setAttribute("content", isDark ? "#151412" : "#ffffff");

        var d = I18N[META.lang] || I18N.zh;
        var code = isDark ? (d.themeDarkCode || "ECLIPSE") : (d.themeLightCode || "ZENITH");
        var codeEl = document.getElementById("js-theme-code");
        if (codeEl) codeEl.textContent = "// " + code;

        var themeBtn = document.getElementById("js-theme-btn");
        if (themeBtn) {
          themeBtn.setAttribute("data-theme-mode", mode);
          var labels = { auto: d.themeAuto, light: d.themeLight, dark: d.themeDark };
          var hints = { auto: d.themeAutoHint, light: d.themeLightHint, dark: d.themeDarkHint };
          var next = THEME_ORDER[(THEME_ORDER.indexOf(mode) + 1) % THEME_ORDER.length];
          var tip = (d.themeSwitchTip || "{current} -> {next}").replace("{current}", hints[mode]).replace("{next}", hints[next]);
          themeBtn.setAttribute("title", tip);
          themeBtn.setAttribute("aria-label", tip);
          var lblEl = document.getElementById("js-theme-label");
          if (lblEl) lblEl.textContent = labels[mode];
          var iconEl = document.getElementById("js-theme-icon");
          if (iconEl) iconEl.innerHTML = THEME_ICONS[mode] || THEME_ICONS.auto;
          var dotsWrap = document.getElementById("js-theme-dots");
          if (dotsWrap) {
            var dots = dotsWrap.querySelectorAll(".theme-dot");
            for (var i = 0; i < dots.length; i++) {
              dots[i].classList.toggle("is-active", THEME_ORDER[i] === mode);
            }
          }
        }
      }

      function setText(id, val) {
        var el = document.getElementById(id);
        if (el) el.textContent = val;
      }

      function applyLang(nextPref) {
        var pref = String(nextPref || "").toLowerCase();
        if (pref === "auto") {
          META.langPref = "auto";
          var detected = detectNavigatorLang();
          META.lang = I18N[detected] ? detected : (I18N[META.lang] ? META.lang : "zh");
        } else {
          if (!I18N[pref]) return;
          META.lang = pref;
          META.langPref = pref;
        }
        var d = I18N[META.lang] || I18N.zh;
        document.documentElement.lang = META.lang === "zh" ? "zh-CN" : META.lang;
        document.title = d.pageTitle;
        setText("js-brand-name", d.brand);
        setText("js-portal-title", d.portalTitle);
        setText("js-lang-auto", d.langAuto);
        setText("js-logout-label", d.logout);
        setText("js-alias-label", d.deviceAliasLabel);
        setText("js-platform-label", d.platformLabel);
        setText("js-device-id-label", d.deviceIdLabel);
        setText("js-channel-label", d.channelLabel);
        setText("js-copy-device-id", d.copyId);
        setText("js-mode-label", META.connectionMode === "local" ? d.modeLocal : d.modeTunnel);
        setText("js-section-title", d.sectionTitle);
        setText("js-rc-desc", d.remoteChatDesc);
        setText("js-rc-cta", d.remoteChatCta);
        setText("js-slot-title", d.extSlotTitle);

        var btns = document.querySelectorAll(".lang-opt");
        for (var i = 0; i < btns.length; i++) {
          btns[i].setAttribute("aria-checked", btns[i].getAttribute("data-lang") === META.langPref ? "true" : "false");
        }
        syncThemeUi();
      }

      var btns = document.querySelectorAll(".lang-opt");
      for (var i = 0; i < btns.length; i++) {
        btns[i].addEventListener("click", function () {
          var val = this.getAttribute("data-lang");
          try { localStorage.setItem("lmcp_ui_lang", val); } catch (_) {}
          applyLang(val);
        });
      }

      var storedLang = "";
      try { storedLang = localStorage.getItem("lmcp_ui_lang") || ""; } catch (_) {}
      if (!META.hasExplicitLang && storedLang && (storedLang === "auto" || I18N[storedLang])) {
        applyLang(storedLang);
      } else if (!META.hasExplicitLang && META.langPref === "auto") {
        applyLang("auto");
      } else {
        syncThemeUi();
      }

      var themeBtn = document.getElementById("js-theme-btn");
      if (themeBtn) {
        themeBtn.addEventListener("click", function () {
          currentThemeMode = THEME_ORDER[(THEME_ORDER.indexOf(currentThemeMode) + 1) % THEME_ORDER.length];
          try { localStorage.setItem("lmcp_ui_theme", currentThemeMode); } catch (_) {}
          syncThemeUi();
        });
      }

      if (mqDark && mqDark.addEventListener) {
        mqDark.addEventListener("change", function () {
          if (currentThemeMode === "auto") syncThemeUi();
        });
      }

      window.addEventListener("storage", function (ev) {
        if (ev.key === "lmcp_ui_theme") {
          currentThemeMode = readThemeMode();
          syncThemeUi();
        } else if (ev.key === "lmcp_ui_lang") {
          applyLang(ev.newValue || META.langPref || "auto");
        }
      });

      var copyBtn = document.getElementById("js-copy-device-id");
      if (copyBtn && META.deviceId) {
        copyBtn.addEventListener("click", function () {
          var d = I18N[META.lang] || I18N.zh;
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(META.deviceId).then(function () {
              copyBtn.textContent = d.copiedId;
              setTimeout(function () { copyBtn.textContent = (I18N[META.lang] || I18N.zh).copyId; }, 1400);
            }).catch(function () {});
          }
        });
      }

      var logoutBtn = document.getElementById("js-logout-btn");
      if (logoutBtn) {
        logoutBtn.addEventListener("click", function () {
          var d = I18N[META.lang] || I18N.zh;
          logoutBtn.disabled = true;
          setText("js-logout-label", d.loggingOut);
          fetch("/api/ui/logout", { method: "POST", credentials: "same-origin" })
            .then(function () { window.location.reload(); })
            .catch(function () { window.location.reload(); });
        });
      }
    })();
  </script>
</body>
</html>`;
}
