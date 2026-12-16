import { htmlEscape } from "./auth-page.js";
import { parseLocalMcpUri } from "../peers/uri.js";

const JOIN_I18N = {
  zh: {
    pageTitle: "设备互联接入 · LocalMCP",
    brand: "LocalMCP",
    pageSubTitle: "设备接入",
    kicker: "PEER // JOIN",
    statusReady: "READY",
    statusInvalid: "INVALID",
    statusNeedCode: "INPUT",
    headingValid: "检测到设备配对请求",
    headingEmpty: "输入或粘贴配对口令",
    headingInvalid: "配对口令无效或不受支持",
    descValid: "正在尝试唤醒桌面端 LocalMCP 完成设备关联。如未自动弹出客户端，请使用下方操作继续。",
    descEmpty: "粘贴以 localmcp://join/ 开头的配对链接或短口令，即可快速关联目标设备。",
    descInvalid: "当前链接缺少有效配对口令或包含非法字符，请核对来源后重新粘贴。",
    targetHostLabel: "目标节点",
    deviceIdLabel: "设备 ID",
    codeLabel: "配对口令",
    uriLabel: "协议地址",
    openDesktopBtn: "打开 LocalMCP 客户端",
    openWebBtn: "在当前网页工作台直接接入",
    copyBtn: "一键复制配对口令",
    copiedBtn: "已复制",
    inputPlaceholder: "粘贴 localmcp://join/... 或配对口令",
    parseBtn: "识别口令",
    autoAttemptHint: "已尝试唤醒本地客户端；若浏览器未弹窗，请点击下方按钮或直接复制口令。",
    connectingWeb: "正在请求接入...",
    webJoinedHint: "已提交关联请求，正在跳转网页工作台...",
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
    pageTitle: "Device Pairing · LocalMCP",
    brand: "LocalMCP",
    pageSubTitle: "Peer Join",
    kicker: "PEER // JOIN",
    statusReady: "READY",
    statusInvalid: "INVALID",
    statusNeedCode: "INPUT",
    headingValid: "Device Pairing Request",
    headingEmpty: "Enter or Paste Pairing Link",
    headingInvalid: "Invalid Pairing Link",
    descValid: "Attempting to open the LocalMCP desktop app to pair this device. Use the fallback actions below if nothing opens.",
    descEmpty: "Paste a localmcp://join/... link or pairing code to connect this device.",
    descInvalid: "This pairing link is malformed or contains unsupported parameters. Paste a valid pairing link below.",
    targetHostLabel: "Target Node",
    deviceIdLabel: "Device ID",
    codeLabel: "Pairing Code",
    uriLabel: "Protocol URI",
    openDesktopBtn: "Open LocalMCP Desktop",
    openWebBtn: "Connect in Web Workbench",
    copyBtn: "Copy Pairing Link",
    copiedBtn: "Copied",
    inputPlaceholder: "Paste localmcp://join/... or pairing code",
    parseBtn: "Load",
    autoAttemptHint: "Attempted desktop launch; click below or copy the pairing URI manually.",
    connectingWeb: "Connecting...",
    webJoinedHint: "Join dispatched, opening Web Workbench...",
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
    pageTitle: "デバイス連携 · LocalMCP",
    brand: "LocalMCP",
    pageSubTitle: "連携",
    kicker: "PEER // JOIN",
    statusReady: "READY",
    statusInvalid: "INVALID",
    statusNeedCode: "INPUT",
    headingValid: "デバイスペアリング要求",
    headingEmpty: "ペアリングリンクを入力",
    headingInvalid: "無効なペアリングリンク",
    descValid: "LocalMCP デスクトップアプリを起動してデバイスを関連付けています。開かない場合は下の操作をご利用ください。",
    descEmpty: "localmcp://join/... 形式のリンクまたはペアリングコードを貼り付けてください。",
    descInvalid: "リンクの形式が正しくないか、不正な文字が含まれています。有効なリンクを貼り直してください。",
    targetHostLabel: "対象ノード",
    deviceIdLabel: "デバイス ID",
    codeLabel: "ペアリングコード",
    uriLabel: "プロトコル URI",
    openDesktopBtn: "LocalMCP アプリを開く",
    openWebBtn: "現在の Web 作業台で接続",
    copyBtn: "ペアリング URI をコピー",
    copiedBtn: "コピー済み",
    inputPlaceholder: "localmcp://join/... またはコードを貼り付け",
    parseBtn: "読み込む",
    autoAttemptHint: "デスクトップ起動を試行しました。反応がない場合は下のボタンまたはコピーをご利用ください。",
    connectingWeb: "接続中...",
    webJoinedHint: "接続リクエストを送信しました。作業台を開きます...",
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

export function resolveJoinPagePayload({ requestOrigin = "", pathname = "/join", searchParams = null } = {}) {
  const cleanPath = String(pathname || "/join").split(/[?#]/, 1)[0];
  const segments = cleanPath.split("/").filter(Boolean);
  const rawUriParam = searchParams?.get?.("uri") || "";
  const queryStr = searchParams ? searchParams.toString() : "";

  if (rawUriParam) {
    const parsed = parseLocalMcpUri(rawUriParam, { fallbackOrigin: requestOrigin });
    return {
      hasInput: true,
      valid: parsed.ok,
      parsed: parsed.ok ? parsed : null,
      error: parsed.ok ? "" : parsed.error,
    };
  }

  const hasPathPayload = segments[0] === "join" && segments.length >= 2;
  const hasQueryPayload = Boolean(
    searchParams &&
      (searchParams.get("code") ||
        searchParams.get("token") ||
        searchParams.get("p") ||
        searchParams.get("payload") ||
        searchParams.get("deviceId"))
  );

  if (!hasPathPayload && !hasQueryPayload) {
    return {
      hasInput: false,
      valid: false,
      parsed: null,
      error: "",
    };
  }

  if (segments.length > 2) {
    return {
      hasInput: true,
      valid: false,
      parsed: null,
      error: "unsupported_web_route",
    };
  }

  const base = requestOrigin || "https://local.invalid";
  const candidateUrl = `${base}${cleanPath}${queryStr ? `?${queryStr}` : ""}`;
  const parsed = parseLocalMcpUri(candidateUrl, { fallbackOrigin: requestOrigin });
  return {
    hasInput: true,
    valid: parsed.ok,
    parsed: parsed.ok ? parsed : null,
    error: parsed.ok ? "" : parsed.error,
  };
}

export function renderJoinPageHtml({
  lang = "zh",
  langPref = "auto",
  hasExplicitLang = false,
  serverName = "LocalMCP",
  assetVersion = "",
  requestOrigin = "",
  pathname = "/join",
  searchParams = null,
  autoLaunch = true,
} = {}) {
  const resolvedLang = JOIN_I18N[lang] ? lang : "zh";
  const t = JOIN_I18N[resolvedLang];
  const normalizedPref = ["auto", "zh", "en", "ja"].includes(String(langPref || "").toLowerCase())
    ? String(langPref || "").toLowerCase()
    : "auto";
  const ver = String(assetVersion || "").trim();
  const assetUrl = (p) => (ver ? `${p}?v=${encodeURIComponent(ver)}` : p);

  const state = resolveJoinPagePayload({ requestOrigin, pathname, searchParams });
  const parsed = state.parsed;
  const isValid = Boolean(state.valid && parsed);
  const isInvalid = Boolean(state.hasInput && !isValid);
  const noAuto = searchParams?.get?.("noauto") === "1";

  const statusText = isValid ? t.statusReady : isInvalid ? t.statusInvalid : t.statusNeedCode;
  const headingText = isValid ? t.headingValid : isInvalid ? t.headingInvalid : t.headingEmpty;
  const descText = isValid ? t.descValid : isInvalid ? t.descInvalid : t.descEmpty;

  const targetHostText = isValid ? parsed.name || parsed.host || parsed.origin || serverName : "";
  const deviceIdText = isValid ? parsed.deviceId || "" : "";
  const codeText = isValid ? parsed.code || "" : "";
  const protocolUri = isValid ? parsed.protocolUri : "";
  const webWorkbenchHref = isValid
    ? `/remote/chat?join=${encodeURIComponent(protocolUri)}`
    : "/remote/chat";

  const i18nPayload = JSON.stringify(JOIN_I18N).replaceAll("</", "<\\/");
  const metaPayload = JSON.stringify({
    lang: resolvedLang,
    langPref: normalizedPref,
    hasExplicitLang: Boolean(hasExplicitLang),
    serverName: String(serverName || "LocalMCP"),
    hasInput: state.hasInput,
    valid: isValid,
    invalid: isInvalid,
    protocolUri,
    autoLaunch: Boolean(autoLaunch && isValid && !noAuto),
    requestOrigin: String(requestOrigin || ""),
  }).replaceAll("</", "<\\/");

  return {
    statusCode: isInvalid ? 400 : 200,
    valid: isValid,
    protocolUri,
    html: `<!doctype html>
<html lang="${resolvedLang === "zh" ? "zh-CN" : htmlEscape(resolvedLang)}" class="dark">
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
        var mode = raw === "auto" || raw === "light" || raw === "dark" ? raw : "dark";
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
      --err: #d13838;
      --err-soft: rgba(209, 56, 56, 0.10);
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
      --err: #e55353;
      --err-soft: rgba(229, 83, 83, 0.14);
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
    .join-shell { min-height: 100dvh; display: flex; flex-direction: column; }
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
    .brand-title-suffix { color: var(--muted); font-weight: 500; }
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
    }
    .ctl-btn:hover { border-color: var(--gold); }
    .ctl-btn svg { width: 14px; height: 14px; flex-shrink: 0; }
    .theme-dots { display: inline-flex; align-items: center; gap: 3px; }
    .theme-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--dot-inactive); }
    .theme-dot.is-active { background: var(--gold); }
    .join-main {
      flex: 1;
      width: 100%;
      max-width: 620px;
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
    .join-card {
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
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 9px;
      border-radius: 2px;
      border: 1px solid var(--border);
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 600;
      background: var(--ok-soft);
      color: var(--ok);
    }
    .status-badge.is-invalid {
      background: var(--err-soft);
      color: var(--err);
    }
    .status-badge.is-input {
      background: var(--gold-soft);
      color: var(--fg);
    }
    .panel-body {
      padding: 22px 20px 20px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .title-row {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .title-icon {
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
    .title-icon svg { width: 17px; height: 17px; }
    .join-heading {
      margin: 0;
      font-family: var(--font-display);
      font-size: 19px;
      font-weight: 600;
      line-height: 1.3;
    }
    .join-desc {
      margin: 0;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted);
    }
    .meta-table {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px 14px;
      border: 1px solid var(--border);
      border-radius: 3px;
      background: var(--elevated);
    }
    .join-device-pill {
      display: flex;
      align-items: center;
      gap: 10px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
    }
    .join-device-avatar {
      width: 34px;
      height: 34px;
      border-radius: 3px;
      background: var(--gold);
      color: var(--gold-ink);
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .meta-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
      font-size: 13px;
    }
    .meta-label { color: var(--muted); flex-shrink: 0; }
    .meta-val {
      font-family: var(--font-mono);
      font-weight: 600;
      color: var(--fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      user-select: all;
      min-width: 0;
    }
    .manual-form {
      display: flex;
      gap: 8px;
      align-items: stretch;
    }
    .manual-input {
      flex: 1;
      min-width: 0;
      height: 36px;
      padding: 0 11px;
      border: 1px solid var(--border-strong);
      border-radius: 2px;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font-mono);
      font-size: 13.5px;
      outline: none;
    }
    .manual-input:focus { border-color: var(--gold); }
    .actions-col {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .actions-secondary {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }
    .btn {
      appearance: none;
      height: 36px;
      padding: 0 14px;
      border-radius: 2px;
      border: 1px solid var(--border-strong);
      background: var(--elevated);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 13.5px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    .btn:hover:not(:disabled) { border-color: var(--gold); }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn svg { width: 15px; height: 15px; flex-shrink: 0; }
    .btn-gold {
      background: var(--gold);
      color: var(--gold-ink);
      border-color: rgba(22, 21, 19, 0.14);
    }
    .btn-gold:hover:not(:disabled) { background: var(--gold-hover); }
    .panel-foot {
      padding: 11px 18px;
      border-top: 1px solid var(--border);
      background: var(--elevated);
      font-size: 13px;
      color: var(--muted);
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
      .lang-seg { grid-column: 1 / -1; width: 100%; }
      .ctl-btn { width: 100%; }
      .join-main { padding: 18px 12px calc(24px + env(safe-area-inset-bottom, 0px)); }
      .panel-body { padding: 18px 14px 16px; }
      .actions-secondary { grid-template-columns: 1fr; }
      .manual-form { flex-direction: column; }
    }
  </style>
</head>
<body>
  <div class="join-shell">
    <header class="topbar">
      <a href="/" class="brand-group" title="LocalMCP">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>
        </span>
        <span class="brand-title"><span id="js-brand-name">${htmlEscape(t.brand)}</span><span class="brand-title-suffix"> · <span id="js-sub-title">${htmlEscape(t.pageSubTitle)}</span></span></span>
        <span class="brand-code" id="js-theme-code">// ${htmlEscape(t.themeDarkCode)}</span>
      </a>
      <div class="topbar-actions">
        <div class="lang-seg" role="radiogroup" aria-label="Language">
          <button type="button" class="lang-opt" role="radio" data-lang="auto" aria-checked="${normalizedPref === "auto" ? "true" : "false"}"><span id="js-lang-auto">${htmlEscape(t.langAuto)}</span></button>
          <button type="button" class="lang-opt" role="radio" data-lang="zh" aria-checked="${normalizedPref === "zh" ? "true" : "false"}">中文</button>
          <button type="button" class="lang-opt" role="radio" data-lang="en" aria-checked="${normalizedPref === "en" ? "true" : "false"}">EN</button>
          <button type="button" class="lang-opt" role="radio" data-lang="ja" aria-checked="${normalizedPref === "ja" ? "true" : "false"}">日本語</button>
        </div>
        <button type="button" class="ctl-btn" id="js-theme-btn" data-theme-mode="dark" title="${htmlEscape(t.themeDarkHint)}" aria-label="${htmlEscape(t.themeDarkHint)}">
          <span id="js-theme-icon" aria-hidden="true"></span>
          <span id="js-theme-label">${htmlEscape(t.themeDark)}</span>
          <span class="theme-dots" id="js-theme-dots" aria-hidden="true">
            <span class="theme-dot"></span><span class="theme-dot"></span><span class="theme-dot is-active"></span>
          </span>
        </button>
      </div>
    </header>

    <main class="join-main">
      <section class="join-card" aria-labelledby="js-join-heading">
        <div class="panel-head hg-hatch">
          <span class="kicker" id="js-join-kicker">[ ${htmlEscape(t.kicker)} ]</span>
          <span class="status-badge${isInvalid ? " is-invalid" : isValid ? "" : " is-input"}" id="js-join-status">${htmlEscape(statusText)}</span>
        </div>
        <div class="panel-body">
          <div class="title-row">
            <span class="title-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/></svg>
            </span>
            <h1 class="join-heading" id="js-join-heading">${htmlEscape(headingText)}</h1>
          </div>
          <p class="join-desc" id="js-join-desc">${htmlEscape(descText)}</p>

          ${
            isValid
              ? `<div class="meta-table">
                  ${targetHostText ? `<div class="join-device-pill"><span class="join-device-avatar" aria-hidden="true">${htmlEscape(String(targetHostText).slice(0, 2).toUpperCase())}</span><div class="meta-row" style="flex:1;min-width:0;"><span class="meta-label" id="js-lbl-host">${htmlEscape(t.targetHostLabel)}</span><span class="meta-val">${htmlEscape(targetHostText)}</span></div></div>` : ""}
                  ${deviceIdText ? `<div class="meta-row"><span class="meta-label" id="js-lbl-device">${htmlEscape(t.deviceIdLabel)}</span><span class="meta-val">${htmlEscape(deviceIdText)}</span></div>` : ""}
                  ${codeText ? `<div class="meta-row"><span class="meta-label" id="js-lbl-code">${htmlEscape(t.codeLabel)}</span><span class="meta-val">${htmlEscape(codeText)}</span></div>` : ""}
                  <div class="meta-row"><span class="meta-label" id="js-lbl-uri">${htmlEscape(t.uriLabel)}</span><span class="meta-val" id="js-protocol-uri">${htmlEscape(protocolUri)}</span></div>
                </div>
                <div class="actions-col">
                  <a href="${htmlEscape(protocolUri)}" class="btn btn-gold" id="js-open-desktop">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" x2="21" y1="14" y2="3"/></svg>
                    <span id="js-open-desktop-lbl">${htmlEscape(t.openDesktopBtn)}</span>
                  </a>
                  <div class="actions-secondary">
                    <button type="button" class="btn" id="js-open-web" data-web-href="${htmlEscape(webWorkbenchHref)}">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" x2="22" y1="12" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
                      <span id="js-open-web-lbl">${htmlEscape(t.openWebBtn)}</span>
                    </button>
                    <button type="button" class="btn" id="js-copy-uri">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                      <span id="js-copy-uri-lbl">${htmlEscape(t.copyBtn)}</span>
                    </button>
                  </div>
                </div>`
              : `<form class="manual-form" id="js-manual-join-form" action="/join" method="GET">
                  <input type="text" class="manual-input" id="js-manual-join-input" name="code" placeholder="${htmlEscape(t.inputPlaceholder)}" autocomplete="off" spellcheck="false" required />
                  <button type="submit" class="btn btn-gold" id="js-manual-parse-btn">${htmlEscape(t.parseBtn)}</button>
                </form>`
          }
        </div>
        <div class="panel-foot" id="js-join-foot">${htmlEscape(isValid ? t.autoAttemptHint : serverName)}</div>
      </section>
    </main>
  </div>
  <script>
    (function () {
      var I18N = ${i18nPayload};
      var META = ${metaPayload};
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
        return "dark";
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
        var codeEl = document.getElementById("js-theme-code");
        if (codeEl) codeEl.textContent = "// " + (isDark ? d.themeDarkCode : d.themeLightCode);
        var themeBtn = document.getElementById("js-theme-btn");
        if (themeBtn) {
          themeBtn.setAttribute("data-theme-mode", mode);
          var labels = { auto: d.themeAuto, light: d.themeLight, dark: d.themeDark };
          var hints = { auto: d.themeAutoHint, light: d.themeLightHint, dark: d.themeDarkHint };
          var next = THEME_ORDER[(THEME_ORDER.indexOf(mode) + 1) % THEME_ORDER.length];
          var tip = (d.themeSwitchTip || "{current} -> {next}").replace("{current}", hints[mode]).replace("{next}", hints[next]);
          themeBtn.setAttribute("title", tip);
          themeBtn.setAttribute("aria-label", tip);
          var lbl = document.getElementById("js-theme-label");
          if (lbl) lbl.textContent = labels[mode];
          var icon = document.getElementById("js-theme-icon");
          if (icon) icon.innerHTML = THEME_ICONS[mode] || THEME_ICONS.dark;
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
        if (el && val !== undefined) el.textContent = val;
      }

      function detectNavigatorLang() {
        if (typeof navigator !== "undefined" && navigator.language) {
          var nav = String(navigator.language).toLowerCase();
          if (nav.indexOf("zh") === 0) return "zh";
          if (nav.indexOf("ja") === 0) return "ja";
          if (nav.indexOf("en") === 0) return "en";
        }
        return "";
      }

      function applyLang(nextPref) {
        var pref = String(nextPref || "").toLowerCase();
        if (pref === "auto") {
          META.langPref = "auto";
          var det = detectNavigatorLang();
          META.lang = I18N[det] ? det : (I18N[META.lang] ? META.lang : "zh");
        } else if (I18N[pref]) {
          META.lang = pref;
          META.langPref = pref;
        }
        var d = I18N[META.lang] || I18N.zh;
        document.documentElement.lang = META.lang === "zh" ? "zh-CN" : META.lang;
        document.title = d.pageTitle;
        setText("js-brand-name", d.brand);
        setText("js-sub-title", d.pageSubTitle);
        setText("js-lang-auto", d.langAuto);
        setText("js-join-status", META.valid ? d.statusReady : META.invalid ? d.statusInvalid : d.statusNeedCode);
        setText("js-join-heading", META.valid ? d.headingValid : META.invalid ? d.headingInvalid : d.headingEmpty);
        setText("js-join-desc", META.valid ? d.descValid : META.invalid ? d.descInvalid : d.descEmpty);
        setText("js-lbl-host", d.targetHostLabel);
        setText("js-lbl-device", d.deviceIdLabel);
        setText("js-lbl-code", d.codeLabel);
        setText("js-lbl-uri", d.uriLabel);
        setText("js-open-desktop-lbl", d.openDesktopBtn);
        setText("js-open-web-lbl", d.openWebBtn);
        setText("js-copy-uri-lbl", d.copyBtn);
        setText("js-manual-parse-btn", d.parseBtn);
        var inp = document.getElementById("js-manual-join-input");
        if (inp) inp.placeholder = d.inputPlaceholder;
        if (META.valid) setText("js-join-foot", d.autoAttemptHint);
        var btns = document.querySelectorAll(".lang-opt");
        for (var i = 0; i < btns.length; i++) {
          btns[i].setAttribute("aria-checked", btns[i].getAttribute("data-lang") === META.langPref ? "true" : "false");
        }
        syncThemeUi();
      }

      var langBtns = document.querySelectorAll(".lang-opt");
      for (var i = 0; i < langBtns.length; i++) {
        langBtns[i].addEventListener("click", function () {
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

      var copyBtn = document.getElementById("js-copy-uri");
      if (copyBtn && META.protocolUri) {
        copyBtn.addEventListener("click", function () {
          var d = I18N[META.lang] || I18N.zh;
          var done = function () {
            setText("js-copy-uri-lbl", d.copiedBtn);
            setTimeout(function () { setText("js-copy-uri-lbl", d.copyBtn); }, 1500);
          };
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(META.protocolUri).then(done).catch(done);
          } else {
            var ta = document.createElement("textarea");
            ta.value = META.protocolUri;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand("copy"); } catch (_) {}
            ta.remove();
            done();
          }
        });
      }

      var webBtn = document.getElementById("js-open-web");
      if (webBtn && META.protocolUri) {
        webBtn.addEventListener("click", function () {
          var d = I18N[META.lang] || I18N.zh;
          var targetHref = webBtn.getAttribute("data-web-href") || "/remote/chat";
          webBtn.disabled = true;
          setText("js-open-web-lbl", d.connectingWeb);
          fetch("/api/peers/join", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ uri: META.protocolUri }),
          }).then(function (res) {
            if (res.ok) {
              setText("js-join-foot", d.webJoinedHint);
              window.location.assign("/remote/chat");
              return;
            }
            window.location.assign(targetHref);
          }).catch(function () {
            window.location.assign(targetHref);
          });
        });
      }

      var manualForm = document.getElementById("js-manual-join-form");
      var manualInput = document.getElementById("js-manual-join-input");
      if (manualForm && manualInput) {
        manualForm.addEventListener("submit", function (ev) {
          var raw = String(manualInput.value || "").trim();
          if (!raw) return;
          if (/^localmcp:\\/\\//i.test(raw) || /^https?:\\/\\//i.test(raw)) {
            ev.preventDefault();
            window.location.assign("/join?uri=" + encodeURIComponent(raw));
          }
        });
      }

      if (META.autoLaunch && META.protocolUri && !(typeof navigator !== "undefined" && navigator.webdriver)) {
        setTimeout(function () {
          try {
            window.location.assign(META.protocolUri);
          } catch (_) {}
        }, 120);
      }
    })();
  </script>
</body>
</html>`,
  };
}
