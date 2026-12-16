import { htmlEscape } from "./auth-page.js";

const NOT_FOUND_I18N = {
  zh: {
    pageTitle: "404 · 页面不存在 · LocalMCP",
    brand: "LocalMCP",
    pageSubTitle: "404",
    kicker: "404 // NOT FOUND",
    statusBadge: "HTTP 404",
    heading: "页面不存在",
    desc: "当前地址未对应任何有效页面或入口已迁移。请返回首页服务门户完成登录并进入工作台。",
    pathLabel: "请求路径",
    homeBtn: "返回首页门户",
    homeHint: "前往 / 完成密钥验证或访问远程工作台",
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
    pageTitle: "404 · Page Not Found · LocalMCP",
    brand: "LocalMCP",
    pageSubTitle: "404",
    kicker: "404 // NOT FOUND",
    statusBadge: "HTTP 404",
    heading: "Page Not Found",
    desc: "This URL does not match any active page or entry route. Return to the Service Portal to sign in and continue.",
    pathLabel: "Requested Path",
    homeBtn: "Back to Home Portal",
    homeHint: "Open / to sign in or launch Remote Chat",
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
    pageTitle: "404 · ページが見つかりません · LocalMCP",
    brand: "LocalMCP",
    pageSubTitle: "404",
    kicker: "404 // NOT FOUND",
    statusBadge: "HTTP 404",
    heading: "ページが見つかりません",
    desc: "指定された URL に一致するページが見つからないか、エントリが移行済みです。サービスポータルへ戻ってログインしてください。",
    pathLabel: "リクエストパス",
    homeBtn: "ポータルホームへ戻る",
    homeHint: "/ からキー認証またはリモート作業台へ進みます",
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

export function renderNotFoundPageHtml({
  lang = "zh",
  langPref = "auto",
  hasExplicitLang = false,
  serverName = "LocalMCP",
  requestPath = "/",
  assetVersion = "",
} = {}) {
  const resolvedLang = NOT_FOUND_I18N[lang] ? lang : "zh";
  const t = NOT_FOUND_I18N[resolvedLang];
  const normalizedPref = ["auto", "zh", "en", "ja"].includes(String(langPref || "").toLowerCase())
    ? String(langPref || "").toLowerCase()
    : "auto";
  const cleanPath = String(requestPath || "/").split(/[?#]/, 1)[0] || "/";
  const ver = String(assetVersion || "").trim();
  const assetUrl = (p) => (ver ? `${p}?v=${encodeURIComponent(ver)}` : p);

  const i18nPayload = JSON.stringify(NOT_FOUND_I18N).replaceAll("</", "<\\/");
  const metaPayload = JSON.stringify({
    lang: resolvedLang,
    langPref: normalizedPref,
    hasExplicitLang: Boolean(hasExplicitLang),
    serverName: String(serverName || "LocalMCP"),
    requestPath: cleanPath,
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
      --dot-inactive: rgba(22, 21, 19, 0.22);
      --grid-line: rgba(22, 21, 19, 0.032);
      --hatch-line: rgba(22, 21, 19, 0.045);
      --shadow: 0 10px 28px -16px rgba(22, 21, 19, 0.14);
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
      --dot-inactive: rgba(242, 239, 233, 0.22);
      --grid-line: rgba(242, 239, 233, 0.022);
      --hatch-line: rgba(242, 239, 233, 0.04);
      --shadow: 0 14px 34px -16px rgba(0, 0, 0, 0.72);
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme-mode="light"]) {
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
        --dot-inactive: rgba(242, 239, 233, 0.22);
        --grid-line: rgba(242, 239, 233, 0.022);
        --hatch-line: rgba(242, 239, 233, 0.04);
        --shadow: 0 14px 34px -16px rgba(0, 0, 0, 0.72);
      }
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
    .nf-shell {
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
      text-decoration: none;
      color: inherit;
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
      gap: 8px;
      flex-shrink: 0;
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    .lang-seg {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: 2px;
      overflow: hidden;
      background: var(--elevated);
      flex-shrink: 0;
    }
    .lang-opt {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1;
      padding: 7px 9px;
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
      height: 30px;
      padding: 0 10px;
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
      gap: 6px;
      white-space: nowrap;
      flex-shrink: 0;
      cursor: pointer;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .ctl-btn:hover { border-color: var(--gold); }
    .ctl-btn svg { width: 14px; height: 14px; flex-shrink: 0; }
    .theme-dots { display: inline-flex; align-items: center; gap: 3px; }
    .theme-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--dot-inactive); }
    .theme-dot.is-active { background: var(--gold); }

    .nf-main {
      flex: 1;
      width: 100%;
      max-width: 640px;
      margin: 0 auto;
      padding: 36px 20px calc(36px + env(safe-area-inset-bottom, 0px));
      display: flex;
      align-items: center;
      justify-content: center;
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
    .error-panel {
      width: 100%;
      background: var(--card);
      border: 1px solid var(--border);
      border-top: 2px solid var(--gold);
      border-radius: 3px;
      box-shadow: var(--shadow);
      overflow: hidden;
    }
    .panel-head {
      padding: 10px 18px;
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
    .status-badge {
      padding: 2px 9px;
      border-radius: 2px;
      background: var(--gold-soft);
      border: 1px solid var(--border);
      color: var(--fg);
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 600;
    }
    .panel-body {
      padding: 26px 22px 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .code-row {
      display: flex;
      align-items: baseline;
      gap: 14px;
      flex-wrap: wrap;
    }
    .error-code {
      font-family: var(--font-display);
      font-size: 46px;
      font-weight: 700;
      line-height: 1;
      letter-spacing: -0.02em;
      color: var(--gold);
    }
    .error-heading {
      margin: 0;
      font-family: var(--font-display);
      font-size: 22px;
      font-weight: 600;
      line-height: 1.25;
      color: var(--fg);
    }
    .error-desc {
      margin: 0;
      font-size: 14px;
      line-height: 1.6;
      color: var(--muted);
    }
    .path-box {
      padding: 10px 12px;
      border-radius: 2px;
      background: var(--elevated);
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      min-width: 0;
    }
    .path-label {
      font-size: 13px;
      color: var(--muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .path-value {
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 600;
      color: var(--fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .panel-foot {
      padding: 14px 22px;
      border-top: 1px solid var(--border);
      background: var(--elevated);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      flex-wrap: wrap;
    }
    .home-hint {
      font-size: 13px;
      color: var(--muted);
    }
    .cta-btn {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 9px 16px;
      border-radius: 2px;
      background: var(--gold);
      color: var(--gold-ink);
      text-decoration: none;
      font-size: 14px;
      font-weight: 600;
      line-height: 1.1;
      white-space: nowrap;
      flex-shrink: 0;
      transition: background-color 140ms ease, transform 120ms ease;
    }
    .cta-btn:hover {
      background: var(--gold-hover);
      transform: translateY(-1px);
    }
    .cta-btn svg { width: 15px; height: 15px; flex-shrink: 0; }

    @media (max-width: 639px) {
      .topbar {
        padding: calc(8px + env(safe-area-inset-top, 0px)) 12px 8px;
        flex-wrap: wrap;
        row-gap: 8px;
      }
      .brand-code, .brand-title-suffix { display: none; }
      .topbar-actions { width: 100%; justify-content: space-between; gap: 6px; }
      .nf-main { padding: 18px 12px calc(24px + env(safe-area-inset-bottom, 0px)); }
      .panel-body { padding: 20px 16px 18px; }
      .panel-foot { padding: 12px 16px; }
      .cta-btn { width: 100%; justify-content: center; }
      .lang-opt { padding: 6px 7px; }
      .ctl-btn { height: 28px; padding: 0 8px; }
    }
  </style>
</head>
<body>
  <div class="nf-shell">
    <header class="topbar">
      <a href="/" class="brand-group" title="LocalMCP">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>
        </span>
        <span class="brand-title"><span id="js-brand-name">${htmlEscape(t.brand)}</span><span class="brand-title-suffix"> · <span id="js-sub-title">${htmlEscape(t.pageSubTitle)}</span></span></span>
        <span class="brand-code" id="js-theme-code">// ${htmlEscape(t.themeLightCode)}</span>
      </a>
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
      </div>
    </header>

    <main class="nf-main">
      <section class="error-panel" aria-labelledby="js-nf-heading">
        <div class="panel-head hg-hatch">
          <span class="kicker" id="js-nf-kicker">[ ${htmlEscape(t.kicker)} ]</span>
          <span class="status-badge" id="js-nf-badge">${htmlEscape(t.statusBadge)}</span>
        </div>
        <div class="panel-body">
          <div class="code-row">
            <span class="error-code" aria-hidden="true">404</span>
            <h1 class="error-heading" id="js-nf-heading">${htmlEscape(t.heading)}</h1>
          </div>
          <p class="error-desc" id="js-nf-desc">${htmlEscape(t.desc)}</p>
          <div class="path-box">
            <span class="path-label" id="js-nf-path-label">${htmlEscape(t.pathLabel)}</span>
            <span class="path-value">${htmlEscape(cleanPath)}</span>
          </div>
        </div>
        <div class="panel-foot">
          <span class="home-hint" id="js-nf-hint">${htmlEscape(t.homeHint)}</span>
          <a href="/" class="cta-btn" id="js-home-btn">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
            <span id="js-home-btn-label">${htmlEscape(t.homeBtn)}</span>
          </a>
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
        setText("js-lang-auto", d.langAuto);
        setText("js-nf-heading", d.heading);
        setText("js-nf-desc", d.desc);
        setText("js-nf-path-label", d.pathLabel);
        setText("js-nf-hint", d.homeHint);
        setText("js-home-btn-label", d.homeBtn);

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
    })();
  </script>
</body>
</html>`;
}
