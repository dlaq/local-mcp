import { htmlEscape } from "../core/auth-page.js";

const SHARE_SHELL_I18N = {
  zh: {
    pageTitle: "只读分享 · LocalMCP",
    loading: "正在载入只读会话...",
    disabledKicker: "403 // SHARE DISABLED",
    disabledHeading: "公开分享已关闭",
    disabledDesc: "该设备已在桌面端关闭“公开只读分享”总开关，当前分享链接已暂停访问。",
    notFoundKicker: "404 // SHARE UNAVAILABLE",
    notFoundHeading: "分享链接不可用",
    notFoundDesc: "该分享链接可能已过期、已被撤销，或地址不正确。",
    readonlyNote: "LocalMCP 只读分享页面，无法控制源设备。",
  },
  en: {
    pageTitle: "Shared Session · LocalMCP",
    loading: "Loading read-only conversation...",
    disabledKicker: "403 // SHARE DISABLED",
    disabledHeading: "Public Sharing Disabled",
    disabledDesc: "The host device turned off the Public Read-Only Sharing switch. Shared links are currently inaccessible.",
    notFoundKicker: "404 // SHARE UNAVAILABLE",
    notFoundHeading: "Share Link Unavailable",
    notFoundDesc: "This share link may have expired, been revoked, or is invalid.",
    readonlyNote: "LocalMCP read-only share view. Host device controls are inaccessible.",
  },
  ja: {
    pageTitle: "共有セッション · LocalMCP",
    loading: "閲覧専用セッションを読み込み中...",
    disabledKicker: "403 // SHARE DISABLED",
    disabledHeading: "公開共有は無効です",
    disabledDesc: "ホスト端末のデスクトップ設定で「公開閲覧共有」がオフになっています。",
    notFoundKicker: "404 // SHARE UNAVAILABLE",
    notFoundHeading: "共有リンクは利用できません",
    notFoundDesc: "このリンクは期限切れ、取り消し済み、または無効です。",
    readonlyNote: "LocalMCP 閲覧専用ページです。ホスト端末の操作はできません。",
  },
};

function resolveLang(lang) {
  const clean = String(lang || "zh").trim().toLowerCase();
  if (clean.startsWith("en")) return "en";
  if (clean.startsWith("ja")) return "ja";
  return "zh";
}

function assetWithVersion(assetPath, version) {
  const v = String(version || "").trim();
  return v ? `${assetPath}?v=${encodeURIComponent(v)}` : assetPath;
}

export const SHARE_PAGE_CSP =
  "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export function renderShareShellHtml({
  token = "",
  lang = "zh",
  serverName = "LocalMCP",
  assetVersion = "",
} = {}) {
  const l = resolveLang(lang);
  const t = SHARE_SHELL_I18N[l];
  const cssUrl = assetWithVersion("/assets/styles.css", assetVersion);
  const themeUrl = assetWithVersion("/assets/theme-init.js", assetVersion);
  const shareJsUrl = assetWithVersion("/assets/share.js", assetVersion);
  const faviconUrl = assetWithVersion("/assets/favicon.ico", assetVersion);

  return `<!DOCTYPE html>
<html lang="${htmlEscape(l)}" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="lmcp-share-token" content="${htmlEscape(token)}" />
  <meta name="lmcp-share-lang" content="${htmlEscape(l)}" />
  <meta name="lmcp-share-server" content="${htmlEscape(serverName)}" />
  <title>${htmlEscape(t.pageTitle)}</title>
  <link rel="icon" href="${htmlEscape(faviconUrl)}" />
  <link rel="stylesheet" href="${htmlEscape(cssUrl)}" />
  <script src="${htmlEscape(themeUrl)}"></script>
</head>
<body class="share-page-body">
  <div id="share-root" class="cockpit-shell share-cockpit">
    <div class="share-loading-state">
      <span class="status-dot" style="background:var(--gold)"></span>
      <span>${htmlEscape(t.loading)}</span>
    </div>
  </div>
  <script type="module" src="${htmlEscape(shareJsUrl)}"></script>
</body>
</html>`;
}

export function renderShareUnavailableHtml({
  reason = "not_found",
  lang = "zh",
  assetVersion = "",
} = {}) {
  const l = resolveLang(lang);
  const t = SHARE_SHELL_I18N[l];
  const isDisabled = reason === "disabled";
  const kicker = isDisabled ? t.disabledKicker : t.notFoundKicker;
  const heading = isDisabled ? t.disabledHeading : t.notFoundHeading;
  const desc = isDisabled ? t.disabledDesc : t.notFoundDesc;
  const cssUrl = assetWithVersion("/assets/styles.css", assetVersion);
  const themeUrl = assetWithVersion("/assets/theme-init.js", assetVersion);
  const faviconUrl = assetWithVersion("/assets/favicon.ico", assetVersion);

  return `<!DOCTYPE html>
<html lang="${htmlEscape(l)}" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${htmlEscape(heading)} · LocalMCP</title>
  <link rel="icon" href="${htmlEscape(faviconUrl)}" />
  <link rel="stylesheet" href="${htmlEscape(cssUrl)}" />
  <script src="${htmlEscape(themeUrl)}"></script>
</head>
<body class="share-page-body">
  <main class="share-unavailable-wrap">
    <section class="share-unavailable-card">
      <div class="share-unavailable-head">
        <span class="share-kicker">${htmlEscape(kicker)}</span>
      </div>
      <div class="share-unavailable-body">
        <h1 class="share-unavailable-title">${htmlEscape(heading)}</h1>
        <p class="share-unavailable-desc">${htmlEscape(desc)}</p>
        <div class="share-unavailable-foot">${htmlEscape(t.readonlyNote)}</div>
      </div>
    </section>
  </main>
</body>
</html>`;
}
