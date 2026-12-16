import { getUiCopy } from "/assets/copy.js";
import { escHtml as esc, renderMarkdown } from "/assets/markdown.js";
import { highlightCode } from "/assets/syntax-highlight.js";
import {
  getUserMessageCollapseKey,
  shouldCollapseUserMessage,
} from "/assets/user-message-collapse.js";

globalThis.__lmcpHighlightCode = highlightCode;

const ICON_ATTR =
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';

const ICONS = {
  terminal: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line></svg>`,
  sun: `<svg width="15" height="15" ${ICON_ATTR}><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path></svg>`,
  moon: `<svg width="15" height="15" ${ICON_ATTR}><path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"></path></svg>`,
  panelRight: `<svg width="15" height="15" ${ICON_ATTR}><rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="15" y1="4" x2="15" y2="20"></line></svg>`,
  file: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`,
  fileEdit: `<svg width="14" height="14" ${ICON_ATTR}><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>`,
  search: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>`,
  globe: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>`,
  agent: `<svg width="14" height="14" ${ICON_ATTR}><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect></svg>`,
  tool: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg>`,
  image: `<svg width="14" height="14" ${ICON_ATTR}><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>`,
  download: `<svg width="14" height="14" ${ICON_ATTR}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`,
  close: `<svg width="15" height="15" ${ICON_ATTR}><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`,
  chevronRight: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="9 18 15 12 9 6"></polyline></svg>`,
  chevronDown: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="6 9 12 15 18 9"></polyline></svg>`,
  chevronUp: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="18 15 12 9 6 15"></polyline></svg>`,
  layers: `<svg width="14" height="14" ${ICON_ATTR}><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>`,
  copy: `<svg width="13" height="13" ${ICON_ATTR}><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`,
  code: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`,
  eye: `<svg width="14" height="14" ${ICON_ATTR}><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`,
  back: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="15 18 9 12 15 6"></polyline></svg>`,
};

const token = document.querySelector('meta[name="lmcp-share-token"]')?.getAttribute("content") || "";
const initialLang = document.querySelector('meta[name="lmcp-share-lang"]')?.getAttribute("content") || "zh";
const copyBundle = getUiCopy(initialLang);
const S = copyBundle.share || {};
const sessCopy = copyBundle.session || {};
const wbCopy = copyBundle.workbench || {};

const state = {
  loading: true,
  error: "",
  errorCode: "",
  share: null,
  rightOpen: false,
  rightTab: "list",
  artifactFilter: "",
  activeArtifactId: "",
  activeArtifactLine: 0,
  activeArtifactEndLine: 0,
  artifactLoading: false,
  artifactError: "",
  artifactData: null,
  artifactViewTab: "preview",
  expandedGroups: new Set(),
  expandedUserMessages: new Set(),
  lastUpdatedAt: "",
  pollTimer: null,
};

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatExpiry(iso) {
  if (!iso) return S.metaNeverExpires || "No expiration";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const text = d.toLocaleString(undefined, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    return String(S.metaExpires || "Expires {time}").replace("{time}", text);
  } catch {
    return iso;
  }
}

function formatMsgTime(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function formatDuration(ms) {
  const v = Number(ms || 0);
  if (!Number.isFinite(v) || v < 1000) return "";
  const sec = Math.round(v / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min}m ${rem}s` : `${min}m`;
}

function actionLabel(type) {
  const map = S.actions || {};
  return map[type] || map.tool || "Use tool";
}

function actionIcon(type) {
  if (type === "shell") return ICONS.terminal;
  if (type === "read") return ICONS.file;
  if (type === "edit") return ICONS.fileEdit;
  if (type === "search") return ICONS.search;
  if (type === "web") return ICONS.globe;
  if (type === "agent") return ICONS.agent;
  return ICONS.tool;
}

function isDarkTheme() {
  return document.documentElement.classList.contains("dark");
}

function toggleTheme() {
  const nextDark = !isDarkTheme();
  const next = nextDark ? "dark" : "light";
  document.documentElement.classList.toggle("dark", nextDark);
  document.documentElement.dataset.themeMode = next;
  document.documentElement.style.colorScheme = next;
  try {
    localStorage.setItem("lmcp_ui_theme", next);
  } catch {}
  render();
}

function extractArtifactIdFromPath(filePath) {
  const m = /^\/artifacts\/([^/]+)\//.exec(String(filePath || ""));
  return m ? decodeURIComponent(m[1]) : "";
}

function resolveSharedImageUrl(filePath) {
  const artId = extractArtifactIdFromPath(filePath);
  if (!artId || !token) return null;
  const base = `/api/share/${encodeURIComponent(token)}/artifact/${encodeURIComponent(artId)}/raw`;
  return {
    src: `${base}?mode=preview&w=1600`,
    rawSrc: `${base}?mode=raw`,
    deferSrc: false,
  };
}

function renderProcessGroup(group, idx) {
  const gKey = `pg_${idx}`;
  const isOpen = state.expandedGroups.has(gKey);
  const cats = (Array.isArray(group.categories) ? group.categories : [])
    .slice(0, 3)
    .map((c) => `${actionLabel(c.category)} ${c.count}`)
    .join(" · ");
  let summary = "";
  if (group.active) {
    const verb =
      group.latestSummary?.variant === "thinking"
        ? S.thoughtSummary || "Thought process"
        : actionLabel(group.latestSummary?.variant);
    summary = `<span class="process-live-verb">${esc(S.stepsRunning || "Working")}</span><span> · ${esc(verb)}</span>`;
  } else if (group.count > 0) {
    const head = String(S.stepsDoneTpl || "Completed {n} steps").replace("{n}", String(group.count));
    summary = `<span>${esc(cats ? `${head}（${cats}）` : head)}</span>`;
  } else {
    summary = `<span>${esc(S.thoughtSummary || "Thought process")}</span>`;
  }

  const dur = formatDuration(group.durationMs);
  const groupCls = [
    "process-group",
    isOpen ? "is-open" : "",
    group.active ? "is-active" : "",
    group.unrecoveredError ? "has-error" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const stepsHtml = isOpen
    ? `<div class="process-steps">
        ${(Array.isArray(group.steps) ? group.steps : [])
          .map((st) => {
            if (st.stepKind === "commentary") {
              return `<div class="stage-commentary-row"><div class="stage-commentary-body md-prose">${renderMarkdown(st.text || "", {
                resolveLocalImageUrl: resolveSharedImageUrl,
                copyCodeLabel: sessCopy.copyCode || sessCopy.copyText || "Copy",
              })}</div></div>`;
            }
            const stCls =
              st.status === "error" && !st.recovered
                ? " is-error"
                : st.status === "running"
                  ? " is-running"
                  : "";
            return `
              <div class="tool-row-wrap">
                <div class="tool-row share-tool-row${stCls}">
                  <span class="tool-icon">${actionIcon(st.actionType)}</span>
                  <span class="share-tool-label">${esc(actionLabel(st.actionType))}</span>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>`
    : "";

  return `
    <section class="${groupCls}">
      <button type="button" class="process-header" data-action="toggle-group" data-group-key="${esc(gKey)}" aria-expanded="${isOpen ? "true" : "false"}">
        <span class="process-header-left">
          <span class="process-icon">${ICONS.layers}</span>
          <span class="process-summary-text">${summary}</span>
        </span>
        <span class="process-header-right">
          ${dur ? `<span>${esc(dur)}</span>` : ""}
          <span class="chevron-glyph">${ICONS.chevronRight}</span>
        </span>
      </button>
      ${stepsHtml}
    </section>
  `;
}

function renderTimelineItem(item, idx) {
  const mdOpts = {
    resolveLocalImageUrl: resolveSharedImageUrl,
    copyCodeLabel: sessCopy.copyCode || sessCopy.copyText || "Copy",
  };
  const tLabel = formatMsgTime(item.time);
  const copyBtn = `<button type="button" class="msg-action-btn" data-action="copy-msg" data-msg-idx="${idx}" title="${esc(sessCopy.copyText || "Copy")}" aria-label="${esc(sessCopy.copyText || "Copy")}">${ICONS.copy}</button>`;

  if (item.kind === "user") {
    const rawText = String(item.text || "");
    const bodyHtml = renderMarkdown(rawText, mdOpts);
    const collapsible = shouldCollapseUserMessage(rawText);
    const userMsgKey = getUserMessageCollapseKey(token || "share", item, idx);
    const isExpanded = collapsible && state.expandedUserMessages.has(userMsgKey);
    const isCollapsed = collapsible && !isExpanded;
    const toggleLabel = isExpanded
      ? sessCopy.collapseUserMessage || "Show less"
      : sessCopy.expandUserMessage || "Show more";
    const attHtml =
      Array.isArray(item.attachments) && item.attachments.length > 0
        ? `<div class="share-msg-attachments">${item.attachments
            .map(
              (a) =>
                `<button type="button" class="md-file-link" data-action="open-artifact" data-artifact-id="${esc(a.id)}">${
                  a.mediaKind === "image" ? ICONS.image : ICONS.file
                }<span class="md-file-link-text">${esc(a.name)}</span></button>`
            )
            .join("")}</div>`
        : "";
    const innerHtml = collapsible
      ? `<div class="turn-user-body-wrap"><div class="turn-user-body md-prose">${bodyHtml}</div></div><div class="turn-user-toggle-row"><button type="button" class="turn-user-toggle" data-action="toggle-user-msg" data-user-msg-key="${esc(userMsgKey)}" aria-expanded="${isExpanded ? "true" : "false"}"><span>${esc(toggleLabel)}</span>${isExpanded ? ICONS.chevronUp : ICONS.chevronDown}</button></div>${attHtml}`
      : `<div class="md-prose">${bodyHtml}</div>${attHtml}`;
    return `
      <article class="turn-user">
        <div class="turn-user-bubble${collapsible ? ` is-collapsible${isCollapsed ? " is-collapsed" : " is-expanded"}` : ""}"${collapsible ? ` data-user-msg-key="${esc(userMsgKey)}" data-collapsed="${isCollapsed ? "true" : "false"}"` : ""}>
          ${innerHtml}
        </div>
        <div class="turn-foot">${tLabel ? `<span>${esc(tLabel)}</span>` : ""}${copyBtn}</div>
      </article>
    `;
  }

  if (item.kind === "assistant") {
    const bodyHtml = renderMarkdown(item.text || "", mdOpts);
    return `
      <article class="turn-assistant">
        <div class="md-prose">${bodyHtml}</div>
        <div class="turn-foot">${tLabel ? `<span>${esc(tLabel)}</span>` : ""}${copyBtn}</div>
      </article>
    `;
  }

  if (item.kind === "process_group") {
    return renderProcessGroup(item, idx);
  }
  return "";
}

function renderCodeLines(text, ext, line, endLine) {
  const lang = String(ext || "").replace(/^\./, "");
  const lines = String(text || "").split(/\r?\n/);
  const startHit = Number(line || 0);
  const endHit = Math.max(startHit, Number(endLine || 0));
  return `<div class="share-code-view">${lines
    .map((rawLine, i) => {
      const num = i + 1;
      const hi = startHit > 0 && num >= startHit && num <= endHit;
      const highlighted = highlightCode(rawLine, { lang });
      return `<div class="share-code-line${hi ? " is-highlight" : ""}" data-line="${num}"><span class="share-code-num">${num}</span><span class="share-code-text">${highlighted || " "}</span></div>`;
    })
    .join("")}</div>`;
}

function renderRightPane() {
  if (!state.share) return "";
  const artifacts = Array.isArray(state.share.artifacts) ? state.share.artifacts : [];
  const activeMeta = artifacts.find((a) => a.id === state.activeArtifactId) || null;
  const activeTitle = state.artifactData?.name || activeMeta?.name || state.activeArtifactId;
  const inPreview = state.rightTab === "preview" && Boolean(state.activeArtifactId);

  let rightActionsHtml = "";
  if (inPreview && state.artifactData) {
    if (state.artifactData.kind === "html" || state.artifactData.isMarkdown) {
      const nextTab = state.artifactViewTab === "source" ? "preview" : "source";
      const tabTitle = nextTab === "source" ? wbCopy.fileSource || "Source" : wbCopy.filePreview || "Preview";
      rightActionsHtml += `<button type="button" class="btn btn-icon btn-compact" data-action="toggle-artifact-tab" data-tab="${esc(nextTab)}" title="${esc(tabTitle)}" aria-label="${esc(tabTitle)}">${
        nextTab === "source" ? ICONS.code : ICONS.eye
      }</button>`;
    }
    if (state.artifactData.downloadUrl && state.share.allowDownload !== false) {
      rightActionsHtml += `<a class="btn btn-icon btn-compact" href="${esc(state.artifactData.downloadUrl)}" download title="${esc(S.downloadBtn || "Download")}" aria-label="${esc(S.downloadBtn || "Download")}">${ICONS.download}</a>`;
    }
  }
  rightActionsHtml += `<button type="button" class="btn btn-icon btn-compact" data-action="close-right-pane" title="${esc(S.closeBtn || "Close")}" aria-label="${esc(S.closeBtn || "Close")}">${ICONS.close}</button>`;

  let bodyHtml = "";
  if (!inPreview) {
    const q = String(state.artifactFilter || "").trim().toLowerCase();
    const filtered = q ? artifacts.filter((a) => String(a.name || "").toLowerCase().includes(q)) : artifacts;
    const filterBar =
      artifacts.length > 6
        ? `<div class="wb-toolbar share-art-filter-bar"><input type="search" id="share-art-filter" class="share-art-filter-input" value="${esc(state.artifactFilter)}" placeholder="${esc(wbCopy.searchPlaceholder || "Filter...")}" autocomplete="off" /></div>`
        : "";
    const listHtml =
      filtered.length === 0
        ? `<div class="share-pane-empty">${esc(S.noArtifacts || "No previewable artifacts")}</div>`
        : `<div class="wb-file-list">${filtered
            .map((a) => {
              const isSelected = a.id === state.activeArtifactId;
              return `
                <div class="wb-file-row-wrap${isSelected ? " is-selected" : ""}">
                  <button type="button" class="wb-file-row share-art-row" data-action="open-artifact" data-artifact-id="${esc(a.id)}" title="${esc(a.name)}">
                    <span class="share-art-icon">${a.mediaKind === "image" ? ICONS.image : ICONS.file}</span>
                    <span class="share-art-name">${esc(a.name)}</span>
                    <span class="share-art-size">${esc(formatBytes(a.size))}</span>
                  </button>
                </div>
              `;
            })
            .join("")}</div>`;
    bodyHtml = `${filterBar}<div class="wb-scroll" id="share-right-scroll">${listHtml}</div>`;
  } else {
    let previewInner = "";
    if (state.artifactLoading) {
      previewInner = `<div class="share-pane-empty"><span class="status-dot" style="background:var(--gold)"></span><span>${esc(sessCopy.loadingDetail || "Loading...")}</span></div>`;
    } else if (state.artifactError) {
      previewInner = `<div class="share-pane-empty">${esc(state.artifactError)}</div>`;
    } else if (state.artifactData) {
      const d = state.artifactData;
      if (d.kind === "image") {
        previewInner = `<div class="share-art-media"><img class="share-art-img" src="${esc(d.previewUrl || d.rawUrl)}" alt="${esc(d.name)}" /></div>`;
      } else if (d.kind === "video") {
        previewInner = `<div class="share-art-media"><video class="share-art-video" controls preload="metadata" src="${esc(d.streamUrl)}"></video></div>`;
      } else if (d.kind === "audio") {
        previewInner = `<div class="share-art-media"><audio class="share-art-audio" controls preload="metadata" src="${esc(d.streamUrl)}"></audio></div>`;
      } else if (d.kind === "pdf") {
        previewInner = `<iframe class="share-art-iframe" src="${esc(d.previewUrl)}" title="${esc(d.name)}"></iframe>`;
      } else if (d.kind === "html") {
        if (state.artifactViewTab === "source") {
          previewInner = renderCodeLines(d.content || "", d.ext || ".html", state.activeArtifactLine, state.activeArtifactEndLine);
        } else {
          previewInner = `<iframe class="share-art-iframe is-sandbox" sandbox="" srcdoc="${esc(d.content || "")}" title="${esc(d.name)}"></iframe>`;
        }
      } else if (d.kind === "text") {
        if (d.isMarkdown && state.artifactViewTab !== "source") {
          previewInner = `<div class="share-art-md md-prose">${renderMarkdown(d.content || "", {
            resolveLocalImageUrl: resolveSharedImageUrl,
            copyCodeLabel: sessCopy.copyCode || sessCopy.copyText || "Copy",
          })}</div>`;
        } else {
          previewInner = renderCodeLines(d.content || "", d.ext || "", state.activeArtifactLine, state.activeArtifactEndLine);
        }
      } else {
        previewInner = `
          <div class="share-pane-empty">
            <div>${esc(d.name)} (${esc(formatBytes(d.size))})</div>
            ${
              d.downloadUrl && state.share.allowDownload !== false
                ? `<a class="btn btn-gold" href="${esc(d.downloadUrl)}" download>${ICONS.download}<span>${esc(S.downloadBtn || "Download")}</span></a>`
                : `<div>${esc(S.downloadDisabled || "Preview-only share")}</div>`
            }
          </div>
        `;
      }
    }
    const subbarHtml = `
      <div class="wb-subbar share-preview-subbar">
        <button type="button" class="btn btn-ghost btn-compact" data-action="show-artifacts-list">${ICONS.back}<span>${esc(S.artifactsBtn || "Artifacts")} (${artifacts.length})</span></button>
        <span class="share-preview-meta">${esc(formatBytes(state.artifactData?.size ?? activeMeta?.size ?? 0))}</span>
      </div>
    `;
    bodyHtml = `${subbarHtml}<div class="wb-scroll" id="share-right-scroll">${previewInner}</div>`;
  }

  return `
    ${state.rightOpen ? '<div class="share-mobile-backdrop" data-action="close-right-pane"></div>' : ""}
    <aside class="right-pane share-right-pane" aria-label="${esc(S.artifactsBtn || "Artifacts")}">
      <div class="right-pane-head">
        <div class="right-tabs share-right-tabs">
          <button type="button" class="right-tab-btn${!inPreview ? " is-active" : ""}" data-action="show-artifacts-list">${ICONS.layers}<span>${esc(S.artifactsBtn || "Artifacts")} (${artifacts.length})</span></button>
          ${
            state.activeArtifactId
              ? `<button type="button" class="right-tab-btn share-preview-tab${inPreview ? " is-active" : ""}" data-action="show-artifact-preview" title="${esc(activeTitle)}"><span class="share-preview-tab-name">${esc(activeTitle)}</span></button>`
              : ""
          }
        </div>
        <div class="share-right-actions">${rightActionsHtml}</div>
      </div>
      <div class="right-pane-body">${bodyHtml}</div>
    </aside>
  `;
}

function render() {
  const root = document.getElementById("share-root");
  if (!root) return;

  const prevTimelineScroll = document.getElementById("share-timeline-scroll")?.scrollTop ?? null;
  const prevRightScroll = document.getElementById("share-right-scroll")?.scrollTop ?? null;
  const filterFocused = document.activeElement?.id === "share-art-filter";
  const filterSelStart = filterFocused ? document.activeElement.selectionStart : null;

  if (state.loading) {
    root.innerHTML = `<div class="share-loading-state"><span class="status-dot" style="background:var(--gold)"></span><span>${esc(sessCopy.loadingDetail || "Loading...")}</span></div>`;
    return;
  }

  if (state.error || !state.share) {
    root.innerHTML = `
      <main class="share-unavailable-wrap">
        <section class="share-unavailable-card">
          <div class="share-unavailable-head"><span class="share-kicker">${esc(state.errorCode === "PUBLIC_SHARE_DISABLED" ? "403 // SHARE DISABLED" : "404 // SHARE UNAVAILABLE")}</span></div>
          <div class="share-unavailable-body">
            <h1 class="share-unavailable-title">${esc(state.error || "Unavailable")}</h1>
            <div class="share-unavailable-foot">${esc(S.redactedFooter || "")}</div>
          </div>
        </section>
      </main>
    `;
    return;
  }

  const share = state.share;
  const artifacts = Array.isArray(share.artifacts) ? share.artifacts : [];
  const badgeText = share.sourceArchived
    ? S.archivedBadge || "SOURCE ARCHIVED"
    : share.mode === "live"
      ? S.liveBadge || "LIVE · READ-ONLY"
      : S.readonlyBadge || "READ-ONLY";
  const badgeSepIdx = String(badgeText).indexOf(" · ");
  const badgeHtml =
    badgeSepIdx > 0
      ? `<span class="share-badge-main">${esc(badgeText.slice(0, badgeSepIdx))}</span><span class="share-badge-extra">${esc(badgeText.slice(badgeSepIdx + 1))}</span>`
      : `<span class="share-badge-main">${esc(badgeText)}</span>`;
  const badgeCls = share.sourceArchived ? " is-archived" : share.mode === "live" ? " is-live" : "";
  const timelineHtml = (Array.isArray(share.timeline) ? share.timeline : [])
    .map((item, idx) => renderTimelineItem(item, idx))
    .join("");
  const artTitle = `${S.artifactsBtn || "Artifacts"} (${artifacts.length})`;

  root.innerHTML = `
    <header class="topbar share-topbar">
      <div class="brand-group">
        <span class="brand-mark">${ICONS.terminal}</span>
        <h1 class="brand-title share-title" title="${esc(share.title || "")}">${esc(share.title || "Shared Conversation")}</h1>
        <span class="share-badge${badgeCls}" title="${esc(badgeText)}">${badgeHtml}</span>
        <span class="server-name share-expiry-meta">${esc(formatExpiry(share.expiresAt))}</span>
      </div>
      <div class="topbar-actions share-topbar-actions">
        ${
          artifacts.length > 0
            ? `<button type="button" class="btn btn-compact${state.rightOpen ? " btn-gold" : ""}" data-action="toggle-right-pane" title="${esc(artTitle)}" aria-label="${esc(artTitle)}">${ICONS.panelRight}<span>${artifacts.length}</span></button>`
            : ""
        }
        <button type="button" class="btn btn-icon btn-compact" data-action="toggle-theme" title="${esc(S.themeBtn || "Theme")}" aria-label="${esc(S.themeBtn || "Theme")}">${
          isDarkTheme() ? ICONS.sun : ICONS.moon
        }</button>
      </div>
    </header>
    <div class="share-body${state.rightOpen ? " right-panel-open" : ""}">
      <main class="detail-pane hg-stage">
        <div class="timeline-scroll" id="share-timeline-scroll">
          <div class="timeline-inner">${timelineHtml}</div>
          <footer class="share-footer">${esc(S.redactedFooter || "")}</footer>
        </div>
      </main>
      ${renderRightPane()}
    </div>
  `;

  const nextTimeline = document.getElementById("share-timeline-scroll");
  if (nextTimeline && prevTimelineScroll !== null) {
    nextTimeline.scrollTop = prevTimelineScroll;
  }
  const nextRight = document.getElementById("share-right-scroll");
  if (nextRight && prevRightScroll !== null && state.rightTab === "list") {
    nextRight.scrollTop = prevRightScroll;
  }
  if (filterFocused) {
    const inp = document.getElementById("share-art-filter");
    if (inp) {
      inp.focus();
      if (filterSelStart !== null) {
        try {
          inp.setSelectionRange(filterSelStart, filterSelStart);
        } catch {}
      }
    }
  }
  if (state.rightOpen && state.rightTab === "preview" && state.activeArtifactLine > 0) {
    const hiEl = root.querySelector(`.share-code-line[data-line="${state.activeArtifactLine}"]`);
    if (hiEl) hiEl.scrollIntoView({ block: "center" });
  }
}

async function openArtifact(artifactId, { line = 0, endLine = 0 } = {}) {
  if (!artifactId || !token) return;
  state.rightOpen = true;
  state.rightTab = "preview";
  state.activeArtifactId = artifactId;
  state.activeArtifactLine = Number(line || 0) || 0;
  state.activeArtifactEndLine = Number(endLine || 0) || 0;
  state.artifactLoading = true;
  state.artifactError = "";
  state.artifactData = null;
  state.artifactViewTab = "preview";
  render();

  try {
    const res = await fetch(
      `/api/share/${encodeURIComponent(token)}/artifact/${encodeURIComponent(artifactId)}`,
      { cache: "no-store" }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      state.artifactError =
        data.code === "ARTIFACT_UNAVAILABLE"
          ? S.unavailableArtifact || data.error || "Artifact unavailable"
          : data.error || "Failed to load artifact";
    } else {
      state.artifactData = data;
    }
  } catch (err) {
    state.artifactError = err?.message || "Failed to load artifact";
  } finally {
    state.artifactLoading = false;
    render();
  }
}

async function fetchShare({ silent = false } = {}) {
  if (!token) {
    state.loading = false;
    state.error = "Invalid share link";
    render();
    return;
  }
  if (!silent) {
    state.loading = true;
    render();
  }
  try {
    const res = await fetch(`/api/share/${encodeURIComponent(token)}`, { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.share) {
      state.loading = false;
      state.share = null;
      state.errorCode = data.code || "";
      state.error = data.error || "Share unavailable";
      stopPolling();
      render();
      return;
    }
    const nextShare = data.share;
    const sig = `${nextShare.updatedAt || ""}:${(nextShare.timeline || []).length}:${nextShare.sourceArchived ? 1 : 0}`;
    const changed = !silent || sig !== state.lastUpdatedAt;
    state.lastUpdatedAt = sig;
    state.share = nextShare;
    state.error = "";
    state.errorCode = "";
    state.loading = false;
    if (nextShare.title) {
      document.title = `${nextShare.title} · LocalMCP`;
    }
    if (changed) {
      render();
    }
    if (nextShare.mode === "live" && !nextShare.sourceArchived) {
      ensurePolling();
    } else {
      stopPolling();
    }
  } catch (err) {
    if (!silent) {
      state.loading = false;
      state.error = err?.message || "Network error";
      render();
    }
  }
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function ensurePolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      void fetchShare({ silent: true });
    }
  }, 5000);
}

document.addEventListener("input", (e) => {
  if (e.target?.id === "share-art-filter") {
    state.artifactFilter = e.target.value || "";
    render();
  }
});

document.addEventListener("click", (e) => {
  const actionEl = e.target.closest("[data-action]");
  if (!actionEl) {
    const copyBtn = e.target.closest(".md-copy-btn");
    if (copyBtn) {
      const codeEl = copyBtn.closest(".md-code-block")?.querySelector("code");
      if (codeEl && navigator.clipboard) {
        navigator.clipboard
          .writeText(codeEl.textContent || "")
          .then(() => {
            const orig = copyBtn.textContent;
            copyBtn.textContent = sessCopy.copiedText || "Copied";
            setTimeout(() => {
              copyBtn.textContent = orig;
            }, 1400);
          })
          .catch(() => {});
      }
      return;
    }
    const imgEl = e.target.closest("img.md-img[data-local-path]");
    if (imgEl) {
      const artId = extractArtifactIdFromPath(imgEl.getAttribute("data-local-path") || "");
      if (artId) void openArtifact(artId);
    }
    return;
  }

  const action = actionEl.dataset.action;
  if (action === "toggle-theme") {
    toggleTheme();
    return;
  }
  if (action === "toggle-right-pane") {
    state.rightOpen = !state.rightOpen;
    if (state.rightOpen && !state.activeArtifactId) {
      state.rightTab = "list";
    }
    render();
    return;
  }
  if (action === "close-right-pane") {
    state.rightOpen = false;
    render();
    return;
  }
  if (action === "show-artifacts-list") {
    state.rightOpen = true;
    state.rightTab = "list";
    render();
    return;
  }
  if (action === "show-artifact-preview" && state.activeArtifactId) {
    state.rightOpen = true;
    state.rightTab = "preview";
    render();
    return;
  }
  if (action === "toggle-group") {
    const key = actionEl.dataset.groupKey || "";
    if (key) {
      if (state.expandedGroups.has(key)) state.expandedGroups.delete(key);
      else state.expandedGroups.add(key);
      render();
    }
    return;
  }
  if (action === "toggle-user-msg") {
    const userMsgKey = actionEl.dataset.userMsgKey || "";
    if (!userMsgKey) return;
    const wasExpanded = state.expandedUserMessages.has(userMsgKey);
    if (wasExpanded) state.expandedUserMessages.delete(userMsgKey);
    else state.expandedUserMessages.add(userMsgKey);
    const bubble = actionEl.closest(".turn-user-bubble");
    if (bubble) {
      const nowExpanded = !wasExpanded;
      bubble.classList.toggle("is-collapsed", !nowExpanded);
      bubble.classList.toggle("is-expanded", nowExpanded);
      bubble.dataset.collapsed = nowExpanded ? "false" : "true";
      actionEl.setAttribute("aria-expanded", nowExpanded ? "true" : "false");
      actionEl.innerHTML = `<span>${esc(
        nowExpanded
          ? sessCopy.collapseUserMessage || "Show less"
          : sessCopy.expandUserMessage || "Show more"
      )}</span>${nowExpanded ? ICONS.chevronUp : ICONS.chevronDown}`;
    } else {
      render();
    }
    return;
  }
  if (action === "copy-msg") {
    const idx = Number(actionEl.dataset.msgIdx);
    const item = Array.isArray(state.share?.timeline) ? state.share.timeline[idx] : null;
    if (item?.text && navigator.clipboard) {
      navigator.clipboard.writeText(item.text).catch(() => {});
    }
    return;
  }
  if (action === "open-artifact") {
    const artId = actionEl.dataset.artifactId || "";
    if (artId) void openArtifact(artId);
    return;
  }
  if (action === "open-file-link") {
    const fp = actionEl.dataset.filePath || "";
    const artId = extractArtifactIdFromPath(fp);
    if (artId) {
      void openArtifact(artId, {
        line: Number(actionEl.dataset.fileLine || 0) || 0,
        endLine: Number(actionEl.dataset.fileEndLine || 0) || 0,
      });
    }
    return;
  }
  if (action === "toggle-artifact-tab") {
    state.artifactViewTab = actionEl.dataset.tab === "source" ? "source" : "preview";
    render();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.rightOpen) {
    state.rightOpen = false;
    render();
  }
});

void fetchShare();
