import {
  buildPastedSnippet,
  compressImageFileForUpload,
  extractClipboardFiles,
  MAX_CLIENT_ATTACHMENT_BYTES,
  runWithConcurrency,
  shouldCollapsePastedText,
  UPLOAD_CONCURRENCY,
} from "/assets/composer-attachments.js";
import {
  clearBootSnapshot,
  readBootSnapshotSync,
  writeBootSnapshotSync,
} from "/assets/boot-snapshot.js";
import {
  collectMobileEndpointCandidates,
  exportBlobUrlToNative,
  isAndroidMobileShell,
  isEmbeddedAndroidShell,
  normalizeMobileEndpointOrigin,
  notifyMobileSystem,
  openMobileConnectScreen,
  readActiveMobileDevice,
  selectMobileDeviceEndpoint,
  syncMobileTheme,
  triggerMobileHapticTick,
} from "/assets/mobile-bridge.js";
import {
  getUserMessageCollapseKey,
  shouldCollapseUserMessage,
} from "/assets/user-message-collapse.js";
import {
  ANDROID_EDGE_GUARD_PX,
  ANDROID_PREVIEW_APK_URL,
  buildOpenInAppDeepLink,
  buildOpenInAppLaunchUrl,
  buildRemoteChatRoutePath,
  consumeAppFallbackFlag,
  createMobileHistoryController,
  evaluateGestureAxisLock,
  evaluateSwipeDirectionLock,
  IOS_EDGE_GUARD_PX,
  isAndroidExternalBrowser,
  isAndroidInAppBrowser,
  isPointInIosEdgeHotZone,
  isSwipeBlockedTarget,
  NATIVE_APP_PREF_STORAGE_KEY,
  NATIVE_APP_PROBE_TIMEOUT_MS,
  parseRemoteChatDeepLink,
  resolveColdDeepLinkTarget,
  resolveNetworkLinkRoute,
  resolveSwipeTransitionMode,
  shouldCommitSwipe,
  shouldContainOverlayWheel,
  startNativeAppLaunchProbe,
  stripSensitiveAuthFromUrl,
} from "/assets/mobile-nav-helpers.js";
import {
  formatQuotaResetLocalized,
  getUiCopy,
  isPlaceholderModelName,
  localizeCommandOrSkillMeta,
  localizePermDescription,
  localizePlanType,
  localizeQuotaBucketLabel,
  localizeQuotaGroupName,
  localizeQuotaWindowLabel,
  localizeRuntimeStatusText,
  localizeToolMeta,
  resolveAgentAvailabilityHint,
  resolveTimelineEmptyHint,
  resolveUiLocale,
} from "/assets/copy.js";
import { escHtml as esc, parseFileLink, renderDiffLines, renderMarkdown } from "/assets/markdown.js";
import { installProtocolPasteInterceptor } from "/assets/protocol-paste.js";
import { buildEnvSafeReplacement, detectPotentialSecret } from "/assets/secret-env-helpers.js";
import {
  enqueueToastItem,
  markToastLeaving,
  MAX_TOAST_COUNT,
  removeToastItem,
  resolveToastDuration,
  TOAST_EXIT_ANIM_MS,
} from "/assets/toast-queue.js";
import { createBrowserWebRtcP2pClient } from "/assets/webrtc-p2p.js";
import {
  captureTimelineReadingAnchor,
  getReadingAnchor as getStoredReadingAnchor,
  getWorkspaceProjectContext as getStoredWorkspaceProjectContext,
  loadReadingAnchorsMap,
  loadWorkspaceContextsMap,
  resolveWorkspaceContextKey,
  restoreTimelineReadingPosition,
  setReadingAnchor as setStoredReadingAnchor,
  updateWorkspaceProjectContext as updateStoredWorkspaceProjectContext,
} from "/assets/session-context-helpers.js";
import {
  formatAskReplyText,
  renderInboundCollabMarkup,
  renderPendingAskCardMarkup,
  renderProcessGroupMarkup as renderProcessGroupTurnMarkup,
  renderSessionCollabBadge,
  renderTimelineRunningBarMarkup,
  resolveRunningPhaseInfo,
} from "/assets/turn-timeline.js";
import {
  renderRoomScopeBarMarkup,
  renderRoomsListSectionMarkup,
} from "/assets/room-list-module.js";
import {
  renderRoomComposerMarkup,
  renderRoomHeaderMarkup,
  renderRoomTimelineMarkup,
} from "/assets/room-timeline-module.js";
import {
  renderRoomModalsMarkup,
  renderRoomRightPaneMarkup,
} from "/assets/room-side-module.js";
import {
  renderAskUserQuestionCardMarkup,
  renderDesktopLeftRailMarkup,
  renderMobileAutomationTabMarkup,
  renderMobileBottomNavMarkup,
  renderMobileContactsTabMarkup,
  renderMobileMeTabMarkup,
  renderMobileQuickAddPopoverMarkup,
} from "/assets/mobile-tabs-module.js";

let workspaceKitMod = null;
let workspaceKitPromise = null;
let highlightRefreshQueued = false;

function scheduleLazyHighlightRefresh() {
  if (highlightRefreshQueued || workspaceKitMod) return;
  highlightRefreshQueued = true;
  void ensureWorkspaceKit().catch(() => {
    highlightRefreshQueued = false;
  });
}

globalThis.__lmcpRequestHighlightRefresh = scheduleLazyHighlightRefresh;

async function ensureWorkspaceKit() {
  if (workspaceKitMod) return workspaceKitMod;
  if (!workspaceKitPromise) {
    workspaceKitPromise = import("/assets/workspace-kit.js")
      .then((mod) => {
        workspaceKitMod = mod;
        if (typeof mod?.highlightCode === "function") {
          globalThis.__lmcpHighlightCode = mod.highlightCode;
        }
        if (highlightRefreshQueued) {
          highlightRefreshQueued = false;
          let invalidated = false;
          for (const [k, v] of markdownHtmlCache.entries()) {
            if (typeof v === "string" && v.includes('<pre class="md-pre">')) {
              markdownHtmlCache.delete(k);
              invalidated = true;
            }
          }
          if (invalidated && typeof patchLiveRegions === "function" && state.activeDetail) {
            patchLiveRegions({ forceTimeline: true });
            if (state.stickyBottom && !isOverlayDrawerActive() && !state.drawerTimelineLock) {
              scheduleStickyBottomSettle({ smooth: false, persist: false, settleDelayMs: 100 });
            }
          }
        }
        return mod;
      })
      .catch((err) => {
        workspaceKitPromise = null;
        highlightRefreshQueued = false;
        throw err;
      });
  }
  return workspaceKitPromise;
}

function wkDisposeMedia(openFile) {
  workspaceKitMod?.disposeWorkspaceMediaState?.(openFile);
}

function wkEntryIcon(ent) {
  if (workspaceKitMod?.renderWorkspaceEntryIcon) {
    return workspaceKitMod.renderWorkspaceEntryIcon(ent, ICONS);
  }
  return ent?.kind === "dir" ? ICONS.folder : ICONS.fileText;
}

let UI_COPY = getUiCopy(localStorage.getItem("lmcp_ui_lang") || "auto");

const ICON_ATTR = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';

const ICONS = {
  terminal: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line></svg>`,
  plus: `<svg width="15" height="15" ${ICON_ATTR}><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`,
  monitor: `<svg width="15" height="15" ${ICON_ATTR}><rect width="20" height="14" x="2" y="3" rx="2"></rect><line x1="8" x2="16" y1="21" y2="21"></line><line x1="12" x2="12" y1="17" y2="21"></line></svg>`,
  laptop: `<svg width="15" height="15" ${ICON_ATTR}><path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16"></path></svg>`,
  smartphone: `<svg width="15" height="15" ${ICON_ATTR}><rect width="14" height="20" x="5" y="2" rx="2" ry="2"></rect><path d="M12 18h.01"></path></svg>`,
  radio: `<svg width="14" height="14" ${ICON_ATTR}><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"></path><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"></path><circle cx="12" cy="12" r="2"></circle><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"></path><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"></path></svg>`,
  pencil: `<svg width="13" height="13" ${ICON_ATTR}><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path></svg>`,
  sun: `<svg width="15" height="15" ${ICON_ATTR}><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path></svg>`,
  moon: `<svg width="15" height="15" ${ICON_ATTR}><path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"></path></svg>`,
  back: `<svg width="15" height="15" ${ICON_ATTR}><polyline points="15 18 9 12 15 6"></polyline></svg>`,
  sidebar: `<svg width="15" height="15" ${ICON_ATTR}><rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="9" y1="4" x2="9" y2="20"></line></svg>`,
  stop: `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="1.5"></rect></svg>`,
  eraser: `<svg width="14" height="14" ${ICON_ATTR}><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"></path><path d="M22 21H7"></path><path d="m5 11 9 9"></path></svg>`,
  shield: `<svg width="15" height="15" ${ICON_ATTR}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>`,
  logout: `<svg width="15" height="15" ${ICON_ATTR}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" y1="12" x2="9" y2="12"></line></svg>`,
  close: `<svg width="15" height="15" ${ICON_ATTR}><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`,
  search: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>`,
  chevronRight: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="9 18 15 12 9 6"></polyline></svg>`,
  arrowDown: `<svg width="14" height="14" ${ICON_ATTR}><line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline></svg>`,
  copy: `<svg width="13" height="13" ${ICON_ATTR}><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`,
  think: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>`,
  layers: `<svg width="14" height="14" ${ICON_ATTR}><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>`,
  fileRead: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`,
  fileEdit: `<svg width="14" height="14" ${ICON_ATTR}><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>`,
  globe: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>`,
  agent: `<svg width="14" height="14" ${ICON_ATTR}><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect></svg>`,
  plan: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>`,
  question: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`,
  tool: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg>`,
  chevronDown: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="6 9 12 15 18 9"></polyline></svg>`,
  chevronUp: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="18 15 12 9 6 15"></polyline></svg>`,
  panelRight: `<svg width="15" height="15" ${ICON_ATTR}><rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="15" y1="4" x2="15" y2="20"></line></svg>`,
  folder: `<svg width="14" height="14" ${ICON_ATTR}><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`,
  gitBranch: `<svg width="14" height="14" ${ICON_ATTR}><line x1="6" y1="3" x2="6" y2="15"></line><circle cx="18" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M18 9a9 9 0 0 1-9 9"></path></svg>`,
  download: `<svg width="14" height="14" ${ICON_ATTR}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`,
  quote: `<svg width="13" height="13" ${ICON_ATTR}><path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"></path><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"></path></svg>`,
  sparkles: `<svg width="13" height="13" ${ICON_ATTR}><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"></path></svg>`,
  target: `<svg width="13" height="13" ${ICON_ATTR}><circle cx="12" cy="12" r="9"></circle><circle cx="12" cy="12" r="5"></circle><circle cx="12" cy="12" r="1"></circle></svg>`,
  refresh: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>`,
  arrowUp: `<svg width="14" height="14" ${ICON_ATTR}><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>`,
  trash: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path></svg>`,
  check: `<svg width="12" height="12" ${ICON_ATTR}><polyline points="20 6 9 17 4 12"></polyline></svg>`,
  gauge: `<svg width="15" height="15" ${ICON_ATTR}><path d="M12 14l4-4"></path><path d="M3.34 19a10 10 0 1 1 17.32 0"></path></svg>`,
  cpu: `<svg width="13" height="13" ${ICON_ATTR}><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><path d="M15 2v2M9 2v2M15 20v2M9 20v2M2 9h2M2 15h2M20 9h2M20 15h2"></path></svg>`,
  sliders: `<svg width="13" height="13" ${ICON_ATTR}><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line></svg>`,
  image: `<svg width="13" height="13" ${ICON_ATTR}><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>`,
  eyeOff: `<svg width="13" height="13" ${ICON_ATTR}><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`,
  eye: `<svg width="13" height="13" ${ICON_ATTR}><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`,
  key: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="7.5" cy="15.5" r="5.5"></circle><path d="m21 2-9.6 9.6"></path><path d="m15.5 7.5 3 3L22 7l-3-3"></path></svg>`,
  loader: `<svg width="14" height="14" ${ICON_ATTR}><line x1="12" y1="2" x2="12" y2="6"></line><line x1="12" y1="18" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"></line><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="6" y2="12"></line><line x1="18" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"></line><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"></line></svg>`,
  upload: `<svg width="14" height="14" ${ICON_ATTR}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>`,
  atSign: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="4"></circle><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"></path></svg>`,
  fileText: `<svg width="13" height="13" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>`,
  paperclip: `<svg width="13" height="13" ${ICON_ATTR}><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"></path></svg>`,
  pause: `<svg width="13" height="13" ${ICON_ATTR}><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>`,
  play: `<svg width="13" height="13" ${ICON_ATTR}><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>`,
  filePlus: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="12" y1="18" x2="12" y2="12"></line><line x1="9" y1="15" x2="15" y2="15"></line></svg>`,
  folderPlus: `<svg width="14" height="14" ${ICON_ATTR}><path d="M12 10v6"></path><path d="M9 13h6"></path><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"></path></svg>`,
  checkSquare: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>`,
  moreHorizontal: `<svg width="15" height="15" ${ICON_ATTR}><circle cx="12" cy="12" r="1"></circle><circle cx="19" cy="12" r="1"></circle><circle cx="5" cy="12" r="1"></circle></svg>`,
  activity: `<svg width="13" height="13" ${ICON_ATTR}><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline></svg>`,
  smartphone: `<svg width="14" height="14" ${ICON_ATTR}><rect width="14" height="20" x="5" y="2" rx="2" ry="2"></rect><path d="M12 18h.01"></path></svg>`,
  messageSquare: `<svg width="15" height="15" ${ICON_ATTR}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>`,
  users: `<svg width="15" height="15" ${ICON_ATTR}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>`,
  zap: `<svg width="15" height="15" ${ICON_ATTR}><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>`,
  user: `<svg width="15" height="15" ${ICON_ATTR}><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>`,
  share: `<svg width="15" height="15" ${ICON_ATTR}><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"></path><polyline points="16 6 12 2 8 6"></polyline><line x1="12" y1="2" x2="12" y2="15"></line></svg>`,
  externalLink: `<svg width="14" height="14" ${ICON_ATTR}><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path></svg>`,
  presentation: `<svg width="14" height="14" ${ICON_ATTR}><path d="M2 3h20"></path><path d="M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3"></path><path d="m7 21 5-5 5 5"></path></svg>`,
  filePdf: `<svg width="14" height="14" ${ICON_ATTR}><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"></path><path d="M8 7h6"></path><path d="M8 11h8"></path></svg>`,
  fileSpreadsheet: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><path d="M8 13h2"></path><path d="M14 13h2"></path><path d="M8 17h2"></path><path d="M14 17h2"></path></svg>`,
  fileArchive: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><path d="M10 12v-1"></path><path d="M10 16v-1"></path><path d="M10 20v-1"></path></svg>`,
  fileCode: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><path d="m10 13-2 2 2 2"></path><path d="m14 17 2-2-2-2"></path></svg>`,
  fileVideo: `<svg width="14" height="14" ${ICON_ATTR}><rect width="18" height="18" x="3" y="3" rx="2"></rect><path d="M7 3v18"></path><path d="M3 7.5h4"></path><path d="M3 12h18"></path><path d="M3 16.5h4"></path><path d="M17 3v18"></path><path d="M17 7.5h4"></path><path d="M17 16.5h4"></path></svg>`,
  fileAudio: `<svg width="14" height="14" ${ICON_ATTR}><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`,
  pin: `<svg width="13" height="13" ${ICON_ATTR}><path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path></svg>`,
  pinOff: `<svg width="13" height="13" ${ICON_ATTR}><path d="M12 17v5"></path><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"></path><path d="m2 2 20 20"></path><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"></path></svg>`,
  archive: `<svg width="13" height="13" ${ICON_ATTR}><rect width="20" height="5" x="2" y="3" rx="1"></rect><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"></path><path d="M10 12h4"></path></svg>`,
  archiveRestore: `<svg width="13" height="13" ${ICON_ATTR}><rect width="20" height="5" x="2" y="3" rx="1"></rect><path d="M4 8v11a2 2 0 0 0 2 2h2"></path><path d="M20 8v11a2 2 0 0 1-2 2h-2"></path><path d="m9 15 3-3 3 3"></path><path d="M12 12v9"></path></svg>`,
  link: `<svg width="13" height="13" ${ICON_ATTR}><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>`,
  hash: `<svg width="13" height="13" ${ICON_ATTR}><line x1="4" x2="20" y1="9" y2="9"></line><line x1="4" x2="20" y1="15" y2="15"></line><line x1="10" x2="8" y1="3" y2="21"></line><line x1="16" x2="14" y1="3" y2="21"></line></svg>`,
};

const mqPhone = window.matchMedia("(max-width: 639px)");
const mqTablet = window.matchMedia("(min-width: 640px) and (max-width: 959px)");
const mqNarrow = window.matchMedia("(min-width: 960px) and (max-width: 1279px)");
const mqUltrawide = window.matchMedia("(min-width: 1920px)");
const mqShortLandscape = window.matchMedia("(max-height: 540px) and (pointer: coarse)");
const mqDark = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
const THEME_ORDER = ["auto", "light", "dark"];
const THEME_STORAGE_KEY = "lmcp_ui_theme";

function normalizeThemeMode(raw) {
  return THEME_ORDER.includes(raw) ? raw : "auto";
}

function readStoredTheme() {
  try {
    return normalizeThemeMode(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "auto";
  }
}

function isPhoneViewport() {
  return mqPhone.matches;
}

function isTabletViewport() {
  return mqTablet.matches;
}

function isDrawerRightViewport() {
  return mqPhone.matches || mqTablet.matches || mqNarrow.matches;
}

const STICKY_BOTTOM_THRESHOLD = 96;
const STICKY_BOTTOM_LEAVE_THRESHOLD = 120;
const LEFT_W_STORAGE_KEY = "lmcp_ui_left_w";
const RIGHT_W_STORAGE_KEY = "lmcp_ui_right_w";
const SEAM_MIGRATION_KEY = "lmcp_ui_seam_w_v2";

function readStoredWidth(key) {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

try {
  if (!localStorage.getItem(SEAM_MIGRATION_KEY)) {
    const legacyRight = readStoredWidth(RIGHT_W_STORAGE_KEY);
    if (legacyRight === 403 || legacyRight === 539) {
      localStorage.removeItem(RIGHT_W_STORAGE_KEY);
    }
    localStorage.setItem(SEAM_MIGRATION_KEY, "1");
  }
} catch {}

const MOD_BTN_W = 128;
const MOD_GRID_GAP = 8;
const PANE_RESIZER_W = 8;
const ALIGNED_RIGHT_DEFAULT = MOD_BTN_W * 3 + MOD_GRID_GAP * 2 + 16;

function getPaneTierBounds() {
  const vw = window.innerWidth || 1440;
  if (vw >= 1920) {
    return {
      leftDefault: 360,
      leftMin: 240,
      leftMax: Math.min(520, Math.floor(vw * 0.28)),
      rightDefault: MOD_BTN_W * 3 + MOD_GRID_GAP * 2 + 24,
      rightMin: MOD_BTN_W * 2 + MOD_GRID_GAP + 24,
      rightMax: Math.min(920, Math.floor(vw * 0.44)),
      minCenter: 540,
      rightIsOverlay: false,
    };
  }
  if (vw >= 960 && vw <= 1279) {
    return {
      leftDefault: 300,
      leftMin: 220,
      leftMax: Math.min(360, Math.floor(vw * 0.36)),
      rightDefault: 480,
      rightMin: 320,
      rightMax: Math.min(580, Math.floor(vw * 0.56)),
      minCenter: 460,
      rightIsOverlay: true,
    };
  }
  return {
    leftDefault: 308,
    leftMin: 220,
    leftMax: 440,
    rightDefault: ALIGNED_RIGHT_DEFAULT,
    rightMin: MOD_BTN_W * 2 + MOD_GRID_GAP + 16,
    rightMax: 696,
    minCenter: 480,
    rightIsOverlay: vw < 1280,
  };
}

function getEffectivePaneWidths() {
  const bounds = getPaneTierBounds();
  const vw = window.innerWidth || 1440;
  let left = Math.max(bounds.leftMin, Math.min(bounds.leftMax, state.leftWidth ?? bounds.leftDefault));
  let right = Math.max(bounds.rightMin, Math.min(bounds.rightMax, state.rightWidth ?? bounds.rightDefault));

  if (vw >= 960) {
    const leftActive = !state.pcSidebarCollapsed;
    const rightInline = state.rightPanelOpen && !bounds.rightIsOverlay;
    const resizerBudget = (leftActive ? PANE_RESIZER_W : 0) + (rightInline ? PANE_RESIZER_W : 0);
    const maxCombined = Math.max(220, vw - resizerBudget - bounds.minCenter);

    if (leftActive && rightInline) {
      if (left + right > maxCombined) {
        const minSum = bounds.leftMin + bounds.rightMin;
        if (maxCombined <= minSum) {
          left = bounds.leftMin;
          right = Math.max(bounds.rightMin, maxCombined - left);
        } else {
          const extraAvail = maxCombined - minSum;
          const extraLeft = Math.max(0, left - bounds.leftMin);
          const extraRight = Math.max(0, right - bounds.rightMin);
          const extraSum = extraLeft + extraRight || 1;
          left = Math.round(bounds.leftMin + (extraAvail * extraLeft) / extraSum);
          right = Math.max(bounds.rightMin, maxCombined - left);
        }
      }
    } else if (leftActive) {
      left = Math.max(bounds.leftMin, Math.min(left, maxCombined));
    } else if (rightInline) {
      right = Math.max(bounds.rightMin, Math.min(right, maxCombined));
    }
  }
  return { left, right, bounds };
}

function syncPaneDensityClasses(bodyEl, left, right, bounds) {
  if (!bodyEl) return;
  const vw = window.innerWidth || 1440;
  const isDesktopGrid = vw >= 960;
  const leftCompact = isDesktopGrid && !state.pcSidebarCollapsed && left < 324;
  const leftTight = isDesktopGrid && !state.pcSidebarCollapsed && left < 296;
  const rightInline = isDesktopGrid && state.rightPanelOpen && !bounds?.rightIsOverlay;
  const rightCompact = rightInline && right < 350;
  const usedLeft = isDesktopGrid && !state.pcSidebarCollapsed ? left + PANE_RESIZER_W : 0;
  const usedRight = rightInline ? right + PANE_RESIZER_W : 0;
  const centerW = vw - usedLeft - usedRight;
  const centerCompact = isDesktopGrid && centerW < 560;
  bodyEl.classList.toggle("is-left-compact", leftCompact);
  bodyEl.classList.toggle("is-left-tight", leftTight);
  bodyEl.classList.toggle("is-right-compact", rightCompact);
  bodyEl.classList.toggle("is-center-compact", centerCompact);
}

function applyEffectivePaneWidths() {
  const bodyEl = document.querySelector(".cockpit-body");
  if (!bodyEl) return;
  const { left, right, bounds } = getEffectivePaneWidths();
  bodyEl.style.setProperty("--left-w", `${left}px`);
  bodyEl.style.setProperty("--right-w", `${right}px`);
  syncPaneDensityClasses(bodyEl, left, right, bounds);
}

const PANE_SNAP_BTN_THRESHOLD = 18;
const PANE_SNAP_LANDMARK_THRESHOLD = 14;
const PANE_SNAP_SYMMETRIC_THRESHOLD = 12;

function dedupePaneSnapTargets(rawTargets, minVal, maxVal) {
  const sorted = rawTargets
    .filter((t) => Number.isFinite(t.width) && t.width >= minVal && t.width <= maxVal)
    .sort((a, b) => a.priority - b.priority || a.width - b.width);
  const kept = [];
  for (const item of sorted) {
    if (kept.some((k) => Math.abs(k.width - item.width) < 16)) continue;
    kept.push(item);
  }
  return kept;
}

function collectPaneSnapTargets({ side, vw, bounds, effLeft, effRight, maxLeft, maxRight }) {
  const targets = [];

  if (side === "right") {
    const topbarBtns = Array.from(document.querySelectorAll(".topbar-actions .btn")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    for (const btn of topbarBtns) {
      const r = btn.getBoundingClientRect();
      // Right-pane starts flush with r.left; 8px resizer fills exact --grid-gap so [工作区] aligns with previous button's right AND [文件] aligns with r.left simultaneously!
      const alignedW = Math.round(vw - r.left);
      targets.push({
        width: alignedW,
        guideX: Math.round(r.left - PANE_RESIZER_W / 2),
        threshold: PANE_SNAP_BTN_THRESHOLD,
        priority: 1,
        kind: "topbar-btn",
      });
    }
    targets.push({
      width: bounds.rightDefault,
      guideX: Math.round(vw - bounds.rightDefault - PANE_RESIZER_W / 2),
      threshold: PANE_SNAP_BTN_THRESHOLD,
      priority: 1,
      kind: "default",
    });
    if (!state.pcSidebarCollapsed) {
      targets.push({
        width: effLeft,
        guideX: Math.round(vw - effLeft - PANE_RESIZER_W / 2),
        threshold: PANE_SNAP_SYMMETRIC_THRESHOLD,
        priority: 2,
        symmetric: true,
        kind: "symmetric",
      });
    }
    return dedupePaneSnapTargets(targets, bounds.rightMin, maxRight);
  }

  // Left pane: snap to topbar brand/code/server landmarks, right-pane symmetry, and tier default
  const brandGroup = document.querySelector(".topbar .brand-group");
  const brandGap = brandGroup ? parseFloat(getComputedStyle(brandGroup).columnGap || getComputedStyle(brandGroup).gap) || 9 : 9;
  const landmarkSelectors = [".topbar .brand-home-link", ".topbar .brand-code", ".topbar .server-name"];
  for (const sel of landmarkSelectors) {
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const gapCenterX = r.right + brandGap / 2;
      targets.push({
        width: Math.round(gapCenterX - PANE_RESIZER_W / 2),
        guideX: Math.round(gapCenterX),
        threshold: PANE_SNAP_LANDMARK_THRESHOLD,
        priority: 1,
        kind: "topbar-landmark",
      });
    }
  }
  if (state.rightPanelOpen && !bounds.rightIsOverlay) {
    targets.push({
      width: effRight,
      guideX: Math.round(effRight + PANE_RESIZER_W / 2),
      threshold: PANE_SNAP_LANDMARK_THRESHOLD,
      priority: 2,
      symmetric: true,
      kind: "symmetric",
    });
  }
  targets.push({
    width: bounds.leftDefault,
    guideX: Math.round(bounds.leftDefault + PANE_RESIZER_W / 2),
    threshold: PANE_SNAP_SYMMETRIC_THRESHOLD,
    priority: 3,
    kind: "default",
  });
  return dedupePaneSnapTargets(targets, bounds.leftMin, maxLeft);
}

function findPaneSnapHit(rawWidth, targets, { bypass = false } = {}) {
  if (bypass || !Array.isArray(targets) || targets.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  for (const t of targets) {
    const dist = Math.abs(rawWidth - t.width);
    if (dist <= t.threshold && (dist < bestDist || (dist === bestDist && t.priority < best.priority))) {
      best = t;
      bestDist = dist;
    }
  }
  return best;
}

function showPaneSnapGuide(guideX) {
  let el = document.getElementById("pane-snap-guide");
  if (!el) {
    el = document.createElement("div");
    el.id = "pane-snap-guide";
    el.className = "pane-snap-guide";
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
  }
  el.style.left = `${Math.round(guideX)}px`;
  el.hidden = false;
}

function hidePaneSnapGuide() {
  const el = document.getElementById("pane-snap-guide");
  if (el) el.remove();
}

const MAX_DETAIL_CACHE = 120;
const DEFAULT_DETAIL_LIMIT = 15;
const MAX_MD_CACHE = 800;
const MODEL_PREFS_KEY = "lmcp_ui_model_prefs";
const EFFORT_PREFS_KEY = "lmcp_ui_effort_prefs";
const HIDDEN_SESSIONS_KEY = "lmcp_ui_hidden_sessions";

function readJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    const serialized = JSON.stringify(value);
    if (localStorage.getItem(key) === serialized) return;
    localStorage.setItem(key, serialized);
  } catch {}
}

function setLocalStorageIfChanged(key, value) {
  try {
    const str = String(value);
    if (localStorage.getItem(key) === str) return;
    localStorage.setItem(key, str);
  } catch {}
}

function loadHiddenSessionSet() {
  const arr = readJsonStorage(HIDDEN_SESSIONS_KEY, []);
  return new Set(Array.isArray(arr) ? arr.map((x) => String(x || "")).filter(Boolean) : []);
}

const TOGGLED_GROUPS_STORAGE_KEY = "lmcp_ui_toggled_groups";

function normalizeRightTab(raw) {
  return raw === "diff" || raw === "shell" || raw === "subagents" || raw === "launcher" ? raw : "files";
}

function normalizePersistedRightTab(raw) {
  return raw === "diff" || raw === "shell" || raw === "subagents" ? raw : "files";
}

function getSafeSessionStorage() {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function getSafeLocalStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function loadUserToggledGroups() {
  const map = new Map();
  try {
    const raw = sessionStorage.getItem(TOGGLED_GROUPS_STORAGE_KEY);
    if (!raw) return map;
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) return map;
    for (const pair of entries.slice(-120)) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && pair[1] && typeof pair[1] === "object") {
        map.set(pair[0], { open: Boolean(pair[1].open), updatedAt: Number(pair[1].updatedAt || 0) });
      }
    }
  } catch {}
  return map;
}

function saveUserToggledGroups(map) {
  try {
    const entries = Array.from(map.entries()).slice(-120);
    sessionStorage.setItem(TOGGLED_GROUPS_STORAGE_KEY, JSON.stringify(entries));
  } catch {}
}

const state = {
  booting: true,
  authenticated: false,
  theme: readStoredTheme(),
  langPref: localStorage.getItem("lmcp_ui_lang") || "",
  serverLanguage: "auto",
  serverName: "",
  deviceId: "",
  hostDeviceId: "",
  activeDeviceId: "",
  activeDeviceError: null,
  activePeerPermission: "",
  peersDevices: [],
  peersSelf: null,
  peersLoaded: false,
  peersIsTempTunnel: false,
  deviceSelectorOpen: false,
  showPeersModal: false,
  peersModalLoading: false,
  peersDiscovery: { active: false, nearby: [], pendingRequests: [] },
  peersInvitePerm: "full",
  peersCopiedInvite: false,
  peersCreatingInvite: false,
  peersJoinInput: "",
  peersJoining: false,
  peersEditingId: "",
  peersEditingAlias: "",
  peersRequestedIds: new Set(),
  connectionMode: "tunnel",
  isLoopback: null,
  allowedRoots: [],
  capabilities: {},
  shareModal: null,
  engines: [],
  modelsByEngine: {},
  projects: [],
  sessions: [],
  stats: null,
  hasMore: false,
  nextOffset: 0,
  listLoading: false,
  listFetching: false,
  loadingMore: false,
  loadingProjectKey: "",
  visibleRecentLimit: 40,
  visibleProjectGroupLimit: 20,
  sessionListScrollTop: 0,
  mobileFilterExpanded: false,
  mobileTopMenuOpen: false,
  rttPopoverOpen: false,
  rttPopoverOrigin: "",
  transportState: "idle",
  transportMode: "ws",
  transportClientId: "",
  routePref: (() => {
    try {
      const v = String(localStorage.getItem("lmcp_ui_route_pref") || "").trim();
      return v === "p2p_prefer" || v === "relay_only" ? v : "auto";
    } catch {
      return "auto";
    }
  })(),
  netStats: {
    lastRttMs: null,
    avgRttMs: null,
    probeMedianMs: null,
    probing: false,
    consecutiveFailures: 0,
    disconnectedSince: 0,
    showOfflineAlert: false,
    online: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
    lastMeasuredAt: 0,
    transportMode: "ws",
    linkRoute: "",
    routeType: "relay",
    p2pActive: false,
    p2pState: "idle",
    p2pUpgradeCount: 0,
    p2pDowngradeCount: 0,
    lastDowngradeReason: "",
    lastDowngradeAt: 0,
    p2pRpcCount: 0,
    p2pEventCount: 0,
    p2pPeerId: "",
    p2pPair: null,
    wsOpenCount: 0,
    sseOpenCount: 0,
    reconnectCount: 0,
    subscribeCount: 0,
  },
  loadingDetailFor: "",
  showDetailSkeleton: "",
  loadingOlderFor: "",
  olderErrorFor: "",
  olderErrorMsg: "",
  lastOlderLoadAt: 0,
  pagedSessions: new Set(),
  sessionView: localStorage.getItem("lmcp_ui_session_view") || "projects",
  expandedProjects: new Map(), // projectKey -> boolean
  projectItemWindow: new Map(), // projectKey -> visible cap
  anchoredProjectOrder: [],
  listRefreshPaused: false,
  listHovering: false,
  listPointerDown: false,
  listTouchActive: false,
  listTouchFrozenUntil: 0,
  listScrollFrozenUntil: 0,
  pendingListPatch: false,
  pendingListSnapshot: null,
  editingSessionId: "",
  editingSessionScope: "",
  editingSessionDraft: "",
  renamingSession: false,
  sessionMenuId: "",
  sessionMenuCopyOpen: false,
  sessionMenuAnchorRect: null,
  showArchived: false,
  engineFilters: [],
  projectFilters: [],
  engineFilter: "all",
  projectFilter: "all",
  runningOnly: false,
  searchQuery: "",
  batchMode: false,
  selectedBatchIds: new Set(),
  lastBatchAnchorId: "",
  hiddenSessionIds: loadHiddenSessionSet(),
  selectedId: "",
  pendingRoute: null,
  enteredDetailFromList: false,
  mobileDetailOpen: false,
  tabletDrawerOpen: false,
  pcSidebarCollapsed: false,
  leftWidth: readStoredWidth(LEFT_W_STORAGE_KEY),
  rightWidth: readStoredWidth(RIGHT_W_STORAGE_KEY),
  rightPanelOpen: localStorage.getItem("lmcp_ui_right_open") === "1",
  rightTab: normalizePersistedRightTab(localStorage.getItem("lmcp_ui_right_tab") || "files"),
  rightTabs: [],
  activeRightTabId: "",
  launcherQuery: "",
  openCombo: "",
  openComboFromPlus: false,
  comboQuery: "",
  mentionCwd: "",
  mentionSub: "",
  mentionEntries: [],
  mentionLoading: false,
  mentionError: "",
  skills: [],
  skillsLoaded: false,
  selectedSkillsBySession: new Map(),
  selectedCapabilitiesBySession: new Map(),
  selectedPresetsBySession: new Map(),
  selectedAskOptionsBySession: new Map(),
  attachmentsBySession: new Map(),
  pastedSnippetsBySession: new Map(),
  ringPopoverOpen: false,
  ringPopoverPinned: false,
  modelByEngine: readJsonStorage(MODEL_PREFS_KEY, {}),
  effortByEngine: readJsonStorage(EFFORT_PREFS_KEY, {}),
  modelsAutoRefreshed: false,
  agPermPreset: "",
  agPermAvailable: false,
  agPermLoading: false,
  agPermSaving: false,
  agPermLoadedAt: 0,
  permModeByKey: new Map(),
  permissionBusy: false,
  activeDetail: null,
  stickyBottom: true,
  hasUnreadBelow: false,
  openedSessions: new Set(),
  optimisticMessagesBySession: new Map(),
  pendingHandoffTargetBySession: new Map(),
  rawSegmentViewBySession: new Map(),
  drawerTimelineLock: null,
  rightTabScrollByKey: new Map(),
  shellScrollById: new Map(),
  userToggledGroups: loadUserToggledGroups(), // gKey -> { open, updatedAt }
  expandedStepDetails: new Set(), // stepKey
  stepDetailCache: new Map(), // `${sessionId}::${stepId}` -> { loading, error, data }
  expandedCodeBlocks: new Set(), // blockKey
  expandedUserMessages: new Set(), // userMsgKey
  subagentSelectedId: "",
  subagentDetail: null,
  subagentLoading: false,
  subagentError: "",
  subagentDraft: "",
  subagentSending: false,
  draftBySession: new Map(),
  pendingClientMsgBySession: new Map(),
  sending: false,
  sendingSessionId: "",
  stopping: false,
  filesCwd: "",
  filesSub: "",
  filesProjectKey: "",
  filesEntries: [],
  filesEntriesCwd: "",
  filesEntriesSub: "",
  filesLoading: false,
  filesRefreshingSilent: false,
  filesLastLoadedAt: 0,
  filesError: "",
  filesCreatingKind: "",
  filesCreateDraft: "",
  filesCreateBusy: false,
  filesCreateError: "",
  filesSelectMode: false,
  filesSelectedPaths: new Set(),
  filesLastSelectAnchor: "",
  filesDeleteModal: null,
  openFile: null,
  fileLoadingTarget: null,
  fileViewMode: "preview",
  openFileHighlight: null,
  pendingRightScroll: null,
  fileSliceLoadingDir: "",
  fileEditing: false,
  fileDraft: "",
  fileSaving: false,
  diffCwd: "",
  diffData: null,
  diffLoading: false,
  diffError: "",
  shells: [],
  activeShellId: "",
  shellChunksById: new Map(),
  shellSeqById: new Map(),
  shellHistory: [],
  shellHistoryIdx: -1,
  shellCmdDraft: "",
  shellCursorPos: 0,
  shellComposingText: "",
  shellCompletions: null,
  shellLoading: false,
  quoteText: "",
  listScope: localStorage.getItem("lmcp_ui_list_scope") || "all",
  rooms: [],
  botTemplates: [],
  activeRoomId: "",
  activeRoomDetail: null,
  roomRightTab: "nodes",
  roomMasterMenuOpen: false,
  roomMentionOpen: false,
  roomMentionQuery: "",
  mobileTab: (() => {
    try {
      const qTab = String(new URLSearchParams(window.location.search).get("tab") || "").trim().toLowerCase();
      if (qTab === "automation") return "me";
      if (["messages", "contacts", "me"].includes(qTab)) return qTab;
    } catch {}
    return "messages";
  })(),
  meSubView: (() => {
    try {
      const qTab = String(new URLSearchParams(window.location.search).get("tab") || "").trim().toLowerCase();
      if (qTab === "automation") return "automation";
    } catch {}
    return "";
  })(),
  highlightedQuestionId: (() => {
    try {
      return String(new URLSearchParams(window.location.search).get("questionId") || "").trim();
    } catch {
      return "";
    }
  })(),
  mobileQuickAddOpen: false,
  pendingQuestions: [],
  pendingQuestionCount: 0,
  questionDrafts: new Map(),
  globalPolicy: null,
  policyDraft: null,
  allRoomsTriggers: new Map(),
  roomDraftById: new Map(),
  pendingRoomClientMsgById: new Map(),
  roomSending: false,
  roomSendingId: "",
  roomKilling: false,
  roomModal: "",
  roomPickerActiveDeviceId: "",
  roomPickerSelected: new Map(),
  roomPickerModels: new Map(),
  roomPickerTitle: "",
  roomRenamingId: "",
  roomDeleteConfirmId: "",
  returnToRoomId: "",
  showCreateModal: false,
  creating: false,
  createEngine: "",
  createCwd: "",
  createModel: "",
  createEffort: "",
  createPrompt: "",
  showProjectModal: false,
  creatingProject: false,
  projectNameInput: "",
  projectParentDir: "",
  projectGitInit: true,
  showPermsModal: false,
  showQuotaModal: false,
  quotaLoading: false,
  quotaError: "",
  quotaData: null,
  dismissedSecretHashesBySession: new Map(),
  showEnvSecretModal: false,
  envSecretKey: "",
  envSecretValue: "",
  envSecretVisible: false,
  envSecretSaving: false,
  envSecretDetected: null,
  lightboxImage: null,
  updateStatus: null,
  modelsLoading: false,
  uiUpdatePending: false,
  uiUpdateAutoReloading: false,
  toasts: [],
};

const MAX_ROOM_DETAIL_CACHE = 12;
const detailCache = new Map();
const roomDetailCache = new Map();
const markdownHtmlCache = new Map();
const inflightPrefetch = new Set();
const inflightPrefetchPromises = new Map();
const prefetchCooldown = new Map();
const readingAnchorMemMap = loadReadingAnchorsMap(getSafeSessionStorage());
const workspaceContextMemMap = loadWorkspaceContextsMap(getSafeLocalStorage());

let liveWs = null;
let liveSse = null;
let liveMode = "ws";
let liveWebRtcEnabled = true;
let liveWebRtcIceServers = [];
let liveWebRtcUpgradeTimer = null;
let wsSupported = typeof WebSocket === "function";
let wsEverOpened = false;
let wsConsecutiveOpenFailures = 0;
let liveHadConnectedOnce = false;
let liveReconnectAttempts = 0;
let liveReconnectTimer = null;
let liveWatchdogTimer = null;
let wsHandshakeTimer = null;
let watchdogProbeInflight = false;
let sendInflightSeq = 0;
let roomSendInflightSeq = 0;
let livePingTimer = null;
let liveInitialPingTimer = null;
let graceAlertTimer = null;
let liveLastMessageAt = 0;
let liveSubscribed = { sessionId: "", terminalId: "", workspaceCwd: "" };
const pendingWsPings = new Map();
let wsPingSeq = 0;
let sseClientId = "";
let lastFocusSyncAt = 0;
let postSendFallbackTimer = null;
let pendingSelectionDeltaDetail = null;
let cockpitBootSeq = 0;
let listLoadSeq = 0;
let lastSessionsListQuery = "";
let lastSessionsListEtag = "";
let warmTopSessionTimer = null;
let detailLoadSeq = 0;
let detailAbort = null;
let olderAbort = null;
let activePrefetchCtl = null;
let activePrefetchId = "";
let detailSkeletonTimer = null;
let prefetchTimer = null;
let listSentinelObserver = null;
let anchorPersistTimer = null;
let rightScrollPersistTimer = null;
let filterRefreshTimer = null;
let quoteDebounceTimer = null;
let searchDebounceTimer = null;
let ringHoverTimer = null;
let composerDragDepth = 0;

function hashTextFnv1a(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${(h >>> 0).toString(36)}:${s.length}`;
}

function getDetailCache(sessionId) {
  if (!sessionId || !detailCache.has(sessionId)) return null;
  const entry = detailCache.get(sessionId);
  detailCache.delete(sessionId);
  detailCache.set(sessionId, entry);
  return entry;
}

function putDetailCache(sessionId, patch = {}) {
  if (!sessionId) return null;
  const savedAnchor = getStoredReadingAnchor(getSafeSessionStorage(), readingAnchorMemMap, sessionId);
  const prev = detailCache.get(sessionId) || {
    session: null,
    scrollTop: savedAnchor?.scrollTop ?? null,
    stickyBottom: savedAnchor ? savedAnchor.stickyBottom !== false : true,
    anchorKey: savedAnchor?.anchorKey || "",
    anchorOffset: savedAnchor?.anchorOffset || 0,
  };
  const next = {
    session: patch.session !== undefined ? patch.session : prev.session,
    scrollTop: patch.scrollTop !== undefined ? patch.scrollTop : prev.scrollTop,
    stickyBottom: patch.stickyBottom !== undefined ? patch.stickyBottom : prev.stickyBottom,
    anchorKey: patch.anchorKey !== undefined ? patch.anchorKey : prev.anchorKey,
    anchorOffset: patch.anchorOffset !== undefined ? patch.anchorOffset : prev.anchorOffset,
  };
  detailCache.delete(sessionId);
  detailCache.set(sessionId, next);
  while (detailCache.size > MAX_DETAIL_CACHE) {
    const oldestKey = detailCache.keys().next().value;
    if (oldestKey) detailCache.delete(oldestKey);
    else break;
  }
  return next;
}

function getRoomDetailCache(roomId) {
  if (!roomId || !roomDetailCache.has(roomId)) return null;
  const entry = roomDetailCache.get(roomId);
  roomDetailCache.delete(roomId);
  roomDetailCache.set(roomId, entry);
  return entry;
}

function putRoomDetailCache(roomId, detail) {
  if (!roomId || !detail || !detail.room) return null;
  roomDetailCache.delete(roomId);
  roomDetailCache.set(roomId, detail);
  while (roomDetailCache.size > MAX_ROOM_DETAIL_CACHE) {
    const oldestKey = roomDetailCache.keys().next().value;
    if (oldestKey) roomDetailCache.delete(oldestKey);
    else break;
  }
  return detail;
}

let bootSnapshotWriteTimer = null;

function collectBootSnapshotHints(overrideOrigin = "") {
  const activeMobile = isEmbeddedAndroidShell() ? readActiveMobileDevice() : null;
  const fallbackOrigin =
    overrideOrigin ||
    activeMobile?.origin ||
    bootedMobileOrigin ||
    (typeof window !== "undefined" ? window.location.origin : "");
  return {
    activeDeviceId: state.activeDeviceId || activeMobile?.deviceId || "",
    deviceId: state.deviceId || activeMobile?.deviceId || "",
    hostDeviceId: state.hostDeviceId || "",
    origin: overrideOrigin || activeMobile?.origin || bootedMobileOrigin || "",
    fallbackOrigin,
  };
}

function applyBootSnapshotToState(snap, { routeDeviceId = "", hasPendingRoute = false } = {}) {
  if (!snap || typeof snap !== "object") return false;
  if (!routeDeviceId && snap.hostDeviceId && !state.hostDeviceId) {
    state.hostDeviceId = snap.hostDeviceId;
  }
  if (!routeDeviceId && !state.activeDeviceId && (snap.activeDeviceId || snap.hostDeviceId)) {
    state.activeDeviceId = snap.activeDeviceId || snap.hostDeviceId;
  }
  if (!state.deviceId && (snap.deviceId || state.activeDeviceId)) {
    state.deviceId = snap.deviceId || state.activeDeviceId || "";
  }
  if (snap.serverName) state.serverName = snap.serverName;
  if (snap.connectionMode) state.connectionMode = snap.connectionMode;
  if (typeof snap.isLoopback === "boolean") state.isLoopback = snap.isLoopback;
  if (snap.serverLanguage) {
    state.serverLanguage = snap.serverLanguage;
    syncLanguage();
  }
  if (Array.isArray(snap.allowedRoots)) state.allowedRoots = snap.allowedRoots;
  if (snap.capabilities && typeof snap.capabilities === "object") state.capabilities = snap.capabilities;
  if (Array.isArray(snap.engines)) state.engines = snap.engines;
  if (snap.modelsByEngine && typeof snap.modelsByEngine === "object") {
    state.modelsByEngine = snap.modelsByEngine;
  }
  if (Array.isArray(snap.projects)) state.projects = snap.projects;
  if (snap.stats && typeof snap.stats === "object") state.stats = snap.stats;
  if (snap.hasMore !== undefined) state.hasMore = Boolean(snap.hasMore);
  if (snap.nextOffset !== undefined) state.nextOffset = Number(snap.nextOffset || 0) || 0;
  if (Array.isArray(snap.sessions)) state.sessions = snap.sessions;
  if (Array.isArray(snap.rooms)) state.rooms = snap.rooms;
  if (Array.isArray(snap.botTemplates)) state.botTemplates = snap.botTemplates;
  if (Array.isArray(snap.pendingQuestions)) state.pendingQuestions = snap.pendingQuestions;
  if (snap.pendingQuestionCount !== undefined) {
    state.pendingQuestionCount = Number(snap.pendingQuestionCount || 0) || 0;
  }
  if (snap.globalPolicy) state.globalPolicy = snap.globalPolicy;
  if (Array.isArray(snap.peersDevices) && snap.peersDevices.length > 0) {
    state.peersDevices = snap.peersDevices;
    state.peersLoaded = true;
  }
  if (snap.peersSelf && typeof snap.peersSelf === "object") {
    state.peersSelf = snap.peersSelf;
  }
  if (!state.createCwd || !state.createEngine) {
    resolveCreateModalDefaults();
  }

  if (Array.isArray(snap.details)) {
    for (const det of snap.details) {
      if (det?.id && !detailCache.has(det.id)) {
        putDetailCache(det.id, { session: det });
      }
    }
  }
  if (Array.isArray(snap.roomDetails)) {
    for (const rd of snap.roomDetails) {
      if (rd?.room?.id && !roomDetailCache.has(rd.room.id)) {
        putRoomDetailCache(rd.room.id, rd);
      }
    }
  }

  if (state.selectedId) {
    const cachedDet = getDetailCache(state.selectedId)?.session;
    if (cachedDet) {
      state.activeDetail = reconcileOptimisticWithServer(state.selectedId, cachedDet);
    }
  } else if (!hasPendingRoute && !isPhoneViewport()) {
    const visible = getFilteredSessions();
    if (visible.length > 0) {
      state.selectedId = visible[0].id;
      const firstCached = getDetailCache(visible[0].id)?.session;
      if (firstCached) {
        state.activeDetail = reconcileOptimisticWithServer(visible[0].id, firstCached);
      }
    }
  }
  if (state.activeRoomId) {
    const cachedRoom = getRoomDetailCache(state.activeRoomId);
    if (cachedRoom) {
      state.activeRoomDetail = cachedRoom;
    }
  }
  return Boolean(
    (snap.sessions && snap.sessions.length > 0) ||
      (snap.rooms && snap.rooms.length > 0) ||
      snap.serverName ||
      snap.hostDeviceId
  );
}

function persistBootSnapshotNow() {
  if (!state.authenticated) return false;
  const storage = getSafeLocalStorage();
  if (!storage) return false;
  if (
    !state.serverName &&
    !state.hostDeviceId &&
    (!Array.isArray(state.sessions) || state.sessions.length === 0) &&
    (!Array.isArray(state.rooms) || state.rooms.length === 0)
  ) {
    return false;
  }
  return writeBootSnapshotSync(storage, collectBootSnapshotHints(), {
    hostDeviceId: state.hostDeviceId,
    activeDeviceId: state.activeDeviceId,
    deviceId: state.deviceId,
    serverName: state.serverName,
    connectionMode: state.connectionMode,
    isLoopback: state.isLoopback,
    serverLanguage: state.serverLanguage,
    allowedRoots: state.allowedRoots,
    capabilities: state.capabilities,
    engines: state.engines,
    modelsByEngine: state.modelsByEngine,
    projects: state.projects,
    stats: state.stats,
    hasMore: state.hasMore,
    nextOffset: state.nextOffset,
    sessions: state.sessions,
    rooms: state.rooms,
    botTemplates: state.botTemplates,
    pendingQuestions: state.pendingQuestions,
    pendingQuestionCount: state.pendingQuestionCount,
    globalPolicy: state.globalPolicy,
    peersDevices: state.peersDevices,
    peersSelf: state.peersSelf,
    detailEntries: Array.from(detailCache.entries()),
    roomDetailEntries: Array.from(roomDetailCache.entries()),
  });
}

function schedulePersistBootSnapshot({ immediate = false } = {}) {
  if (immediate) {
    if (bootSnapshotWriteTimer) {
      clearTimeout(bootSnapshotWriteTimer);
      bootSnapshotWriteTimer = null;
    }
    persistBootSnapshotNow();
    return;
  }
  if (bootSnapshotWriteTimer) return;
  bootSnapshotWriteTimer = setTimeout(() => {
    bootSnapshotWriteTimer = null;
    persistBootSnapshotNow();
  }, 300);
}

function getSessionReadingAnchor(sessionId) {
  if (!sessionId) return null;
  const stored = getStoredReadingAnchor(getSafeSessionStorage(), readingAnchorMemMap, sessionId);
  const cached = detailCache.get(sessionId);
  if (cached && (cached.scrollTop !== null || cached.anchorKey || cached.stickyBottom === false)) {
    return {
      scrollTop: Number(cached.scrollTop ?? stored?.scrollTop ?? 0) || 0,
      stickyBottom: cached.stickyBottom !== false,
      anchorKey: cached.anchorKey || stored?.anchorKey || "",
      anchorOffset: Number(cached.anchorOffset ?? stored?.anchorOffset ?? 0) || 0,
    };
  }
  return stored;
}

function persistSessionReadingAnchor(sessionId, anchorPatch = {}) {
  if (!sessionId) return null;
  const saved = setStoredReadingAnchor(getSafeSessionStorage(), readingAnchorMemMap, sessionId, anchorPatch);
  if (saved) {
    putDetailCache(sessionId, {
      scrollTop: saved.scrollTop,
      stickyBottom: saved.stickyBottom,
      anchorKey: saved.anchorKey,
      anchorOffset: saved.anchorOffset,
    });
  }
  return saved;
}

let isHorizontalSwipeActive = false;
let abortActiveSwipeGesture = null;
let activeForegroundDetailFetch = null;
let drawerRestoreRafId = 0;
let timelineResizeObserver = null;
let timelineObservedEl = null;
let timelineObservedInner = null;
let stickyBottomRaf1 = 0;
let stickyBottomRaf2 = 0;
let stickyBottomSettleTimer = null;
let nextOptimisticMsgSeq = 1;

function isElementLaidOut(el) {
  if (!el) return false;
  return Number(el.clientHeight || 0) > 0 && Number(el.scrollHeight || 0) > 0;
}

function isOverlayDrawerActive() {
  return Boolean(
    (state.rightPanelOpen && isDrawerRightViewport()) ||
      (state.tabletDrawerOpen && isTabletViewport())
  );
}

function hasRenderedTimelineItems(tl, sessionId) {
  if (!tl || !sessionId) return false;
  if (state.activeDetail?.id !== sessionId) return false;
  if (!Array.isArray(state.activeDetail.timeline) || state.activeDetail.timeline.length === 0) return false;
  const inner = tl.querySelector(".timeline-inner");
  return Boolean(inner && inner.dataset.sessionId === sessionId);
}

function captureAndPersistActiveTimelineAnchor() {
  const sid = state.selectedId;
  const tl = document.getElementById("timeline-region");
  if (!hasRenderedTimelineItems(tl, sid) || !isElementLaidOut(tl)) return null;
  if (isOverlayDrawerActive() && state.drawerTimelineLock?.sessionId === sid) {
    return state.drawerTimelineLock;
  }
  const anchor = captureTimelineReadingAnchor(tl, {
    stickyBottom: state.stickyBottom,
    includeAnchor: true,
    rejectHidden: true,
  });
  if (!anchor) return null;
  return persistSessionReadingAnchor(sid, anchor);
}

function captureTimelineLockSnapshot({ force = false, persistLock = true } = {}) {
  const sid = state.selectedId;
  if (!sid) return null;
  if (persistLock && !force && state.drawerTimelineLock && state.drawerTimelineLock.sessionId === sid) {
    return state.drawerTimelineLock;
  }
  const tl = document.getElementById("timeline-region");
  if (hasRenderedTimelineItems(tl, sid) && isElementLaidOut(tl)) {
    const anchor = captureTimelineReadingAnchor(tl, {
      stickyBottom: state.stickyBottom,
      includeAnchor: true,
      rejectHidden: true,
    });
    if (anchor) {
      const distFromBottom = Math.max(0, Number(tl.scrollHeight || 0) - Number(tl.scrollTop || 0) - Number(tl.clientHeight || 0));
      const snap = {
        sessionId: sid,
        ...anchor,
        scrollTop: Number(tl.scrollTop || 0),
        stickyBottom: Boolean(state.stickyBottom),
        distFromBottom,
        scrollHeight: Number(tl.scrollHeight || 0),
        clientHeight: Number(tl.clientHeight || 0),
      };
      if (persistLock) {
        state.drawerTimelineLock = snap;
      }
      persistSessionReadingAnchor(sid, anchor);
      return snap;
    }
  }
  const saved = getSessionReadingAnchor(sid);
  if (saved) {
    const snap = {
      sessionId: sid,
      ...saved,
      distFromBottom: saved.stickyBottom !== false ? 0 : STICKY_BOTTOM_THRESHOLD + 1,
    };
    if (persistLock) {
      state.drawerTimelineLock = snap;
    }
    return snap;
  }
  return null;
}

function markProgrammaticTimelineScroll(tl, { targetTop = null, durationMs = 150, mode = "instant" } = {}) {
  if (!tl) return;
  tl.__programmaticScrollMode = mode;
  tl.__programmaticTargetTop = targetTop === null ? Number(tl.scrollTop || 0) : Number(targetTop);
  tl.__programmaticScrollUntil = nowPerfMs() + durationMs;
}

function restoreTimelineToSnapshot(tl, snap, { forceAnchor = true } = {}) {
  if (!tl || !snap || !isElementLaidOut(tl)) return false;
  restoreTimelineReadingPosition(tl, snap, { forceAnchor });
  markProgrammaticTimelineScroll(tl, { targetTop: tl.scrollTop, durationMs: 200, mode: "instant" });
  const distBottom = Math.max(0, Number(tl.scrollHeight || 0) - Number(tl.scrollTop || 0) - Number(tl.clientHeight || 0));
  if (forceAnchor) {
    const grewWhileLocked =
      Number.isFinite(Number(snap.scrollHeight)) &&
      Number(snap.scrollHeight) > 0 &&
      Number(tl.scrollHeight || 0) > Number(snap.scrollHeight) + 2 &&
      distBottom > 2;
    state.stickyBottom = !grewWhileLocked && snap.stickyBottom !== false && distBottom <= STICKY_BOTTOM_THRESHOLD;
    if (grewWhileLocked) {
      state.hasUnreadBelow = true;
    }
  }
  if (typeof tl.__setLastTop === "function") tl.__setLastTop(tl.scrollTop);
  updateScrollBottomPill();
  return true;
}

function cancelPendingDrawerRestoreVerify() {
  if (drawerRestoreRafId) {
    cancelAnimationFrame(drawerRestoreRafId);
    drawerRestoreRafId = 0;
  }
}

function restoreLockedTimelinePosition({ releaseLock = false } = {}) {
  cancelPendingDrawerRestoreVerify();
  const lock = state.drawerTimelineLock;
  if (!lock || lock.sessionId !== state.selectedId) {
    if (releaseLock) state.drawerTimelineLock = null;
    return;
  }
  const tl = document.getElementById("timeline-region");
  let expectedTop = lock.scrollTop;
  if (tl && hasRenderedTimelineItems(tl, lock.sessionId) && isElementLaidOut(tl)) {
    restoreTimelineToSnapshot(tl, lock, { forceAnchor: true });
    expectedTop = Number(tl.scrollTop || 0);
    persistSessionReadingAnchor(lock.sessionId, {
      scrollTop: expectedTop,
      stickyBottom: state.stickyBottom,
      anchorKey: lock.anchorKey || "",
      anchorOffset: lock.anchorOffset || 0,
    });
  }
  if (releaseLock) {
    state.drawerTimelineLock = null;
    const sid = lock.sessionId;
    drawerRestoreRafId = requestAnimationFrame(() => {
      drawerRestoreRafId = 0;
      if (isOverlayDrawerActive() || isHorizontalSwipeActive || state.selectedId !== sid) return;
      const liveTl = document.getElementById("timeline-region");
      if (!liveTl || !hasRenderedTimelineItems(liveTl, sid) || !isElementLaidOut(liveTl)) return;
      if (Math.abs(Number(liveTl.scrollTop || 0) - expectedTop) > 1.5) {
        restoreTimelineToSnapshot(liveTl, lock, { forceAnchor: true });
      }
    });
  }
}

const LOCAL_MD_IMG_BLOB_CACHE_MAX = 48;
const localMdImgBlobCache = new Map();
const localMdImgInFlight = new Map();

function parentDirOfPath(filePath) {
  const clean = String(filePath || "").replace(/[\\/]+$/, "");
  if (!clean) return "";
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return "/";
  if (idx === 2 && /^[a-zA-Z]:/.test(clean)) return `${clean.slice(0, 2)}${clean[2]}`;
  return clean.slice(0, idx);
}

function isAbsoluteFsPath(filePath) {
  const s = String(filePath || "");
  return /^(?:[a-zA-Z]:[\\/]|\/|\\\\)/.test(s);
}

function buildMarkdownLocalImageUrl(filePath, baseDir = "") {
  const cleanPath = String(filePath || "").trim();
  if (!cleanPath) return null;
  const params = new URLSearchParams({ path: cleanPath, mode: "preview", w: "1600" });
  const rawParams = new URLSearchParams({ path: cleanPath, mode: "raw" });
  if (!isAbsoluteFsPath(cleanPath) && baseDir) {
    params.set("cwd", baseDir);
    rawParams.set("cwd", baseDir);
  }
  const toPeerUrl = typeof toActiveDeviceUiUrl === "function" ? toActiveDeviceUiUrl : (u) => u;
  const previewPath = toPeerUrl(`/api/ui/workspace/file-raw?${params.toString()}`);
  const rawPath = toPeerUrl(`/api/ui/workspace/file-raw?${rawParams.toString()}`);
  const deferSrc = isMobileContainerEnv() || Boolean(typeof liveP2p !== "undefined" && liveP2p?.isActive?.());
  return {
    src: deferSrc ? previewPath : resolveApiUrl(previewPath),
    rawSrc: deferSrc ? rawPath : resolveApiUrl(rawPath),
    deferSrc,
  };
}

function markLocalMdImageFailed(img) {
  if (!(img instanceof HTMLImageElement) || img.dataset.localFailed === "1") return;
  img.dataset.localFailed = "1";
  const localPath = img.dataset.localPath || "";
  const altText = img.getAttribute("alt") || "";
  const fileName = shortPath(localPath) || localPath || altText || "image";
  const fallback = document.createElement("div");
  fallback.className = "md-img-fallback";
  const labelHtml = altText ? `<span class="md-img-fallback-alt">${esc(altText)}</span>` : "";
  const pathBtnHtml = localPath
    ? `<button type="button" class="md-file-link" data-action="open-file-link" data-file-path="${esc(localPath)}" title="${esc(localPath)}"><span class="md-file-link-text">${esc(fileName)}</span></button>`
    : "";
  fallback.innerHTML = `<span class="md-img-fallback-icon" aria-hidden="true">${ICONS.fileRead || ""}</span>${labelHtml}${pathBtnHtml}`;
  const fig = img.closest("figure.md-figure");
  if (fig && fig.querySelectorAll("img").length === 1) {
    fig.replaceWith(fallback);
  } else {
    img.replaceWith(fallback);
  }
}

function hydrateLocalMarkdownImages(container) {
  if (!container || typeof container.querySelectorAll !== "function") return;
  const imgs = container.querySelectorAll('img.md-img[data-local-image="1"]');
  for (const img of imgs) {
    if (!(img instanceof HTMLImageElement)) continue;
    const deferredSrc = img.dataset.localSrc || "";
    if (!deferredSrc || img.getAttribute("src")) continue;
    const cachedBlob = localMdImgBlobCache.get(deferredSrc);
    if (cachedBlob) {
      localMdImgBlobCache.delete(deferredSrc);
      localMdImgBlobCache.set(deferredSrc, cachedBlob);
      img.src = cachedBlob;
      continue;
    }
    let promise = localMdImgInFlight.get(deferredSrc);
    if (!promise) {
      promise = p2pMediaFetch(deferredSrc)
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          const blobUrl = URL.createObjectURL(blob);
          localMdImgBlobCache.set(deferredSrc, blobUrl);
          while (localMdImgBlobCache.size > LOCAL_MD_IMG_BLOB_CACHE_MAX) {
            const oldestKey = localMdImgBlobCache.keys().next().value;
            if (!oldestKey) break;
            const oldestUrl = localMdImgBlobCache.get(oldestKey);
            localMdImgBlobCache.delete(oldestKey);
            try {
              URL.revokeObjectURL(oldestUrl);
            } catch {}
          }
          return blobUrl;
        })
        .finally(() => {
          localMdImgInFlight.delete(deferredSrc);
        });
      localMdImgInFlight.set(deferredSrc, promise);
    }
    void promise
      .then((blobUrl) => {
        if (img.isConnected && img.dataset.localFailed !== "1") {
          img.src = blobUrl;
        }
      })
      .catch(() => {
        if (img.isConnected) markLocalMdImageFailed(img);
      });
  }
}

function renderTurnMarkdownCached(detailId, item, baseDir = "") {
  const copyLbl = UI_COPY.session.copyCode || "";
  const seqKey = item?.seq !== undefined && item?.seq !== null ? String(item.seq) : "";
  const effectiveBase =
    baseDir || (state.activeDetail?.id === detailId ? state.activeDetail?.cwd : "") || getActiveWorkspaceCwd() || "";
  const mobileFlag = isMobileContainerEnv() ? "m" : "w";
  const key = `${detailId}|${seqKey}|${item?.kind || ""}|${copyLbl}|${effectiveBase}|${mobileFlag}|${hashTextFnv1a(item?.text || "")}`;
  if (markdownHtmlCache.has(key)) {
    const html = markdownHtmlCache.get(key);
    markdownHtmlCache.delete(key);
    markdownHtmlCache.set(key, html);
    return html;
  }
  const html = renderMarkdown(item?.text || "", {
    copyCodeLabel: copyLbl,
    resolveLocalImageUrl: (filePath) => buildMarkdownLocalImageUrl(filePath, effectiveBase),
  });
  markdownHtmlCache.set(key, html);
  while (markdownHtmlCache.size > MAX_MD_CACHE) {
    const oldestKey = markdownHtmlCache.keys().next().value;
    if (oldestKey) markdownHtmlCache.delete(oldestKey);
    else break;
  }
  return html;
}

function isAllEnginesSelected() {
  return !Array.isArray(state.engineFilters) || state.engineFilters.length === 0;
}

function isAllProjectsSelected() {
  return !Array.isArray(state.projectFilters) || state.projectFilters.length === 0;
}

function syncLegacyFilterMirrors() {
  state.engineFilter = state.engineFilters.length === 1 ? state.engineFilters[0] : "all";
  state.projectFilter = state.projectFilters.length === 1 ? state.projectFilters[0] : "all";
}

function getSavedModelPref(engine) {
  if (!engine) return "";
  return String(state.modelByEngine?.[engine] || "").trim();
}

function setSavedModelPref(engine, model) {
  if (!engine) return;
  const val = String(model || "").trim();
  const next = { ...(state.modelByEngine || {}) };
  if (val) next[engine] = val;
  else delete next[engine];
  state.modelByEngine = next;
  writeJsonStorage(MODEL_PREFS_KEY, next);
}

function getSavedEffortPref(engine) {
  if (!engine) return "";
  return String(state.effortByEngine?.[engine] || "").trim();
}

function setSavedEffortPref(engine, effort) {
  if (!engine) return;
  const val = String(effort || "").trim();
  const next = { ...(state.effortByEngine || {}) };
  if (val) next[engine] = val;
  else delete next[engine];
  state.effortByEngine = next;
  writeJsonStorage(EFFORT_PREFS_KEY, next);
}

function resolveEngineCatalog(engine) {
  return state.modelsByEngine?.[engine] || null;
}

function resolveModelOptionsForEngine(engine) {
  const cat = resolveEngineCatalog(engine);
  return Array.isArray(cat?.models) ? cat.models : [];
}

const ANTIGRAVITY_PLACEHOLDER_META = {
  MODEL_PLACEHOLDER_M532: { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M535: { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M533: { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M534: { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M427: { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M437: { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M438: { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M525: { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M528: { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M526: { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M527: { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M537: { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
  MODEL_PLACEHOLDER_M667: { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [] },
  MODEL_PLACEHOLDER_M681: { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)", efforts: [] },
  MODEL_PLACEHOLDER_M400: { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M401: { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M402: { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M403: { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M404: { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M405: { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)", efforts: ["low", "medium", "high"] },
};

function normalizeModelIdForCatalog(engine, modelId) {
  const clean = String(modelId || "").trim();
  if (!clean) return "";
  if (engine === "antigravity") {
    const ph = ANTIGRAVITY_PLACEHOLDER_META[clean.toUpperCase()];
    if (ph?.id) return ph.id;
    return clean.replace(/-tiered-/gi, "-");
  }
  return clean;
}

function splitModelFamilyForCatalog(modelId) {
  const clean = String(modelId || "").trim().toLowerCase().replace(/-tiered-/gi, "-");
  const m = clean.match(/^(.*?)-(max|xhigh|high|medium|low|none)$/);
  return m ? { family: m[1], tier: m[2] } : { family: clean, tier: "" };
}

function resolveEffortOptionsForEngine(engine, modelId) {
  const cat = resolveEngineCatalog(engine);
  if (!cat || !cat.supportsEffort) return [];
  const models = resolveModelOptionsForEngine(engine);
  const rawId = String(modelId || "").trim();
  const normId = normalizeModelIdForCatalog(engine, rawId);
  if (normId) {
    const normLow = normId.toLowerCase();
    const matched = models.find((m) => {
      const mNorm = normalizeModelIdForCatalog(engine, m?.id).toLowerCase();
      return m?.id === rawId || m?.id === normId || mNorm === normLow;
    });
    if (matched && Array.isArray(matched.efforts)) {
      return matched.efforts;
    }
    if (engine === "antigravity") {
      const { family } = splitModelFamilyForCatalog(normId);
      const famSibling = models.find(
        (m) => splitModelFamilyForCatalog(normalizeModelIdForCatalog(engine, m?.id)).family === family && Array.isArray(m?.efforts)
      );
      if (famSibling) return famSibling.efforts;
      for (const meta of Object.values(ANTIGRAVITY_PLACEHOLDER_META)) {
        if (splitModelFamilyForCatalog(meta.id).family === family) {
          return meta.efforts;
        }
      }
    }
  }
  return Array.isArray(cat.efforts) ? cat.efforts : [];
}

function effortDisplayLabel(eff, { short = false } = {}) {
  const clean = String(eff || "").trim().toLowerCase();
  if (!clean) return UI_COPY.session.effortDefault || "Default";
  if (short && UI_COPY.session.effortLabelsShort?.[clean]) {
    return UI_COPY.session.effortLabelsShort[clean];
  }
  return UI_COPY.session.effortLabels?.[clean] || clean;
}

function extractEffortFromModelId(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return "";
  const phLabel = ANTIGRAVITY_PLACEHOLDER_META[clean.toUpperCase()]?.label || "";
  if (phLabel) {
    const lm = phLabel.match(/\((max|xhigh|high|medium|low|none)\)$/i);
    return lm ? lm[1].toLowerCase() : "";
  }
  const m = clean.match(/-(max|xhigh|high|medium|low|none)$/i);
  return m ? m[1].toLowerCase() : "";
}

function prettifyModelId(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return "";
  const phMapped = ANTIGRAVITY_PLACEHOLDER_META[clean.toUpperCase()]?.label || "";
  if (phMapped) return phMapped;
  const placeholderMatch = clean.match(/^MODEL_PLACEHOLDER_([A-Z0-9_]+)$/i);
  if (placeholderMatch) {
    const presetLabel = UI_COPY.session.modelPresetLabel || "Preset";
    return `${presetLabel} · ${placeholderMatch[1].toUpperCase()}`;
  }
  if (/^MODEL_[A-Z0-9_]+$/i.test(clean)) {
    const stripped = clean
      .replace(/^MODEL_(?:GOOGLE|OPENAI|ANTHROPIC)_/i, "")
      .replace(/^MODEL_/i, "")
      .replace(/(\d+)_(\d+)/g, "$1.$2");
    const words = stripped.split("_").filter(Boolean);
    const upperTokens = new Set(["GPT", "OSS", "AI", "PRO", "MAX"]);
    return words
      .map((w) => {
        const up = w.toUpperCase();
        if (upperTokens.has(up)) return up === "PRO" ? "Pro" : up === "MAX" ? "Max" : up;
        if (/^\d/.test(w)) return w;
        return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
      })
      .join(" ");
  }
  if (/^[a-z0-9][a-z0-9._-]*$/i.test(clean) && clean.includes("-")) {
    const normalized = clean.replace(/-tiered-/gi, "-");
    const tokens = normalized.split("-").filter(Boolean);
    const levelTokens = new Set(["low", "medium", "high", "xhigh", "max", "minimal", "turbo", "thinking"]);
    const last = tokens[tokens.length - 1]?.toLowerCase() || "";
    const hasTailLevel = tokens.length > 2 && levelTokens.has(last);
    const mainTokens = hasTailLevel ? tokens.slice(0, -1) : tokens;
    const formatTok = (tok) => {
      const low = tok.toLowerCase();
      if (low === "gpt") return "GPT";
      if (low === "xhigh") return "XHigh";
      if (low === "cli") return "CLI";
      if (/^\d+(\.\d+)?$/.test(tok)) return tok;
      return tok.charAt(0).toUpperCase() + tok.slice(1);
    };
    let head = mainTokens.map(formatTok).join(" ");
    head = head.replace(/^GPT (\d+(?:\.\d+)?)/, "GPT-$1");
    return hasTailLevel ? `${head} (${formatTok(last)})` : head;
  }
  return clean;
}

function modelDisplayLabel(engine, modelId) {
  const clean = String(modelId || "").trim();
  if (!clean) return UI_COPY.session.modelDefault || "Default";
  const models = resolveModelOptionsForEngine(engine);
  const matched = models.find((m) => m.id === clean);
  if (matched) {
    return matched.label && matched.label !== matched.id ? matched.label : prettifyModelId(matched.id);
  }
  const deTiered = clean.replace(/-tiered-/gi, "-");
  if (deTiered !== clean) {
    const matchedNorm = models.find((m) => m.id === deTiered);
    if (matchedNorm) {
      return matchedNorm.label && matchedNorm.label !== matchedNorm.id
        ? matchedNorm.label
        : prettifyModelId(matchedNorm.id);
    }
  }
  return prettifyModelId(clean);
}

function isQuotaOrRateLimitError(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return /\b429\b|rate.?limit|quota\s*(?:exceeded|exhausted|limit|reached)|insufficient_quota|too many requests|overloaded_error|(?:额度|配额)(?:不足|用完|耗尽|已满|超限)|触发限流|已达上限/i.test(s);
}

function stripLeadingHandoffShortcutUi(text) {
  const raw = String(text || "");
  const m = raw.match(/^\s*(?:↪\s*)?@handoff\/([a-zA-Z0-9_-]{6,32})\s*(?:\r?\n|$)/i);
  if (!m) return { shortId: "", text: raw };
  return { shortId: m[1], text: raw.slice(m[0].length) };
}

function getCrossEngineHandoffCandidates(currentEngine) {
  const cur = String(currentEngine || "").trim().toLowerCase();
  const list = Array.isArray(state?.engines) ? state.engines : [];
  const seen = new Set();
  const out = [];
  for (const e of list) {
    const eng = String(e?.engine || "").trim().toLowerCase();
    if (!eng || eng === cur || seen.has(eng)) continue;
    if (!e.available) continue;
    seen.add(eng);
    const cat = typeof resolveEngineCatalog === "function" ? resolveEngineCatalog(eng) : null;
    const defaultModel = String(cat?.defaultModel || "").trim();
    const defaultModelLabel =
      defaultModel && typeof modelDisplayLabel === "function" ? modelDisplayLabel(eng, defaultModel) : defaultModel;
    let quotaPct = "";
    try {
      const q = typeof resolveEngineQuotaSummary === "function" ? resolveEngineQuotaSummary(eng, null) : null;
      if (q && q.primaryPct !== null && q.primaryPct !== undefined) {
        quotaPct = `${q.primaryPct}%`;
      }
    } catch {}
    out.push({
      engine: eng,
      label: typeof engineLabel === "function" ? engineLabel(eng) : eng,
      defaultModel,
      defaultModelLabel,
      quotaPct,
    });
  }
  return out;
}

function getPendingHandoffTarget(detail) {
  const sid = String(detail?.id || "");
  if (!sid) return null;
  const target = state?.pendingHandoffTargetBySession?.get?.(sid);
  if (!target || !target.engine) return null;
  if (String(target.engine).toLowerCase() === String(detail?.engine || "").toLowerCase()) return null;
  return target;
}

function resolveComposerModelState(detail) {
  const eng = detail?.engine || "";
  const cat = resolveEngineCatalog(eng);
  const models = resolveModelOptionsForEngine(eng);
  const savedModel = getSavedModelPref(eng);
  const observedModel = String(detail?.usage?.model || "").trim();
  const catalogDefault = String(cat?.defaultModel || "").trim();
  const activeModelId = savedModel || observedModel || catalogDefault;
  const activeModelLabel = activeModelId
    ? modelDisplayLabel(eng, activeModelId)
    : UI_COPY.session.modelDefault || "Default";
  const efforts = resolveEffortOptionsForEngine(eng, savedModel || activeModelId);
  const showEffort = Boolean(cat?.supportsEffort && efforts.length > 0);
  const rawSavedEff = getSavedEffortPref(eng);
  const curEffort = rawSavedEff && efforts.includes(rawSavedEff) ? rawSavedEff : "";
  const activeNorm = normalizeModelIdForCatalog(eng, activeModelId).toLowerCase();
  const matchedModel = activeNorm
    ? models.find((m) => normalizeModelIdForCatalog(eng, m?.id).toLowerCase() === activeNorm)
    : null;
  const impliedEff = extractEffortFromModelId(activeModelId);
  const validImpliedEff = impliedEff && efforts.includes(impliedEff) ? impliedEff : "";
  const modelDefaultEff =
    matchedModel?.defaultEffort && efforts.includes(matchedModel.defaultEffort) ? matchedModel.defaultEffort : "";
  const catDefaultEff = cat?.defaultEffort && efforts.includes(cat.defaultEffort) ? cat.defaultEffort : "";
  const catalogDefaultEff = validImpliedEff || modelDefaultEff || catDefaultEff;
  const effectiveEffort = showEffort
    ? curEffort || validImpliedEff || catalogDefaultEff
    : "";
  const effortShort = effectiveEffort ? effortDisplayLabel(effectiveEffort, { short: true }) : "";
  const labelAlreadyHasTier = Boolean(validImpliedEff && (!curEffort || curEffort === validImpliedEff) && /\((low|medium|high|xhigh|max|none)\)\s*$/i.test(activeModelLabel));
  const cleanBaseLabel =
    curEffort && validImpliedEff && curEffort !== validImpliedEff
      ? activeModelLabel.replace(/\s*\((low|medium|high|xhigh|max|none)\)\s*$/i, "").trim() || activeModelLabel
      : activeModelLabel;
  const triggerText = effortShort && !labelAlreadyHasTier ? `${cleanBaseLabel} · ${effortShort}` : activeModelLabel;
  const hasModels = models.length > 0 || Boolean(catalogDefault) || Boolean(observedModel);
  return {
    eng,
    cat,
    models,
    savedModel,
    observedModel,
    catalogDefault,
    activeModelId,
    activeModelLabel,
    efforts,
    showEffort,
    curEffort,
    catalogDefaultEff,
    effectiveEffort,
    effortShort,
    triggerText,
    hasModels,
  };
}

function resolveCreateModelState(engine) {
  const eng = String(engine || "").trim();
  const cat = resolveEngineCatalog(eng);
  const models = resolveModelOptionsForEngine(eng);
  const selectedModel = String(state.createModel || "").trim();
  const catalogDefault = String(cat?.defaultModel || "").trim();
  const normalizedCatalogDefault = catalogDefault ? normalizeModelIdForCatalog(eng, catalogDefault) : "";
  const activeModelId = selectedModel || catalogDefault;
  const efforts = resolveEffortOptionsForEngine(eng, activeModelId);
  const showEffort = Boolean(cat?.supportsEffort && efforts.length > 0);
  const curEffort = state.createEffort && efforts.includes(state.createEffort) ? state.createEffort : "";
  const activeNorm = normalizeModelIdForCatalog(eng, activeModelId).toLowerCase();
  const matchedModel = activeNorm
    ? models.find((m) => normalizeModelIdForCatalog(eng, m?.id).toLowerCase() === activeNorm)
    : null;
  const impliedEff = extractEffortFromModelId(activeModelId);
  const validImpliedEff = impliedEff && efforts.includes(impliedEff) ? impliedEff : "";
  const modelDefaultEff =
    matchedModel?.defaultEffort && efforts.includes(matchedModel.defaultEffort) ? matchedModel.defaultEffort : "";
  const catDefaultEff = cat?.defaultEffort && efforts.includes(cat.defaultEffort) ? cat.defaultEffort : "";
  const catalogDefaultEff = validImpliedEff || modelDefaultEff || catDefaultEff;
  const effectiveEffort = showEffort ? curEffort || catalogDefaultEff : "";
  return {
    eng,
    cat,
    models,
    selectedModel,
    catalogDefault,
    normalizedCatalogDefault,
    activeModelId,
    efforts,
    showEffort,
    curEffort,
    catalogDefaultEff,
    effectiveEffort,
  };
}

function getEngineQuickCapabilities(engine) {
  const w = wbCopy();
  const eng = String(engine || "").toLowerCase();
  const catalog = {
    web_search: { id: "web_search", label: w.capWebSearch || "Web Search", desc: w.capWebSearchDesc || "", icon: ICONS.globe },
    image_gen: { id: "image_gen", label: w.capImageGen || "Image Gen", desc: w.capImageGenDesc || "", icon: ICONS.image },
    code_review: { id: "code_review", label: w.capCodeReview || "Code Review", desc: w.capCodeReviewDesc || "", icon: ICONS.search },
    plan_mode: { id: "plan_mode", label: w.capPlanMode || "Deep Plan", desc: w.capPlanModeDesc || "", icon: ICONS.plan },
    browser_task: { id: "browser_task", label: w.capBrowserTask || "Browser", desc: w.capBrowserTaskDesc || "", icon: ICONS.layers },
  };
  const orderByEngine = {
    codex: ["web_search", "image_gen", "code_review", "plan_mode"],
    antigravity: ["image_gen", "web_search", "browser_task", "plan_mode"],
    claude: ["web_search", "code_review", "plan_mode"],
    dsh: ["web_search", "plan_mode", "code_review"],
    gemini: ["web_search", "code_review", "plan_mode"],
  };
  const keys = orderByEngine[eng] || ["web_search", "plan_mode", "code_review"];
  return keys.map((k) => catalog[k]).filter(Boolean);
}

function getWorkflowPresets() {
  const w = wbCopy();
  return [
    { id: "handoff", slash: "/handoff", label: w.presetHandoff || "Handoff /handoff", desc: w.presetHandoffDesc || "", icon: ICONS.arrowUp },
    { id: "advisor", slash: "/advisor", label: w.presetAdvisor || "Advisor /advisor", desc: w.presetAdvisorDesc || "", icon: ICONS.search },
    { id: "committee", slash: "/committee", label: w.presetCommittee || "Committee /committee", desc: w.presetCommitteeDesc || "", icon: ICONS.layers },
  ];
}

function resolveComposerPopoverLayout({
  vw,
  cardRect,
  paneRect = null,
  triggerRect = null,
  kind = "",
  alignRight = false,
  safe = 8,
}) {
  const safeVw = Math.max(200, Number(vw) || 390);
  const cardLeft = Number(cardRect?.left) || 0;
  const cardRight = Number.isFinite(Number(cardRect?.right))
    ? Number(cardRect.right)
    : cardLeft + (Number(cardRect?.width) || safeVw);
  const cardTop = Number(cardRect?.top) || 0;

  const hasPane = Boolean(paneRect && Number(paneRect.width) > 40);
  const paneTop = hasPane ? Number(paneRect.top) || 0 : 0;
  const minTop = Math.max(safe, Math.ceil(paneTop) + 6);
  const maxHeight = Math.max(88, Math.min(460, Math.floor(cardTop - 6 - minTop)));

  const vpLeft = safe;
  const vpRight = Math.max(safe, safeVw - safe);
  const rawLeft = hasPane ? Math.max(vpLeft, Math.ceil(paneRect.left) + safe) : vpLeft;
  const rawRight = hasPane ? Math.min(vpRight, Math.floor(paneRect.right) - safe) : vpRight;
  const boundLeft = Math.min(rawLeft, vpRight);
  const boundRight = Math.max(boundLeft, rawRight);
  const availW = Math.max(160, boundRight - boundLeft);

  if (safeVw <= 639) {
    const leftPad = Math.max(0, Math.ceil(boundLeft - cardLeft));
    const rightPad = Math.max(0, Math.ceil(cardRight - boundRight));
    return {
      mode: "mobile",
      maxWidth: availW,
      maxHeight,
      left: leftPad,
      right: rightPad,
      width: null,
      viewportLeft: Math.max(boundLeft, cardLeft + leftPad),
      viewportRight: Math.min(boundRight, cardRight - rightPad),
      boundLeft,
      boundRight,
    };
  }

  const idealW = kind === "plus" ? 248 : kind === "skills" || kind === "mention" ? 392 : 368;
  const targetW = Math.min(idealW, availW);
  const desiredViewportLeft = triggerRect
    ? alignRight
      ? Number(triggerRect.right) - targetW
      : Number(triggerRect.left)
    : alignRight
    ? cardRight - targetW
    : cardLeft;
  const maxViewportLeft = Math.max(boundLeft, boundRight - targetW);
  const clampedViewportLeft = Math.max(boundLeft, Math.min(desiredViewportLeft, maxViewportLeft));

  return {
    mode: "desktop",
    maxWidth: availW,
    maxHeight,
    left: Math.round(clampedViewportLeft - cardLeft),
    right: null,
    width: targetW,
    viewportLeft: clampedViewportLeft,
    viewportRight: clampedViewportLeft + targetW,
    boundLeft,
    boundRight,
  };
}

function positionComposerPopovers() {
  const card = document.getElementById("composer-form");
  const pop = card?.querySelector(
    '[data-combo-popover="composer-model"], [data-combo-popover="composer-ag-perm"], [data-combo-popover="skills"], [data-combo-popover="plus"], [data-combo-popover="mention"]'
  );
  if (card && pop) {
    const vw = document.documentElement.clientWidth || window.innerWidth || 390;
    const SAFE = 8;
    pop.style.left = "";
    pop.style.right = "";
    pop.style.width = "";
    const cardRect = card.getBoundingClientRect();
    const detailPane = card.closest(".detail-pane");
    const paneRect = detailPane ? detailPane.getBoundingClientRect() : null;
    const kind = pop.getAttribute("data-combo-popover") || "";
    const triggerSel =
      kind === "skills" || kind === "mention" || kind === "plus"
        ? '[data-action="toggle-combo"][data-combo="plus"]'
        : `[data-action="toggle-combo"][data-combo="${kind}"]`;
    const trigger = card.querySelector(triggerSel);
    const triggerRect = trigger ? trigger.getBoundingClientRect() : null;
    const alignRight = kind === "composer-model" || kind === "composer-ag-perm" || Boolean(trigger?.closest(".composer-bar-right"));
    const layout = resolveComposerPopoverLayout({
      vw,
      cardRect,
      paneRect,
      triggerRect,
      kind,
      alignRight,
      safe: SAFE,
    });
    pop.style.maxWidth = `${layout.maxWidth}px`;
    pop.style.maxHeight = `${layout.maxHeight}px`;
    if (layout.mode === "mobile") {
      pop.style.left = `${layout.left}px`;
      pop.style.right = `${layout.right}px`;
      pop.style.width = "auto";
    } else {
      pop.style.width = `${layout.width}px`;
      pop.style.right = "auto";
      pop.style.left = `${layout.left}px`;
    }
  }
  positionRingPopover();
  positionRttPopover();
}

function positionRingPopover() {
  const wrap = document.getElementById("composer-ring-wrap");
  const pop = wrap?.querySelector(".composer-ring-popover");
  if (!wrap || !pop) return;
  const vw = document.documentElement.clientWidth || window.innerWidth || 390;
  const SAFE = 8;
  const wrapRect = wrap.getBoundingClientRect();
  const detailPane = wrap.closest(".detail-pane");
  const paneRect = detailPane ? detailPane.getBoundingClientRect() : null;
  const hasPane = Boolean(paneRect && paneRect.width > 40);
  const paneTop = hasPane ? paneRect.top : 0;
  const minTop = Math.max(SAFE, Math.ceil(paneTop) + 6);
  const availTop = Math.max(96, Math.min(340, Math.floor(wrapRect.top - 8 - minTop)));
  pop.style.maxHeight = `${availTop}px`;
  const vpLeft = SAFE;
  const vpRight = Math.max(SAFE, vw - SAFE);
  const rawLeft = hasPane ? Math.max(vpLeft, Math.ceil(paneRect.left) + SAFE) : vpLeft;
  const rawRight = hasPane ? Math.min(vpRight, Math.floor(paneRect.right) - SAFE) : vpRight;
  const boundLeft = Math.min(rawLeft, vpRight);
  const boundRight = Math.max(boundLeft, rawRight);
  const availW = Math.max(160, boundRight - boundLeft);
  const targetW = Math.min(288, availW);
  pop.style.maxWidth = `${availW}px`;
  pop.style.width = `${targetW}px`;
  pop.style.right = "auto";
  const desiredLeft = wrapRect.right - targetW;
  const maxLeft = Math.max(boundLeft, boundRight - targetW);
  const clampedLeft = Math.max(boundLeft, Math.min(desiredLeft, maxLeft));
  pop.style.left = `${Math.round(clampedLeft - wrapRect.left)}px`;
}

function positionRttPopover() {
  const pop = document.getElementById("rtt-popover");
  const wrap = pop?.closest(".rtt-wrap");
  if (!wrap || !pop) return;
  const vw = document.documentElement.clientWidth || window.innerWidth || 1024;
  const vh = document.documentElement.clientHeight || window.innerHeight || 768;
  const SAFE = 8;
  const wrapRect = wrap.getBoundingClientRect();
  const detailPane = wrap.closest(".detail-pane");
  const paneRect = detailPane ? detailPane.getBoundingClientRect() : null;
  const hasPane = Boolean(paneRect && paneRect.width > 40);
  const vpLeft = SAFE;
  const vpRight = Math.max(SAFE, vw - SAFE);
  const rawLeft = hasPane ? Math.max(vpLeft, Math.ceil(paneRect.left) + SAFE) : vpLeft;
  const rawRight = hasPane ? Math.min(vpRight, Math.floor(paneRect.right) - SAFE) : vpRight;
  const boundLeft = Math.min(rawLeft, vpRight);
  const boundRight = Math.max(boundLeft, rawRight);
  const availW = Math.max(180, boundRight - boundLeft);
  const targetW = Math.min(256, availW);
  pop.style.right = "auto";
  pop.style.maxWidth = `${availW}px`;
  if (availW < 256) {
    pop.style.width = `${targetW}px`;
  } else {
    pop.style.width = "";
  }
  const desiredLeft = wrapRect.left;
  const maxLeft = Math.max(boundLeft, boundRight - targetW);
  const clampedLeft = Math.max(boundLeft, Math.min(desiredLeft, maxLeft));
  pop.style.left = `${Math.round(clampedLeft - wrapRect.left)}px`;
  const maxAvailH = Math.max(120, Math.floor(vh - wrapRect.bottom - 14));
  pop.style.maxHeight = `${maxAvailH}px`;
}

function resolveDarkFromMode(mode = state.theme) {
  const cur = normalizeThemeMode(mode);
  return cur === "dark" || (cur === "auto" && Boolean(mqDark?.matches));
}

function isDarkTheme() {
  return resolveDarkFromMode(state.theme);
}

function nextThemeMode(mode = state.theme) {
  const cur = normalizeThemeMode(mode);
  return THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
}

function applyTheme(theme, { persist = true } = {}) {
  const mode = normalizeThemeMode(theme);
  state.theme = mode;
  if (persist) {
    setLocalStorageIfChanged(THEME_STORAGE_KEY, mode);
  }
  const dark = resolveDarkFromMode(mode);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.dataset.themeMode = mode;
  root.style.colorScheme = dark ? "dark" : "light";
  root.style.backgroundColor = dark ? "#111110" : "#f5f4f1";
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", dark ? "#111110" : "#f5f4f1");
  }
  syncMobileTheme(mode, dark);
  return dark;
}

function getThemeMeta(mode = state.theme) {
  const cur = normalizeThemeMode(mode);
  const next = nextThemeMode(cur);
  const copy = UI_COPY.theme || {};
  const labelMap = {
    auto: copy.auto || "Auto",
    light: copy.light || UI_COPY.brand.themeLight || "Zenith",
    dark: copy.dark || UI_COPY.brand.themeDark || "Eclipse",
  };
  const hintMap = {
    auto: copy.autoHint || labelMap.auto,
    light: copy.lightHint || UI_COPY.brand.themeLight || labelMap.light,
    dark: copy.darkHint || UI_COPY.brand.themeDark || labelMap.dark,
  };
  const iconMap = {
    auto: ICONS.monitor,
    light: ICONS.sun,
    dark: ICONS.moon,
  };
  const curHint = hintMap[cur];
  const nextHint = hintMap[next];
  const tipTpl = copy.switchTip || "{current} -> {next}";
  const tooltip = tipTpl.replace("{current}", curHint).replace("{next}", nextHint);
  return {
    cur,
    next,
    icon: iconMap[cur],
    label: labelMap[cur],
    hint: curHint,
    nextHint,
    tooltip,
  };
}

function renderThemeDotsMarkup(curMode, extraClass = "") {
  const dots = THEME_ORDER.map(
    (mode) => `<span class="theme-dot${curMode === mode ? " is-active" : ""}"></span>`
  ).join("");
  return `<span class="theme-dots${extraClass ? ` ${extraClass}` : ""}" aria-hidden="true">${dots}</span>`;
}

function renderThemeToggleButton({ variant = "topbar" } = {}) {
  const meta = getThemeMeta(state.theme);
  const isAuth = variant === "auth";
  const isMenu = variant === "menu";
  if (isMenu) {
    return `<button type="button" class="topbar-more-item" data-action="toggle-theme" data-theme-mode="${esc(meta.cur)}" title="${esc(meta.tooltip)}" aria-label="${esc(meta.tooltip)}"><span class="topbar-more-item-main">${meta.icon}<span>${esc(meta.label)}</span></span>${renderThemeDotsMarkup(meta.cur)}</button>`;
  }
  if (isAuth) {
    return `<button type="button" class="btn btn-ghost theme-toggle-btn" data-action="toggle-theme" data-theme-mode="${esc(meta.cur)}" title="${esc(meta.tooltip)}" aria-label="${esc(meta.tooltip)}">${meta.icon}<span>${esc(meta.label)}</span>${renderThemeDotsMarkup(meta.cur)}</button>`;
  }
  return `<button type="button" class="btn btn-icon theme-toggle-btn desktop-topbar-action" data-action="toggle-theme" data-theme-mode="${esc(meta.cur)}" data-tip="${esc(meta.tooltip)}" aria-label="${esc(meta.tooltip)}">${meta.icon}</button>`;
}

function renderThemeSegmented() {
  const cur = normalizeThemeMode(state.theme);
  const copy = UI_COPY.theme || {};
  const items = [
    ["auto", copy.auto || "Auto"],
    ["light", copy.light || "Zenith"],
    ["dark", copy.dark || "Eclipse"],
  ];
  return `
    <div class="lang-seg" role="group" aria-label="${esc(copy.label || "Appearance")}">
      ${items
        .map(
          ([id, label]) =>
            `<button type="button" class="lang-seg-btn${cur === id ? " is-active" : ""}" data-action="set-theme" data-theme="${id}">${esc(label)}</button>`
        )
        .join("")}
    </div>
  `;
}

function bindThemeSyncEngine() {
  mqDark?.addEventListener("change", () => {
    if (normalizeThemeMode(state.theme) === "auto") {
      applyTheme("auto", { persist: false });
      render();
    }
  });
  window.addEventListener("storage", (ev) => {
    if (ev.key === THEME_STORAGE_KEY) {
      applyTheme(ev.newValue || "auto", { persist: false });
      render();
      return;
    }
    if (ev.key === "lmcp_ui_lang") {
      state.langPref = ev.newValue || "";
      syncLanguage();
      render();
    }
  });
}

function activeLangPref() {
  return state.langPref || state.serverLanguage || "auto";
}

function syncLanguage() {
  const pref = activeLangPref();
  const code = resolveUiLocale(pref);
  UI_COPY = getUiCopy(pref);
  document.documentElement.lang = code === "zh" ? "zh-CN" : code;
  document.title = `${UI_COPY.brand.name} · ${UI_COPY.brand.cockpitTitle}`;
  if (state.uiUpdatePending) renderToasts();
}

function renderLangSegmented() {
  const cur = activeLangPref();
  const items = [
    ["auto", UI_COPY.lang.auto],
    ["zh", UI_COPY.lang.zh],
    ["en", "EN"],
    ["ja", UI_COPY.lang.ja],
  ];
  return `
    <div class="lang-seg" role="group" aria-label="${esc(UI_COPY.lang.label)}">
      ${items
        .map(
          ([id, label]) =>
            `<button type="button" class="lang-seg-btn${cur === id ? " is-active" : ""}" data-action="set-lang" data-lang="${id}">${esc(label)}</button>`
        )
        .join("")}
    </div>
  `;
}

const toastTimers = new Map();

function clearToastTimers(id) {
  const entry = toastTimers.get(id);
  if (!entry) return;
  if (entry.hideTimer) clearTimeout(entry.hideTimer);
  if (entry.removeTimer) clearTimeout(entry.removeTimer);
  toastTimers.delete(id);
}

function dismissToast(id, { immediate = false } = {}) {
  if (!id) return;
  clearToastTimers(id);
  if (immediate) {
    state.toasts = removeToastItem(state.toasts, id);
    renderToasts();
    return;
  }
  const { queue, changed } = markToastLeaving(state.toasts, id);
  if (!changed) return;
  state.toasts = queue;
  renderToasts();
  const removeTimer = setTimeout(() => {
    toastTimers.delete(id);
    state.toasts = removeToastItem(state.toasts, id);
    renderToasts();
  }, TOAST_EXIT_ANIM_MS);
  toastTimers.set(id, { hideTimer: null, removeTimer });
}

function pushToast(message, isError = false, opts = {}) {
  const text = String(message || "").trim();
  if (!text) return "";
  const id = `toast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const maxVisible = Math.max(1, MAX_TOAST_COUNT - (state.uiUpdatePending ? 1 : 0));
  const durationMs =
    Number.isFinite(Number(opts?.durationMs)) && Number(opts.durationMs) > 0
      ? Number(opts.durationMs)
      : resolveToastDuration(Boolean(isError));
  const { queue, evictedIds } = enqueueToastItem(
    state.toasts,
    { id, message: text, isError: Boolean(isError), leaving: false },
    maxVisible
  );
  for (const oldId of evictedIds) {
    clearToastTimers(oldId);
  }
  state.toasts = queue;
  renderToasts();
  const hideTimer = setTimeout(() => {
    dismissToast(id);
  }, durationMs);
  toastTimers.set(id, { hideTimer, removeTimer: null });
  return id;
}

async function copyPlainText(text) {
  const str = String(text || "");
  if (!str) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    return true;
  } catch {
    return false;
  }
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 45) return UI_COPY.time.justNow;
  const min = Math.floor(sec / 60);
  if (min < 60) return UI_COPY.time.minutesAgo.replace("{n}", String(min));
  const hr = Math.floor(min / 60);
  if (hr < 24) return UI_COPY.time.hoursAgo.replace("{n}", String(hr));
  const d = new Date(iso);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 1000) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function shortPath(p) {
  const str = String(p || "").trim();
  if (!str) return "";
  const parts = str.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return str;
  return `.../${parts.slice(-2).join("/")}`;
}

function engineLabel(engine) {
  return UI_COPY.engines[engine] || engine;
}

function statusLabel(status) {
  return UI_COPY.status[status] || UI_COPY.status.ready;
}

function toolVariantIcon(variant) {
  switch (variant) {
    case "read":
      return ICONS.fileRead;
    case "image":
      return ICONS.image;
    case "edit":
    case "write":
      return ICONS.fileEdit;
    case "bash":
      return ICONS.terminal;
    case "search":
      return ICONS.search;
    case "web":
      return ICONS.globe;
    case "agent":
      return ICONS.agent;
    case "todo":
      return ICONS.plan;
    case "ask":
      return ICONS.question;
    case "thinking":
      return ICONS.think;
    default:
      return ICONS.tool;
  }
}

function toolVerbLabel(variant) {
  return UI_COPY.session.toolVerbs?.[variant] || UI_COPY.session.toolVerbs?.others || "调用";
}

function toolCategoryLabel(variant) {
  return UI_COPY.session.toolCategories?.[variant] || UI_COPY.session.toolCategories?.others || "工具";
}

function nowPerfMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

const NET_ALERT_GRACE_MS = 4500;
const WS_HEARTBEAT_VISIBLE_MS = 25_000;
const WS_HEARTBEAT_HIDDEN_MS = 60_000;
const P2P_HEARTBEAT_VISIBLE_MS = 10_000;
const P2P_HEARTBEAT_HIDDEN_MS = 30_000;
const WS_HANDSHAKE_TIMEOUT_MS = 5500;
const ACTIVE_STREAM_SILENCE_MS = 6000;
const ACTIVE_WATCHDOG_PING_MS = 2000;
const WATCHDOG_INTERVAL_MS = 2000;
const HTTP_PING_TIMEOUT_MS = 3500;
const HTTP_READ_TIMEOUT_MS = 8000;
const HTTP_WRITE_TIMEOUT_MS = 12_000;
const HTTP_MEDIA_TIMEOUT_MS = 35_000;
const RECONNECT_BACKOFF_STEPS_MS = [300, 900, 2000, 3500, 5000];

function normalizeP2pRouteType(rawKind) {
  if (rawKind === "local") return "local";
  if (rawKind === "lan") return "lan";
  return "p2p";
}

function resolveP2pLinkRouteOverride(p2pRouteKind) {
  const baseRoute = resolveNetworkLinkRoute({
    hostname: resolveApiHostname(),
    connectionMode: state.connectionMode,
    isLoopback: state.isLoopback,
    linkRouteOverride: "",
  });
  if (p2pRouteKind === "local") return "local";
  if (p2pRouteKind === "p2p") return "p2p";
  if (p2pRouteKind === "lan") {
    return baseRoute === "local" ? "local" : "lan";
  }
  return "";
}

const liveP2p = createBrowserWebRtcP2pClient({
  sendSignal(payload) {
    if (!liveWs || liveWs.readyState !== WebSocket.OPEN) return false;
    try {
      liveWs.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  },
  canUpgrade() {
    return Boolean(
      liveWebRtcEnabled &&
        !isRemoteDeviceSelected() &&
        state.routePref !== "relay_only" &&
        state.authenticated &&
        !document.hidden &&
        liveMode === "ws" &&
        liveWs &&
        liveWs.readyState === WebSocket.OPEN &&
        state.netStats.online !== false
    );
  },
  getRetryDelaysMs() {
    return state.routePref === "p2p_prefer" ? [1500, 4000, 10000, 20000] : [4500, 12000, 28000];
  },
  onStateChange(info) {
    const ns = state.netStats;
    ns.p2pState = info.state || "idle";
    ns.p2pActive = Boolean(info.active);
    ns.routeType = info.active ? normalizeP2pRouteType(info.routeKind) : "relay";
    ns.linkRoute = info.active ? resolveP2pLinkRouteOverride(ns.routeType) : "";
    ns.p2pPeerId = info.peerId || "";
    ns.p2pPair = info.pair || null;
    syncNetMetricsSnapshot();
  },
  onActivated({ routeKind, rttMs, pair, peerId }) {
    const ns = state.netStats;
    const wasActive = Boolean(ns.p2pActive);
    ns.p2pActive = true;
    ns.p2pState = "open";
    ns.routeType = normalizeP2pRouteType(routeKind);
    ns.linkRoute = resolveP2pLinkRouteOverride(ns.routeType);
    ns.p2pUpgradeCount += 1;
    ns.p2pPeerId = peerId || "";
    ns.p2pPair = pair || null;
    liveLastMessageAt = Date.now();
    if (!wasActive) {
      ns.avgRttMs = null;
    }
    if (Number.isFinite(Number(rttMs))) {
      recordNetworkRtt(rttMs);
    } else {
      patchNetworkStatusPill();
    }
    scheduleLiveHeartbeat();
  },
  onRouteChanged({ routeKind, pair }) {
    const ns = state.netStats;
    if (!ns.p2pActive) return;
    ns.routeType = normalizeP2pRouteType(routeKind);
    ns.linkRoute = resolveP2pLinkRouteOverride(ns.routeType);
    ns.p2pPair = pair || ns.p2pPair;
    patchNetworkStatusPill();
  },
  onDowngraded(info = {}) {
    const ns = state.netStats;
    const reason = typeof info === "string" ? info : String(info?.reason || "closed");
    ns.p2pActive = false;
    ns.routeType = "relay";
    ns.linkRoute = "";
    ns.avgRttMs = null;
    ns.p2pDowngradeCount += 1;
    ns.lastDowngradeReason = reason;
    ns.lastDowngradeAt = Date.now();
    ns.p2pPeerId = "";
    ns.p2pPair = null;
    patchNetworkStatusPill();
    scheduleLiveHeartbeat();
    if (
      state.routePref === "p2p_prefer" &&
      reason !== "route_pref_relay_only" &&
      reason !== "destroyed" &&
      reason !== "manual_reconnect"
    ) {
      const wb = wbCopy();
      const reasonText = formatDowngradeReason(reason);
      const tpl = wb.netDowngradeToast || "Switched to Cloud Relay · {reason}";
      pushToast(tpl.replace("{reason}", reasonText));
    }
  },
  onMessage(msg) {
    state.netStats.p2pEventCount += 1;
    void handleLiveServerMessage(msg);
  },
});

function normalizeRoutePref(raw) {
  const v = String(raw || "").trim();
  return v === "p2p_prefer" || v === "relay_only" ? v : "auto";
}

function formatDowngradeReason(reason) {
  const r = String(reason || "").trim();
  if (!r) return "";
  const wb = wbCopy();
  const map = {
    ping_timeout: wb.netReasonPingTimeout || "Ping timeout",
    ping_send_failed: wb.netReasonPingTimeout || "Ping timeout",
    ice_failed: wb.netReasonIceFailed || "ICE failed",
    ice_disconnected: wb.netReasonIceDisconnected || "ICE disconnected",
    ice_closed: wb.netReasonIceClosed || "ICE closed",
    dc_closed: wb.netReasonDcClosed || "Channel closed",
    dc_error: wb.netReasonDcError || "Channel error",
    conn_failed: wb.netReasonConnFailed || "Connection failed",
    conn_closed: wb.netReasonDcClosed || "Channel closed",
    handshake_timeout: wb.netReasonHandshakeTimeout || "Handshake timeout",
    verify_ping_timeout: wb.netReasonHandshakeTimeout || "Handshake timeout",
    p2p_timeout: wb.netReasonPingTimeout || "Ping timeout",
    p2p_loss_timeout: wb.netReasonPingTimeout || "Ping timeout",
    server_downgraded: wb.netReasonServerDowngraded || "Server fallback",
    route_pref_relay_only: wb.netReasonRelayOnly || "Relay-only mode",
    manual_reconnect: wb.netReasonManualReconnect || "Manual reconnect",
  };
  return map[r] || r;
}

function formatDowngradeSummary() {
  const ns = state.netStats;
  const wb = wbCopy();
  if (!ns.lastDowngradeReason) return wb.rttDowngradeNone || "None";
  const reasonText = formatDowngradeReason(ns.lastDowngradeReason);
  if (ns.lastDowngradeAt > 0) {
    const rel = formatRelativeTime(ns.lastDowngradeAt);
    return rel ? `${reasonText} · ${rel}` : reasonText;
  }
  return reasonText;
}

function scheduleWebRtcUpgrade(delayMs = 150) {
  clearTimeout(liveWebRtcUpgradeTimer);
  liveWebRtcUpgradeTimer = null;
  if (!liveWebRtcEnabled || isRemoteDeviceSelected() || state.routePref === "relay_only" || !state.authenticated || document.hidden) return;
  if (liveMode !== "ws" || !liveWs || liveWs.readyState !== WebSocket.OPEN) return;
  if (liveP2p.isActive()) return;
  liveWebRtcUpgradeTimer = setTimeout(() => {
    liveWebRtcUpgradeTimer = null;
    if (!liveWebRtcEnabled || isRemoteDeviceSelected() || state.routePref === "relay_only" || !state.authenticated || document.hidden) return;
    if (liveMode !== "ws" || !liveWs || liveWs.readyState !== WebSocket.OPEN) return;
    if (liveP2p.isActive()) return;
    void liveP2p.startUpgrade({ iceServers: liveWebRtcIceServers });
  }, delayMs);
}

function isLiveTransportOpen() {
  if (liveP2p.isActive()) return true;
  if (liveMode === "ws") {
    return Boolean(liveWs && liveWs.readyState === WebSocket.OPEN);
  }
  if (liveMode === "sse") {
    return Boolean(liveSse && liveSse.readyState === 1);
  }
  return false;
}

function shouldShowNetworkAlert() {
  const ns = state.netStats;
  if (ns.online === false) return true;
  return Boolean(ns.showOfflineAlert);
}

function syncNetMetricsSnapshot() {
  try {
    const ns = state.netStats;
    const linkRoute = resolveNetworkLinkRoute({
      hostname: resolveApiHostname(),
      connectionMode: state.connectionMode,
      isLoopback: state.isLoopback,
      linkRouteOverride: ns.linkRoute,
    });
    window.__lmcpNetMetrics = {
      mode: liveMode,
      routePref: state.routePref,
      linkRoute,
      routeType: ns.p2pActive ? normalizeP2pRouteType(ns.routeType) : "relay",
      p2pActive: Boolean(ns.p2pActive),
      p2pState: ns.p2pState || "idle",
      p2pUpgradeCount: Number(ns.p2pUpgradeCount || 0),
      p2pDowngradeCount: Number(ns.p2pDowngradeCount || 0),
      lastDowngradeReason: ns.lastDowngradeReason || "",
      lastDowngradeAt: Number(ns.lastDowngradeAt || 0),
      p2pRpcCount: Number(ns.p2pRpcCount || 0),
      p2pEventCount: Number(ns.p2pEventCount || 0),
      p2pPeerId: ns.p2pPeerId || "",
      p2pPair: ns.p2pPair || null,
      state: state.transportState,
      clientId: state.transportClientId,
      wsOpenCount: Number(ns.wsOpenCount || 0),
      sseOpenCount: Number(ns.sseOpenCount || 0),
      reconnectCount: Number(ns.reconnectCount || 0),
      subscribeCount: Number(ns.subscribeCount || 0),
      lastRttMs: ns.lastRttMs,
      avgRttMs: ns.avgRttMs,
      alertVisible: shouldShowNetworkAlert(),
      subscribed: { ...liveSubscribed },
    };
  } catch {}
}

function clearNetworkGraceAlert({ patch = false } = {}) {
  if (graceAlertTimer) {
    clearTimeout(graceAlertTimer);
    graceAlertTimer = null;
  }
  const ns = state.netStats;
  const changed = Boolean(ns.showOfflineAlert || ns.disconnectedSince || ns.consecutiveFailures);
  ns.disconnectedSince = 0;
  ns.showOfflineAlert = false;
  ns.consecutiveFailures = 0;
  if (patch && changed) {
    patchNetworkStatusPill();
  } else {
    syncNetMetricsSnapshot();
  }
}

function armNetworkGraceAlertTimer() {
  const ns = state.netStats;
  if (!ns.disconnectedSince) {
    ns.disconnectedSince = Date.now();
  }
  if (ns.online === false) {
    ns.showOfflineAlert = true;
    patchNetworkStatusPill();
    return;
  }
  if (ns.showOfflineAlert || graceAlertTimer) return;
  const elapsed = Date.now() - ns.disconnectedSince;
  const waitMs = Math.max(0, NET_ALERT_GRACE_MS - elapsed);
  graceAlertTimer = setTimeout(() => {
    graceAlertTimer = null;
    if (!state.authenticated || document.hidden) return;
    const stillDown =
      state.netStats.online === false ||
      !isLiveTransportOpen() ||
      state.netStats.consecutiveFailures > 0;
    if (stillDown && state.netStats.disconnectedSince > 0) {
      state.netStats.showOfflineAlert = true;
      patchNetworkStatusPill();
    }
  }, waitMs);
}

function recordNetworkRtt(rttMs) {
  const clean = Math.max(1, Math.round(Number(rttMs) || 0));
  const ns = state.netStats;
  ns.lastRttMs = clean;
  ns.avgRttMs = ns.avgRttMs === null ? clean : Math.round(ns.avgRttMs * 0.65 + clean * 0.35);
  ns.online = true;
  ns.lastMeasuredAt = Date.now();
  clearNetworkGraceAlert({ patch: false });
  patchNetworkStatusPill();
}

function recordNetworkFailure() {
  const ns = state.netStats;
  ns.consecutiveFailures = Number(ns.consecutiveFailures || 0) + 1;
  if (!isLiveTransportOpen()) {
    armNetworkGraceAlertTimer();
  }
  patchNetworkStatusPill();
}

function resolveNetworkTelemetryView() {
  const wb = wbCopy();
  const ns = state.netStats;
  const linkRoute = resolveNetworkLinkRoute({
    hostname: resolveApiHostname(),
    connectionMode: state.connectionMode,
    isLoopback: state.isLoopback,
    linkRouteOverride: ns.linkRoute,
  });
  const routeLabels = {
    relay: wb.netRouteRelay || "Cloud Relay",
    local: wb.netRouteLocal || "Local Direct",
    lan: wb.netRouteLan || "LAN Direct",
    p2p: wb.netRouteP2p || "P2P Direct",
  };
  const routeLabel = routeLabels[linkRoute] || routeLabels.relay;
  const healthyText = wb.netHealthy || "Connected";
  const alertActive = shouldShowNetworkAlert();

  let tone = "muted";
  let protoLabel = routeLabel;
  let badgeText = `[ ${routeLabel} ]`;
  let statusText = wb.rttPending || "--ms";

  if (ns.probing) {
    tone = "gold";
    statusText = wb.rttProbing || "Probing…";
    badgeText = `[ ${routeLabel} · ${statusText} ]`;
  } else if (ns.online === false) {
    tone = "err";
    statusText = wb.rttOffline || "Offline";
    protoLabel = statusText;
    badgeText = `[ ${statusText} ]`;
  } else if (alertActive) {
    tone = "err";
    statusText = wb.rttReconnecting || "Reconnecting";
    protoLabel = statusText;
    badgeText = `[ ${statusText} ]`;
  } else if (ns.lastRttMs !== null) {
    const ms = ns.lastRttMs;
    tone = ms >= 180 ? "gold" : "ok";
    statusText = (wb.rttGood || "{ms}ms").replace("{ms}", String(ms));
    badgeText = `[ ${routeLabel} · ${statusText} ]`;
  } else if (state.transportState === "open") {
    tone = "ok";
    statusText = healthyText;
    badgeText = `[ ${routeLabel} ]`;
  }

  const connectedCalm = state.transportState === "open" && ns.online !== false && !alertActive;
  return {
    tone,
    linkRoute,
    protoShort: routeLabel,
    protoLabel,
    badgeText,
    statusText,
    alertActive,
    alertLabel: ns.online === false ? wb.rttOffline || "Offline" : wb.rttReconnecting || "Reconnecting",
    title: wb.rttTitle || "Click to inspect link status & probe",
    lastText: ns.lastRttMs !== null ? `${ns.lastRttMs}ms` : connectedCalm ? healthyText : wb.rttPending || "--ms",
    avgText: ns.avgRttMs !== null ? `${ns.avgRttMs}ms` : wb.rttPending || "--ms",
  };
}

function renderLinkRttPopoverMarkup(originKey = "") {
  if (!state.rttPopoverOpen || (originKey && state.rttPopoverOrigin !== originKey)) return "";
  const wb = wbCopy();
  const ns = state.netStats;
  const view = resolveNetworkTelemetryView();
  return `
    <div class="combo-popover rtt-popover" id="rtt-popover" data-combo-popover="rtt" data-rtt-origin="${esc(originKey || state.rttPopoverOrigin || "desktop")}">
      <div class="rtt-popover-head">
        <span class="rtt-popover-title">${esc(wb.rttPopoverTitle || "Link Status")}</span>
        <span class="status-pill rtt-pill-badge tone-${esc(view.tone)}">
          <span class="status-dot"></span>
          <span>${esc(view.statusText)}</span>
        </span>
      </div>
      <div class="rtt-popover-rows">
        <div class="rtt-popover-row"><span>${esc(wb.rttModeLabel || "Link Path")}</span><strong data-rtt-field="mode">${esc(view.protoLabel)}</strong></div>
        <div class="rtt-popover-row"><span>${esc(wb.rttLastLabel || "Ping RTT")}</span><strong data-rtt-field="last">${esc(view.lastText)}</strong></div>
        <div class="rtt-popover-row"><span>${esc(wb.rttAvgLabel || "Avg RTT")}</span><strong data-rtt-field="avg">${esc(view.avgText)}</strong></div>
        ${
          ns.lastDowngradeReason
            ? `<div class="rtt-popover-row"><span>${esc(wb.rttLastDowngradeLabel || "Last Fallback")}</span><strong data-rtt-field="downgrade">${esc(formatDowngradeSummary())}</strong></div>`
            : ""
        }
      </div>
      <div class="rtt-popover-foot">
        <button type="button" class="btn btn-ghost btn-compact rtt-popover-probe-btn" data-action="probe-link-rtt" ${ns.probing ? "disabled" : ""}>
          ${ICONS.activity}
          <span>${esc(ns.probing ? wb.rttProbing || "Probing…" : wb.rttTestBtn || "Probe")}</span>
        </button>
      </div>
    </div>
  `;
}

function renderDesktopNetBadgeMarkup({ stableTelemetry = false } = {}) {
  if (stableTelemetry) {
    return `<!--net-badge:${state.rttPopoverOpen ? state.rttPopoverOrigin : ""}-->`;
  }
  const view = resolveNetworkTelemetryView();
  const isPopoverOpen = Boolean(state.rttPopoverOpen && (!state.rttPopoverOrigin || state.rttPopoverOrigin === "desktop"));
  return `
    <div class="rtt-wrap desktop-only-rtt" data-rtt-origin="desktop">
      <button
        type="button"
        class="link-rtt-pill is-desktop-bracket tone-${esc(view.tone)}${state.netStats.probing ? " is-probing" : ""}"
        data-action="toggle-rtt-popover"
        title="${esc(view.title)}"
        aria-label="${esc(view.title)}: ${esc(view.badgeText)}"
        aria-expanded="${isPopoverOpen ? "true" : "false"}"
      >
        <span class="status-dot"></span>
        <span class="link-rtt-text">${esc(view.badgeText)}</span>
      </button>
      ${renderLinkRttPopoverMarkup("desktop")}
    </div>
  `;
}

function syncDetailHeaderSignatureAttr() {
  const headerEl = document.getElementById("detail-header-region");
  if (headerEl && state.activeDetail) {
    headerEl.dataset.headerSig = computeDetailHeaderSignature(state.activeDetail);
  }
}

function patchRttPopoverOnly({ skipHistorySync = false } = {}) {
  const wraps = Array.from(document.querySelectorAll(".rtt-wrap[data-rtt-origin]"));
  if (wraps.length === 0) return false;
  for (const pop of document.querySelectorAll("#rtt-popover")) {
    pop.remove();
  }
  for (const wrap of wraps) {
    const originKey = wrap.dataset.rttOrigin || "desktop";
    const isOpenHere = Boolean(state.rttPopoverOpen && (!state.rttPopoverOrigin || state.rttPopoverOrigin === originKey));
    const triggerBtn = wrap.querySelector('[data-action="toggle-rtt-popover"]');
    if (triggerBtn) {
      triggerBtn.setAttribute("aria-expanded", isOpenHere ? "true" : "false");
    }
    if (isOpenHere) {
      const markup = renderLinkRttPopoverMarkup(originKey);
      if (markup) {
        wrap.insertAdjacentHTML("beforeend", markup);
      }
    }
  }
  if (state.rttPopoverOpen) {
    positionRttPopover();
  }
  syncDetailHeaderSignatureAttr();
  if (!skipHistorySync) mobileHistory.scheduleSync();
  return true;
}

function renderNetAlertPillMarkup(id, variantClass = "", { stableTelemetry = false } = {}) {
  if (stableTelemetry) {
    return `<!--net-alert:${esc(id)}-->`;
  }
  const view = resolveNetworkTelemetryView();
  const visible = view.alertActive;
  return `
    <span
      id="${esc(id)}"
      class="net-alert-pill ${esc(variantClass)} tone-err${visible ? " is-visible" : ""}"
      role="status"
      aria-live="polite"
      ${visible ? "" : "hidden"}
    ><span class="status-dot"></span><span class="net-alert-text">${visible ? esc(view.alertLabel) : ""}</span></span>
  `;
}

function renderMobileMoreNetCardMarkup() {
  const wb = wbCopy();
  const ns = state.netStats;
  const view = resolveNetworkTelemetryView();
  return `
    <div class="topbar-more-net-card" data-net-card="mobile-menu">
      <div class="topbar-more-net-head">
        <span class="topbar-more-net-proto">
          <span class="status-dot tone-${esc(view.tone)}"></span>
          <span data-net-field="proto">${esc(view.protoLabel)}</span>
        </span>
        <button type="button" class="btn btn-ghost btn-compact topbar-more-probe-btn" data-action="probe-link-rtt" ${ns.probing ? "disabled" : ""}>
          ${ICONS.activity}
          <span>${esc(ns.probing ? wb.rttProbing || "Probing…" : wb.rttTestBtn || "Probe")}</span>
        </button>
      </div>
      <div class="topbar-more-net-metrics">
        <span class="topbar-more-net-metric">${esc(wb.rttLastLabel || "Ping RTT")} <strong data-net-field="last">${esc(view.lastText)}</strong></span>
        <span class="topbar-more-net-metric">${esc(wb.rttAvgLabel || "Avg RTT")} <strong data-net-field="avg">${esc(view.avgText)}</strong></span>
      </div>
    </div>
  `;
}

function patchNetworkStatusPill() {
  syncNetMetricsSnapshot();
  const wb = wbCopy();
  const ns = state.netStats;
  const view = resolveNetworkTelemetryView();

  for (const btn of document.querySelectorAll(".desktop-only-rtt .link-rtt-pill")) {
    btn.className = `link-rtt-pill is-desktop-bracket tone-${view.tone}${ns.probing ? " is-probing" : ""}`;
    btn.title = view.title;
    btn.setAttribute("aria-label", `${view.title}: ${view.badgeText}`);
    const txt = btn.querySelector(".link-rtt-text");
    if (txt && txt.textContent !== view.badgeText) txt.textContent = view.badgeText;
  }

  for (const alertId of ["topbar-net-alert", "detail-net-alert"]) {
    const el = document.getElementById(alertId);
    if (!el) continue;
    el.classList.toggle("is-visible", view.alertActive);
    if (view.alertActive) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "");
    const txt = el.querySelector(".net-alert-text");
    const nextAlertText = view.alertActive ? view.alertLabel : "";
    if (txt && txt.textContent !== nextAlertText) txt.textContent = nextAlertText;
  }

  const pop = document.getElementById("rtt-popover");
  if (state.rttPopoverOpen && pop) {
    const badge = pop.querySelector(".rtt-pill-badge");
    if (badge) {
      badge.className = `status-pill rtt-pill-badge tone-${view.tone}`;
      const badgeText = badge.querySelector("span:last-child");
      if (badgeText && badgeText.textContent !== view.statusText) badgeText.textContent = view.statusText;
    }
    const modeEl = pop.querySelector('[data-rtt-field="mode"]');
    if (modeEl) modeEl.textContent = view.protoLabel;
    const lastEl = pop.querySelector('[data-rtt-field="last"]');
    if (lastEl) lastEl.textContent = view.lastText;
    const avgEl = pop.querySelector('[data-rtt-field="avg"]');
    if (avgEl) avgEl.textContent = view.avgText;
    const dgEl = pop.querySelector('[data-rtt-field="downgrade"]');
    if (dgEl) dgEl.textContent = formatDowngradeSummary();
    const probeBtn = pop.querySelector('[data-action="probe-link-rtt"]');
    if (probeBtn) {
      probeBtn.disabled = Boolean(ns.probing);
      const labelSpan = probeBtn.querySelector("span");
      const nextBtnText = ns.probing ? wb.rttProbing || "Probing…" : wb.rttTestBtn || "Probe";
      if (labelSpan && labelSpan.textContent !== nextBtnText) labelSpan.textContent = nextBtnText;
    }
  }

  const menuCard = document.querySelector(".topbar-more-net-card");
  if (menuCard) {
    const dot = menuCard.querySelector(".status-dot");
    if (dot) dot.className = `status-dot tone-${view.tone}`;
    const protoEl = menuCard.querySelector('[data-net-field="proto"]');
    if (protoEl) protoEl.textContent = view.protoLabel;
    const lastEl = menuCard.querySelector('[data-net-field="last"]');
    if (lastEl) lastEl.textContent = view.lastText;
    const avgEl = menuCard.querySelector('[data-net-field="avg"]');
    if (avgEl) avgEl.textContent = view.avgText;
    const probeBtn = menuCard.querySelector('[data-action="probe-link-rtt"]');
    if (probeBtn) {
      probeBtn.disabled = Boolean(ns.probing);
      const labelSpan = probeBtn.querySelector("span");
      const nextBtnText = ns.probing ? wb.rttProbing || "Probing…" : wb.rttTestBtn || "Probe";
      if (labelSpan && labelSpan.textContent !== nextBtnText) labelSpan.textContent = nextBtnText;
    }
  }

  const meNetSummary = `${view.protoLabel || ""} · ${view.lastText || ""}`.replace(/^\s*·\s*|\s*·\s*$/g, "");
  for (const el of document.querySelectorAll('[data-net-summary="me-row"]')) {
    if (el.textContent !== meNetSummary) el.textContent = meNetSummary;
  }

  const meNetCard = document.querySelector('[data-net-card="me-network"]');
  if (meNetCard) {
    const toneEl = meNetCard.querySelector('[data-net-diag="tone"]');
    if (toneEl) toneEl.className = `status-dot tone-${view.tone}`;
    const routeEl = meNetCard.querySelector('[data-net-diag="route"]');
    if (routeEl) routeEl.textContent = view.protoLabel;
    const lastEl = meNetCard.querySelector('[data-net-diag="last"]');
    if (lastEl) lastEl.textContent = view.lastText;
    const avgEl = meNetCard.querySelector('[data-net-diag="avg"]');
    if (avgEl) avgEl.textContent = view.avgText;
    const dgEl = meNetCard.querySelector('[data-net-diag="downgrade"]');
    if (dgEl) dgEl.textContent = formatDowngradeSummary();
    const probeBtn = meNetCard.querySelector('[data-action="probe-link-rtt"]');
    if (probeBtn) {
      probeBtn.disabled = Boolean(ns.probing);
      const labelSpan = probeBtn.querySelector("span");
      const nextBtnText = ns.probing ? wb.rttProbing || "Probing…" : wb.netProbeNowBtn || wb.rttTestBtn || "Probe Now";
      if (labelSpan && labelSpan.textContent !== nextBtnText) labelSpan.textContent = nextBtnText;
    }
  }
}

async function measureWsPing(timeoutMs = 3500, { record = true, severOnTimeout = false } = {}) {
  const ws = liveWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) return null;
  const pingId = ++wsPingSeq;
  const t0 = nowPerfMs();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingWsPings.delete(pingId);
      if (liveWs === ws && !document.hidden && ws.readyState === WebSocket.OPEN) {
        try {
          if (severOnTimeout) {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            liveWs = null;
          }
          ws.close(4000, "ping_timeout");
        } catch {}
      }
      resolve(null);
    }, timeoutMs);
    pendingWsPings.set(pingId, { t0, timer, resolve, record: record !== false });
    try {
      ws.send(JSON.stringify({ type: "ping", ts: pingId }));
    } catch {
      clearTimeout(timer);
      pendingWsPings.delete(pingId);
      resolve(null);
    }
  });
}

async function measureHttpPing({ timeoutMs = HTTP_PING_TIMEOUT_MS, record = true, bypassP2p = true } = {}) {
  const t0 = nowPerfMs();
  try {
    const res = await apiFetch(`/api/ui/ping?t=${Date.now()}`, {
      trackRtt: false,
      timeoutMs,
      retries: 0,
      bypassP2p,
    });
    if (res.ok) {
      const rtt = Math.max(1, Math.round(nowPerfMs() - t0));
      if (record) recordNetworkRtt(rtt);
      return rtt;
    }
  } catch {}
  return null;
}

async function measurePreferredLinkPing(timeoutMs = 3500, { record = true } = {}) {
  if (liveP2p.isActive()) {
    const p2pRes = await liveP2p.measurePing(timeoutMs);
    if (p2pRes && Number.isFinite(Number(p2pRes.rttMs))) {
      if (record) recordNetworkRtt(p2pRes.rttMs);
      return p2pRes.rttMs;
    }
  }
  if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
    return measureWsPing(timeoutMs, { record });
  }
  return measureHttpPing({ timeoutMs, record });
}

async function measureQuietBaselinePing() {
  if (!state.authenticated || !isLiveTransportOpen()) return null;
  const pingOnce = () => measurePreferredLinkPing(3500, { record: false });
  const first = await pingOnce();
  if (first === null) return null;
  if (first >= 350 && state.authenticated && isLiveTransportOpen()) {
    await new Promise((r) => setTimeout(r, 150));
    if (state.authenticated && isLiveTransportOpen()) {
      const second = await pingOnce();
      if (second !== null) {
        const clean = Math.min(first, second);
        recordNetworkRtt(clean);
        return clean;
      }
    }
  }
  recordNetworkRtt(first);
  return first;
}

function scheduleInitialBaselinePing(delayMs = 450) {
  clearTimeout(liveInitialPingTimer);
  liveInitialPingTimer = setTimeout(() => {
    liveInitialPingTimer = null;
    if (!state.authenticated || !isLiveTransportOpen() || state.netStats.probing) return;
    void measureQuietBaselinePing();
  }, delayMs);
}

async function runActiveLinkProbe() {
  if (state.netStats.probing) return;
  state.netStats.probing = true;
  patchNetworkStatusPill();
  try {
    if (!isLiveTransportOpen() && state.authenticated) {
      startLiveTransport();
    }
    if (
      state.routePref !== "relay_only" &&
      !liveP2p.isActive() &&
      liveMode === "ws" &&
      liveWs &&
      liveWs.readyState === WebSocket.OPEN
    ) {
      liveP2p.resetRetries();
      scheduleWebRtcUpgrade(50);
    }
    const samples = [];
    for (let i = 0; i < 3; i += 1) {
      const rtt = await measurePreferredLinkPing(3500, { record: false });
      if (rtt !== null) samples.push(rtt);
    }
    if (samples.length > 0) {
      samples.sort((a, b) => a - b);
      const medianMs = samples[Math.floor(samples.length / 2)];
      state.netStats.probeMedianMs = medianMs;
      recordNetworkRtt(medianMs);
    }
  } catch {} finally {
    state.netStats.probing = false;
    patchNetworkStatusPill();
  }
}

const PEER_UI_BYPASS_PREFIXES = [
  "/api/ui/login",
  "/api/ui/logout",
  "/api/ui/session",
  "/api/ui/session-check",
  "/api/ui/ws-ticket",
  "/api/ui/peers",
  "/api/ui/ping",
];

function isRemoteDeviceSelected() {
  const active = String(state.activeDeviceId || "").trim();
  const host = String(state.hostDeviceId || "").trim();
  return Boolean(active && host && active !== host);
}

function getActiveDeviceRecord() {
  const list = Array.isArray(state.peersDevices) ? state.peersDevices : [];
  if (list.length === 0) return null;
  const activeId = String(state.activeDeviceId || state.hostDeviceId || "").trim();
  return list.find((d) => d.deviceId === activeId) || list.find((d) => d.isSelf) || list[0] || null;
}

function hasMultiDeviceSwitcher() {
  return Array.isArray(state.peersDevices) && state.peersDevices.length >= 2;
}

function toActiveDeviceUiUrl(rawUrl) {
  const input = String(rawUrl || "");
  if (!input || !isRemoteDeviceSelected()) return input;
  const peerId = encodeURIComponent(String(state.activeDeviceId).trim());
  if (/^wss?:\/\//i.test(input)) {
    try {
      const u = new URL(input);
      if (u.pathname === "/api/ui/ws") {
        u.pathname = `/api/peers/${peerId}/ui/ws`;
        return u.toString();
      }
    } catch {}
    return input;
  }
  if (!input.startsWith("/api/ui/")) return input;
  const pathOnly = input.split("?")[0];
  if (PEER_UI_BYPASS_PREFIXES.includes(pathOnly)) return input;
  return `/api/peers/${peerId}/ui${input.slice("/api/ui".length)}`;
}

function renderPlatformSvgIcon(platform) {
  const clean = String(platform || "").trim().toLowerCase();
  if (clean === "darwin" || clean === "mac" || clean === "macos") return ICONS.laptop;
  if (clean === "android" || clean === "ios" || clean === "mobile") return ICONS.smartphone;
  return ICONS.monitor;
}

let mobileRenewedTokenState = { baseUrl: "", bridgeRawToken: "", token: "", expiresAt: 0 };
let mobileActiveOriginOverride = { deviceId: "", origin: "" };
let mobileEndpointRacePromise = null;
let lastMobileEndpointRaceAt = 0;

function getMobileBridge() {
  if (typeof window === "undefined") return null;
  const bridge = window.mcpMobile;
  return bridge && typeof bridge === "object" ? bridge : null;
}

function getMobileApiBaseUrl() {
  const bridge = getMobileBridge();
  if (!bridge) return "";
  if (mobileActiveOriginOverride.origin) {
    const dev = readActiveMobileDevice();
    if (!dev || !dev.deviceId || !mobileActiveOriginOverride.deviceId || dev.deviceId === mobileActiveOriginOverride.deviceId) {
      return mobileActiveOriginOverride.origin;
    }
    mobileActiveOriginOverride = { deviceId: "", origin: "" };
  }
  let raw = "";
  try {
    raw = typeof bridge.getApiBaseUrl === "function" ? bridge.getApiBaseUrl() : bridge.apiBaseUrl;
  } catch {
    raw = "";
  }
  const clean = String(raw || "").trim().replace(/\/+$/, "");
  if (!clean || !/^https?:\/\/[^/\s]+/i.test(clean)) return "";
  try {
    return new URL(clean).origin;
  } catch {
    return "";
  }
}

function isMobileContainerEnv() {
  return Boolean(getMobileBridge() && getMobileApiBaseUrl());
}

function parseUiTokenExpiresAt(rawToken) {
  const str = String(rawToken || "").trim();
  if (!str) return 0;
  if (str.startsWith("lmcp_ui_v3.")) {
    const rest = str.slice("lmcp_ui_v3.".length);
    const dot = rest.indexOf(".");
    if (dot > 0) {
      try {
        const b64 = rest.slice(0, dot).replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const parsed = JSON.parse(atob(padded));
        const exp = Number(parsed?.exp);
        if (Number.isFinite(exp) && exp > 0) return exp;
      } catch {}
    }
    return 0;
  }
  const dot = str.indexOf(".");
  if (dot > 0) {
    const exp = Number(str.slice(0, dot));
    if (Number.isFinite(exp) && exp > 0) return exp;
  }
  return 0;
}

function getMobileAuthToken() {
  const bridge = getMobileBridge();
  if (!bridge) return "";
  const baseUrl = getMobileApiBaseUrl();
  let bridgeRaw = "";
  try {
    bridgeRaw = String(
      typeof bridge.getAuthToken === "function" ? bridge.getAuthToken() : bridge.authToken || ""
    ).trim();
  } catch {
    bridgeRaw = "";
  }
  if (
    mobileRenewedTokenState.token &&
    mobileRenewedTokenState.baseUrl === baseUrl &&
    mobileRenewedTokenState.bridgeRawToken === bridgeRaw
  ) {
    return mobileRenewedTokenState.token;
  }
  return bridgeRaw;
}

function notifyMobileTokenRenewed(newToken, rawExpiresAt = 0) {
  const cleanToken = String(newToken || "").trim();
  if (!cleanToken) return;
  const bridge = getMobileBridge();
  const baseUrl = getMobileApiBaseUrl();
  let prevBridgeRaw = "";
  try {
    prevBridgeRaw = String(
      bridge
        ? typeof bridge.getAuthToken === "function"
          ? bridge.getAuthToken()
          : bridge.authToken || ""
        : ""
    ).trim();
  } catch {}
  const parsedExp = Number(rawExpiresAt);
  const expiresAt =
    Number.isFinite(parsedExp) && parsedExp > 0 ? parsedExp : parseUiTokenExpiresAt(cleanToken);
  if (mobileRenewedTokenState.token === cleanToken && mobileRenewedTokenState.baseUrl === baseUrl) {
    return;
  }
  let nextBridgeRaw = prevBridgeRaw;
  if (bridge) {
    try {
      bridge.authToken = cleanToken;
      nextBridgeRaw = String(
        typeof bridge.getAuthToken === "function" ? bridge.getAuthToken() : bridge.authToken || ""
      ).trim();
    } catch {}
  }
  mobileRenewedTokenState = {
    baseUrl,
    bridgeRawToken: nextBridgeRaw || prevBridgeRaw,
    token: cleanToken,
    expiresAt,
  };
  try {
    bridge?.onTokenRenewed?.(cleanToken, expiresAt);
  } catch {}
}

function resolveApiUrl(pathOrUrl) {
  const raw = String(pathOrUrl || "").trim();
  if (!raw) return raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  const baseUrl = getMobileApiBaseUrl();
  if (!baseUrl) return raw;
  if (raw.startsWith("/api/") || raw === "/api") {
    return `${baseUrl}${raw}`;
  }
  return raw;
}

function resolveApiOrigin() {
  const baseUrl = getMobileApiBaseUrl();
  if (baseUrl) return baseUrl;
  return typeof window !== "undefined" ? window.location?.origin || "" : "";
}

function resolveApiHostname() {
  const baseUrl = getMobileApiBaseUrl();
  if (baseUrl) {
    try {
      return new URL(baseUrl).hostname || "";
    } catch {}
  }
  return typeof window !== "undefined" ? window.location?.hostname || "" : "";
}

function buildUnifiedRequestHeaders(extraHeaders = {}, { includeJsonContentType = false } = {}) {
  const out = {};
  const seen = new Set();
  if (extraHeaders && typeof extraHeaders === "object") {
    const entries =
      typeof Headers !== "undefined" && extraHeaders instanceof Headers
        ? Array.from(extraHeaders.entries())
        : Object.entries(extraHeaders);
    for (const [k, v] of entries) {
      if (v === undefined || v === null) continue;
      out[k] = v;
      seen.add(String(k).toLowerCase());
    }
  }
  if (includeJsonContentType && !seen.has("content-type")) {
    out["Content-Type"] = "application/json";
    seen.add("content-type");
  }
  if (getMobileBridge()) {
    if (!seen.has("x-localmcp-client")) {
      out["X-LocalMCP-Client"] = "mobile-app";
      seen.add("x-localmcp-client");
    }
    const token = getMobileAuthToken();
    if (token && !seen.has("authorization")) {
      out.Authorization = `Bearer ${token}`;
      seen.add("authorization");
    }
  }
  return out;
}

function handleMobileTokenHeadersFromResponse(res, parsedJson = null) {
  if (!res?.headers?.get) return;
  const renewedToken = String(res.headers.get("x-localmcp-renewed-token") || "").trim();
  if (!renewedToken) return;
  const headerExp = Number(res.headers.get("x-localmcp-token-expires-at") || 0);
  const expiresAt =
    Number.isFinite(headerExp) && headerExp > 0
      ? headerExp
      : Number(parsedJson?.expiresAt || 0) || parseUiTokenExpiresAt(renewedToken);
  notifyMobileTokenRenewed(renewedToken, expiresAt);
}

function isLanOrLocalOrigin(originUrl) {
  try {
    const host = new URL(originUrl).hostname;
    return resolveNetworkLinkRoute({ hostname: host }) !== "relay";
  } catch {
    return false;
  }
}

async function probeSingleMobileEndpoint(originUrl, headers, timeoutMs = 2200) {
  const cleanOrigin = normalizeMobileEndpointOrigin(originUrl);
  if (!cleanOrigin) return { origin: "", ok: false, rttMs: Infinity };
  const ctl = new AbortController();
  const timer = setTimeout(() => {
    try { ctl.abort(new Error("endpoint_probe_timeout")); } catch {}
  }, timeoutMs);
  const t0 = nowPerfMs();
  try {
    const res = await fetch(`${cleanOrigin}/api/ui/ping?t=${Date.now()}`, {
      method: "GET",
      credentials: "omit",
      headers,
      signal: ctl.signal,
    });
    if (res.ok) {
      return {
        origin: cleanOrigin,
        ok: true,
        rttMs: Math.max(1, Math.round(nowPerfMs() - t0)),
        isLocalOrLan: isLanOrLocalOrigin(cleanOrigin),
      };
    }
    return { origin: cleanOrigin, ok: false, status: res.status, rttMs: Infinity };
  } catch {
    return { origin: cleanOrigin, ok: false, rttMs: Infinity };
  } finally {
    clearTimeout(timer);
  }
}

async function probeAndSwitchMobileEndpoint({ reason = "auto", force = false } = {}) {
  if (!isAndroidMobileShell()) return { switched: false, origin: getMobileApiBaseUrl() };
  const dev = readActiveMobileDevice();
  if (!dev || !dev.origin) return { switched: false, origin: getMobileApiBaseUrl() };
  const candidates = collectMobileEndpointCandidates(dev);
  const currentOrigin = getMobileApiBaseUrl() || normalizeMobileEndpointOrigin(dev.origin);
  if (candidates.length < 2) return { switched: false, origin: currentOrigin };

  const nowTs = Date.now();
  if (!force && nowTs - lastMobileEndpointRaceAt < 1500) {
    return { switched: false, origin: currentOrigin, throttled: true };
  }
  if (mobileEndpointRacePromise) return mobileEndpointRacePromise;

  lastMobileEndpointRaceAt = nowTs;
  mobileEndpointRacePromise = (async () => {
    try {
      const headers = buildUnifiedRequestHeaders({}, { includeJsonContentType: false });
      const results = await new Promise((resolve) => {
        const collected = [];
        let settledCount = 0;
        let finished = false;
        let graceTimer = null;
        const finishNow = () => {
          if (finished) return;
          finished = true;
          clearTimeout(graceTimer);
          resolve(collected);
        };
        for (const cand of candidates) {
          void probeSingleMobileEndpoint(cand, headers, 2200).then((res) => {
            collected.push(res);
            settledCount += 1;
            if (settledCount >= candidates.length) {
              finishNow();
              return;
            }
            // Once at least one endpoint responds OK, allow a short 350ms window for faster LAN candidates.
            if (res.ok && !graceTimer) {
              graceTimer = setTimeout(finishNow, 350);
            }
          });
        }
      });

      const okList = results.filter((r) => r.ok);
      if (okList.length === 0) {
        return { switched: false, origin: currentOrigin, reason, unreachable: true };
      }
      okList.sort((a, b) => {
        const diff = a.rttMs - b.rttMs;
        if (Math.abs(diff) <= 15 && a.isLocalOrLan !== b.isLocalOrLan) {
          return a.isLocalOrLan ? -1 : 1;
        }
        return diff;
      });
      const best = okList[0];
      const currentRes = okList.find((r) => r.origin === currentOrigin) || null;
      const shouldSwitch = Boolean(
        best.origin &&
          best.origin !== currentOrigin &&
          (!currentRes ||
            best.rttMs + 25 < currentRes.rttMs ||
            (best.isLocalOrLan && !currentRes.isLocalOrLan && best.rttMs <= currentRes.rttMs + 15))
      );

      if (!shouldSwitch) {
        return { switched: false, origin: currentOrigin, bestRttMs: best.rttMs };
      }

      mobileActiveOriginOverride = { deviceId: dev.deviceId || "", origin: best.origin };
      bootedMobileOrigin = best.origin;
      selectMobileDeviceEndpoint(dev.deviceId, best.origin);
      if (mobileRenewedTokenState.token) {
        mobileRenewedTokenState.baseUrl = best.origin;
      }
      recordNetworkRtt(best.rttMs);
      if (state.authenticated && !state.booting) {
        liveReconnectAttempts = 0;
        wsConsecutiveOpenFailures = 0;
        wsSupported = true;
        clearTimeout(liveReconnectTimer);
        liveReconnectTimer = null;
        liveP2p.resetRetries();
        closeActiveSocketsOnly();
        startLiveTransport();
        void syncVisibleCockpitState({ reason: "endpoint_switch" });
      }
      return { switched: true, origin: best.origin, prevOrigin: currentOrigin, rttMs: best.rttMs };
    } finally {
      mobileEndpointRacePromise = null;
    }
  })();
  return mobileEndpointRacePromise;
}

function resolveRequestTimeoutMs(pathOrUrl, options = {}) {
  const explicit = options.timeoutMs;
  if (explicit === 0 || explicit === false) return 0;
  if (explicit !== undefined && explicit !== null && Number.isFinite(Number(explicit)) && Number(explicit) > 0) {
    return Number(explicit);
  }
  const method = String(options.method || "GET").toUpperCase();
  let pathname = String(pathOrUrl || "");
  try {
    pathname = new URL(resolveApiUrl(pathOrUrl), "http://127.0.0.1").pathname;
  } catch {}
  if (/^\/api\/(?:peers\/[^/]+\/)?ui\/ping$/i.test(pathname)) {
    return HTTP_PING_TIMEOUT_MS;
  }
  if (
    /^\/api\/(?:peers\/[^/]+\/)?ui\/attachments\/upload$/i.test(pathname) ||
    /^\/api\/(?:peers\/[^/]+\/)?ui\/workspace\/file-raw$/i.test(pathname) ||
    /^\/api\/(?:peers\/[^/]+\/)?ui\/media\//i.test(pathname) ||
    pathname === "/api/mobile/update-apk"
  ) {
    return HTTP_MEDIA_TIMEOUT_MS;
  }
  return method === "GET" || method === "HEAD" ? HTTP_READ_TIMEOUT_MS : HTTP_WRITE_TIMEOUT_MS;
}

function isTransientNetworkError(err) {
  if (!err) return false;
  if (err.name === "TimeoutError" || err.code === "HTTP_TIMEOUT") return true;
  if (err.name === "TypeError") return true;
  const msg = String(err.message || "").toLowerCase();
  return msg.includes("network") || msg.includes("failed to fetch") || msg.includes("timeout");
}

async function unifiedFetch(pathOrUrl, options = {}) {
  const { skipDefaultJsonContentType = false, timeoutMs: _rawTimeoutMs, retries: _rawRetries, bypassP2p: _bp, trackRtt: _tr, ...restOptions } =
    options || {};
  const callerSignal = restOptions.signal || null;
  if (callerSignal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  const method = String(restOptions.method || "GET").toUpperCase();
  const isIdempotentRead = method === "GET" || method === "HEAD";
  const maxRetries =
    _rawRetries !== undefined && _rawRetries !== null
      ? Math.max(0, Number(_rawRetries) || 0)
      : isIdempotentRead
      ? 1
      : 0;
  const effTimeoutMs = resolveRequestTimeoutMs(pathOrUrl, { ...restOptions, timeoutMs: _rawTimeoutMs });
  const includeJsonContentType = Boolean(
    restOptions.body && typeof restOptions.body === "string" && !skipDefaultJsonContentType
  );
  const pageOrigin = typeof window !== "undefined" ? window.location?.origin || "" : "";

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (callerSignal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    const targetUrl = resolveApiUrl(pathOrUrl);
    const apiOrigin = resolveApiOrigin();
    const isCrossOriginMobile = Boolean(getMobileApiBaseUrl() && apiOrigin && pageOrigin && apiOrigin !== pageOrigin);
    const credentials = restOptions.credentials ?? (isCrossOriginMobile ? "omit" : "same-origin");
    const headers = buildUnifiedRequestHeaders(restOptions.headers, { includeJsonContentType });

    const attemptCtl = new AbortController();
    let timedOut = false;
    let onCallerAbort = null;
    if (callerSignal && typeof callerSignal.addEventListener === "function") {
      onCallerAbort = () => {
        try { attemptCtl.abort(callerSignal.reason); } catch {}
      };
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timer =
      effTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try { attemptCtl.abort(new Error(`Request timeout after ${effTimeoutMs}ms`)); } catch {}
          }, effTimeoutMs)
        : null;

    try {
      const res = await fetch(targetUrl, {
        ...restOptions,
        signal: attemptCtl.signal,
        credentials,
        headers,
      });
      handleMobileTokenHeadersFromResponse(res);
      return res;
    } catch (err) {
      if (callerSignal?.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const thrown = timedOut
        ? Object.assign(new Error(`Request timeout after ${effTimeoutMs}ms`), {
            name: "TimeoutError",
            code: "HTTP_TIMEOUT",
          })
        : err;
      if (attempt < maxRetries && isIdempotentRead && isTransientNetworkError(thrown)) {
        const backoffMs = 160 + Math.floor(Math.random() * 140);
        await new Promise((r) => setTimeout(r, backoffMs));
        if (callerSignal?.aborted) {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        continue;
      }
      throw thrown;
    } finally {
      clearTimeout(timer);
      if (callerSignal && onCallerAbort && typeof callerSignal.removeEventListener === "function") {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    }
  }
}

async function verifyAndHandleHub401(res, data, targetUrl, reason = "http_401") {
  if (!state.authenticated && reason !== "bootstrap_401") return false;
  const peerHeader = String(res?.headers?.get?.("x-localmcp-peer-device") || "").trim();
  const errCode = String(data?.code || "").trim().toUpperCase();
  if (peerHeader || errCode.startsWith("PEER_")) {
    return false;
  }
  const isPeerTargeted = String(targetUrl || "").startsWith("/api/peers/") || isRemoteDeviceSelected();
  if (isPeerTargeted) {
    try {
      const checkRes = await unifiedFetch("/api/ui/session-check", { method: "GET" });
      if (checkRes.ok) {
        const checkData = await checkRes.json().catch(() => null);
        if (checkData?.authenticated) {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  handleAuthExpired(reason);
  return true;
}

function handleAuthExpired(reason = "unauthorized") {
  clearBootSnapshot(getSafeLocalStorage(), collectBootSnapshotHints());
  state.authenticated = false;
  stopLiveTransport();
  const bridge = getMobileBridge();
  if (bridge && typeof bridge.onAuthExpired === "function") {
    try {
      bridge.onAuthExpired(reason);
      return;
    } catch {}
  }
  window.location.reload();
}

async function sendWebRtcSignalHttp(payload) {
  return apiFetch("/api/ui/webrtc/signal", {
    method: "POST",
    body: JSON.stringify(payload || {}),
    bypassP2p: true,
  });
}

function resolveP2pHttpPath(url, { allowWorkspaceFile = false, allowMedia = false, options = {} } = {}) {
  if (!liveP2p.isActive() || options.bypassP2p === true || options.signal?.aborted) return "";
  const method = String(options.method || "GET").toUpperCase();
  if (method !== "GET") return "";
  const apiOrigin = resolveApiOrigin();
  let parsed;
  try {
    parsed = new URL(resolveApiUrl(url), apiOrigin || window.location.origin);
  } catch {
    return "";
  }
  if (apiOrigin && parsed.origin !== apiOrigin) return "";
  const p = parsed.pathname;
  if (allowWorkspaceFile && p === "/api/ui/workspace/file") {
    return `${p}${parsed.search}`;
  }
  if (allowMedia && (p === "/api/ui/workspace/file-raw" || p.startsWith("/api/ui/media/"))) {
    return `${p}${parsed.search}`;
  }
  return "";
}

async function p2pMediaFetch(pathOrUrl, options = {}) {
  const p2pPath = resolveP2pHttpPath(pathOrUrl, { allowMedia: true, options });
  if (p2pPath) {
    try {
      const p2pRes = await liveP2p.fetchViaP2p(p2pPath, {
        timeoutMs: 8000,
        responseType: "blob",
        signal: options.signal || null,
      });
      state.netStats.p2pRpcCount += 1;
      syncNetMetricsSnapshot();
      const hdrs = new Headers(p2pRes.headers || {});
      return {
        ok: Boolean(p2pRes.ok),
        status: Number(p2pRes.status || 200),
        headers: hdrs,
        blob: async () => p2pRes.blob,
        p2p: true,
      };
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      // Transparent fallback to HTTP fetch if P2P fails, times out, or exceeds inline cap.
    }
  }
  return unifiedFetch(pathOrUrl, options);
}

globalThis.__lmcpMobileFetch = unifiedFetch;
globalThis.__lmcpP2pFetch = p2pMediaFetch;
globalThis.__lmcpResolveApiUrl = resolveApiUrl;

function resolveP2pRpcRequest(url, options = {}) {
  if (!liveP2p.isActive() || options.bypassP2p === true || options.signal?.aborted) return null;
  const method = String(options.method || "GET").toUpperCase();
  const apiOrigin = resolveApiOrigin();
  let parsed;
  try {
    parsed = new URL(resolveApiUrl(url), apiOrigin || window.location.origin);
  } catch {
    return null;
  }
  if (apiOrigin && parsed.origin !== apiOrigin) return null;
  const p = parsed.pathname;

  if (method === "GET" && p === "/api/ui/ping") {
    return { rpcMethod: "ping", params: {} };
  }
  if (method === "GET" && p === "/api/ui/shell/list") {
    return { rpcMethod: "shell_list", params: {} };
  }
  if (method === "GET" && p === "/api/ui/shell/output") {
    return {
      rpcMethod: "shell_output",
      params: {
        id: parsed.searchParams.get("id") || "",
        since: Number(parsed.searchParams.get("since") || 0),
      },
    };
  }
  if (method === "GET" && p === "/api/ui/sessions") {
    const detail = parsed.searchParams.get("detail") || "";
    if (detail) {
      return {
        rpcMethod: "session_detail",
        params: {
          detail,
          step: parsed.searchParams.get("step") || "",
          before: Number(parsed.searchParams.get("before") || 0) || 0,
          limit: Number(parsed.searchParams.get("limit") || 0) || 0,
          version: parsed.searchParams.get("version") || "",
          includeStepDetails: parsed.searchParams.get("includeStepDetails") === "1",
        },
      };
    }
    return {
      rpcMethod: "sessions_list",
      params: { query: parsed.searchParams.toString() },
    };
  }
  if (method === "POST" && (p === "/api/ui/shell/input" || p === "/api/ui/shell/interrupt" || p === "/api/ui/shell/clear" || p === "/api/ui/shell/complete")) {
    let bodyObj = {};
    if (typeof options.body === "string" && options.body.trim()) {
      try {
        bodyObj = JSON.parse(options.body);
      } catch {
        return null;
      }
    }
    const rpcName =
      p === "/api/ui/shell/input"
        ? "shell_input"
        : p === "/api/ui/shell/interrupt"
        ? "shell_interrupt"
        : p === "/api/ui/shell/clear"
        ? "shell_clear"
        : "shell_complete";
    return { rpcMethod: rpcName, params: bodyObj };
  }
  return null;
}

async function apiFetch(url, options = {}) {
  const targetUrl = toActiveDeviceUiUrl(url);
  const t0 = nowPerfMs();
  const p2pRpc = resolveP2pRpcRequest(targetUrl, options);
  if (p2pRpc) {
    try {
      const rpcRes = await liveP2p.sendRpc(p2pRpc.rpcMethod, p2pRpc.params, { timeoutMs: 4000 });
      state.netStats.p2pRpcCount += 1;
      syncNetMetricsSnapshot();
      if (options.trackRtt === true) {
        recordNetworkRtt(nowPerfMs() - t0);
      } else {
        state.netStats.online = true;
        if (state.netStats.consecutiveFailures > 0) {
          state.netStats.consecutiveFailures = 0;
          if (isLiveTransportOpen()) {
            clearNetworkGraceAlert({ patch: true });
          }
        }
      }
      return { status: rpcRes.status, ok: rpcRes.ok, data: rpcRes.data ?? {} };
    } catch {
      // Transparent 0ms fallback to HTTP fetch if P2P closes or times out mid-flight.
    }
  }
  const p2pFilePath = resolveP2pHttpPath(targetUrl, { allowWorkspaceFile: true, options });
  if (p2pFilePath) {
    try {
      const p2pRes = await liveP2p.fetchViaP2p(p2pFilePath, {
        timeoutMs: 4000,
        responseType: "json",
        signal: options.signal || null,
      });
      state.netStats.p2pRpcCount += 1;
      syncNetMetricsSnapshot();
      if (options.trackRtt === true) {
        recordNetworkRtt(nowPerfMs() - t0);
      } else {
        state.netStats.online = true;
        if (state.netStats.consecutiveFailures > 0) {
          state.netStats.consecutiveFailures = 0;
          if (isLiveTransportOpen()) {
            clearNetworkGraceAlert({ patch: true });
          }
        }
      }
      return { status: p2pRes.status, ok: p2pRes.ok, data: p2pRes.data ?? {} };
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      // Transparent fallback to HTTP fetch if P2P closes or times out mid-flight.
    }
  }
  let res;
  const httpT0 = nowPerfMs();
  try {
    res = await unifiedFetch(targetUrl, options);
  } catch (err) {
    if (err?.name !== "AbortError") {
      recordNetworkFailure();
      if (isEmbeddedAndroidShell() && !options.skipEndpointRace) {
        void probeAndSwitchMobileEndpoint({ reason: "request_failed" });
      }
    }
    throw err;
  }
  if (options.trackRtt === true) {
    recordNetworkRtt(nowPerfMs() - httpT0);
  } else {
    state.netStats.online = true;
    if (state.netStats.consecutiveFailures > 0) {
      state.netStats.consecutiveFailures = 0;
      if (isLiveTransportOpen()) {
        clearNetworkGraceAlert({ patch: true });
      }
    }
  }
  const etag = res.headers?.get?.("etag") || "";
  if (res.status === 304) {
    return { status: 304, ok: true, notModified: true, etag, data: { ok: true, unchanged: true } };
  }
  const data = await res.json().catch(() => ({}));
  handleMobileTokenHeadersFromResponse(res, data);
  if (res.ok && getMobileBridge() && typeof data?.token === "string" && data.token.trim()) {
    const cleanPath = String(url || "").split("?")[0];
    if (cleanPath.endsWith("/api/ui/login") || (cleanPath.endsWith("/api/ui/session") && data.renewed)) {
      notifyMobileTokenRenewed(data.token, data.expiresAt);
    }
  }
  if (res.status === 401 && state.authenticated) {
    await verifyAndHandleHub401(res, data, targetUrl, "http_401");
  }
  return { status: res.status, ok: res.ok, etag, data };
}

function wbCopy() {
  return UI_COPY.workbench || {};
}

function formatBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTokensCompact(n) {
  const num = Number(n) || 0;
  if (num <= 0) return "";
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(num >= 100_000_000_000 ? 0 : 1)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(num >= 100000 ? 0 : 1)}k`;
  return String(num);
}

function parseDeviceRootFromPathname(pathname) {
  const clean = String(pathname || "").replace(/\/+$/, "");
  const m = clean.match(/^\/remote\/chat\/([^/]+)$/i);
  if (!m) return "";
  try {
    return decodeURIComponent(m[1]).trim();
  } catch {
    return String(m[1] || "").trim();
  }
}

function buildChatBasePath() {
  const devId = String(state.activeDeviceId || state.deviceId || state.hostDeviceId || "").trim();
  return devId ? `/remote/chat/${encodeURIComponent(devId)}` : "/remote/chat";
}

function canonicalizeChatBaseUrl() {
  const targetBase = buildChatBasePath();
  if (parseRouteFromPathname(window.location.pathname)) return;
  const curState = window.history.state;
  const needsStateInit = !curState || typeof curState !== "object" || (!curState.lmcpList && !curState.lmcpDetail);
  const activeDev = String(state.activeDeviceId || state.deviceId || "").trim();
  const needsPathFix = Boolean(activeDev && window.location.pathname !== targetBase);
  if (!needsStateInit && !needsPathFix) return;
  try {
    const nextState = curState && typeof curState === "object" && (curState.lmcpList || curState.lmcpDetail) ? curState : { lmcpList: true };
    const nextPath = activeDev ? targetBase : window.location.pathname;
    window.history.replaceState(nextState, "", nextPath + window.location.search);
  } catch {}
}

function parseRouteFromPathname(pathname) {
  const clean = String(pathname || "").replace(/\/+$/, "");
  let m = clean.match(/^\/remote\/chat\/([^/]+)\/([^/]+)\/session\/([^/]+)$/i);
  if (m) {
    try {
      return {
        deviceId: decodeURIComponent(m[1]),
        engine: decodeURIComponent(m[2]).toLowerCase(),
        sessionId: decodeURIComponent(m[3]),
      };
    } catch {
      return { deviceId: m[1], engine: m[2].toLowerCase(), sessionId: m[3] };
    }
  }
  m = clean.match(/^\/remote\/chat\/([^/]+)\/session\/([^/]+)$/i);
  if (!m) {
    m = clean.match(/^\/remote\/chat\/([^/]+)\/session([^/]+)$/i);
  }
  if (!m) return null;
  try {
    return {
      engine: decodeURIComponent(m[1]).toLowerCase(),
      sessionId: decodeURIComponent(m[2]),
    };
  } catch {
    return { engine: m[1].toLowerCase(), sessionId: m[2] };
  }
}

function buildSessionUrl(session) {
  const defaultBase = buildChatBasePath();
  if (!session?.id) return defaultBase;
  const engine = String(session.engine || "").trim() || "session";
  let rawId = String(session.sessionId || session.id || "").trim();
  const prefix = `${engine}:`;
  if (rawId.startsWith(prefix)) rawId = rawId.slice(prefix.length);
  const base =
    !state.deviceId && session.deviceId ? `/remote/chat/${encodeURIComponent(session.deviceId)}` : defaultBase;
  return `${base}/${encodeURIComponent(engine)}/session/${encodeURIComponent(rawId)}`;
}

function syncSessionUrl(session, { replace = false } = {}) {
  if (!session) return;
  const targetPath = buildSessionUrl(session);
  if (!replace) {
    if (window.history.state?.lmcpList || (isPhoneViewport() && !state.enteredDetailFromList)) {
      state.enteredDetailFromList = true;
    }
  } else if (window.history.state?.lmcpFromList) {
    state.enteredDetailFromList = true;
  }
  mobileHistory.scheduleSync({
    routeOp: {
      type: "navigate",
      sessionId: session.id,
      url: targetPath,
      replace,
    },
  });
}

function isMobileOrTabletLayerViewport() {
  return isPhoneViewport() || isTabletViewport() || isDrawerRightViewport();
}

function hasAnyOpenModal() {
  return Boolean(
    state.showCreateModal ||
      state.showProjectModal ||
      state.showPermsModal ||
      state.showQuotaModal ||
      state.showEnvSecretModal ||
      state.showPeersModal ||
      state.showAppInstallModal ||
      state.roomModal ||
      state.filesDeleteModal ||
      state.lightboxImage ||
      state.shareModal
  );
}

function hasAnyOpenMenu() {
  return Boolean(
    state.mobileTopMenuOpen ||
      state.rttPopoverOpen ||
      state.ringPopoverOpen ||
      state.openCombo ||
      state.deviceSelectorOpen ||
      state.roomMasterMenuOpen ||
      state.roomMentionOpen
  );
}

function closeAllTransientMenus({ patch = true } = {}) {
  let changed = false;
  if (state.openCombo) {
    changed = true;
    if (patch) dismissOpenComboInPlace({ skipHistorySync: true });
    else {
      state.openCombo = "";
      state.openComboFromPlus = false;
      state.comboQuery = "";
    }
  }
  if (state.ringPopoverOpen) {
    changed = true;
    state.ringPopoverOpen = false;
    state.ringPopoverPinned = false;
    if (patch) patchRingWrapOnly({ skipHistorySync: true });
  }
  const staleTopMenuEl = patch ? document.querySelector(".topbar-more-popover") : null;
  if (state.mobileTopMenuOpen || staleTopMenuEl) {
    changed = true;
    state.mobileTopMenuOpen = false;
    if (patch) {
      const menuEl = staleTopMenuEl || document.querySelector(".topbar-more-popover");
      if (menuEl) menuEl.remove();
      const menuBtn = document.querySelector('[data-action="toggle-topbar-menu"]');
      if (menuBtn) {
        menuBtn.classList.remove("is-open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    }
  }
  if (state.rttPopoverOpen) {
    changed = true;
    state.rttPopoverOpen = false;
    state.rttPopoverOrigin = "";
    if (patch) {
      patchRttPopoverOnly({ skipHistorySync: true });
    }
  }
  if (state.deviceSelectorOpen) {
    changed = true;
    state.deviceSelectorOpen = false;
    if (patch) patchDeviceSwitcherOnly();
  }
  if (state.roomMasterMenuOpen || state.roomMentionOpen) {
    changed = true;
    state.roomMasterMenuOpen = false;
    state.roomMentionOpen = false;
    if (patch) patchDetailPaneOnly({ skipHistorySync: true });
  }
  return changed;
}

function closeActiveModal({ patch = true } = {}) {
  if (state.filesDeleteModal?.deleting || state.shareModal?.busy) return false;
  if (!hasAnyOpenModal()) return false;
  const wasPeersOpen = Boolean(state.showPeersModal);
  state.showCreateModal = false;
  state.showProjectModal = false;
  state.showPermsModal = false;
  state.showQuotaModal = false;
  state.showPeersModal = false;
  state.showAppInstallModal = false;
  state.roomModal = "";
  state.roomPickerActiveDeviceId = "";
  state.roomPickerSelected = new Map();
  state.roomPickerModels = new Map();
  state.roomPickerTitle = "";
  state.filesDeleteModal = null;
  state.lightboxImage = null;
  state.shareModal = null;
  closeEnvSecretModalState();
  if (wasPeersOpen) {
    stopWebPeersDiscoveryLoop();
  }
  if (patch) render({ skipHistorySync: true });
  return true;
}

function closeActiveDrawer({ patch = true } = {}) {
  let changed = false;
  const hadOverlay = isOverlayDrawerActive();
  if (state.tabletDrawerOpen) {
    const listEl = document.getElementById("session-list-region");
    if (listEl && isElementLaidOut(listEl)) {
      state.sessionListScrollTop = listEl.scrollTop || 0;
    }
    state.tabletDrawerOpen = false;
    changed = true;
  }
  if (state.rightPanelOpen && isDrawerRightViewport()) {
    persistActiveRightTabScroll();
    state.rightPanelOpen = false;
    localStorage.setItem("lmcp_ui_right_open", "0");
    changed = true;
  }
  if (changed && patch) {
    patchDrawerClassesOnly({ skipHistorySync: true });
    if (hadOverlay && !isOverlayDrawerActive()) {
      restoreLockedTimelinePosition({ releaseLock: true });
    }
  }
  return changed;
}

function getActiveReturnSession() {
  if (state.activeRoomId && state.activeRoomDetail?.room) {
    const r = state.activeRoomDetail.room;
    return {
      id: r.id,
      title: r.title || r.id,
      engine: "room",
      status: r.runningCount > 0 ? "running" : r.status || "ready",
      isRoom: true,
    };
  }
  const sid = String(state.selectedId || "").trim();
  if (!sid || state.hiddenSessionIds.has(sid)) return null;
  if (state.activeDetail && state.activeDetail.id === sid) return state.activeDetail;
  return state.sessions.find((s) => s.id === sid) || null;
}

function renderMobileActiveReturnBarMarkup() {
  const activeSess = getActiveReturnSession();
  if (!activeSess) return "";
  const wb = wbCopy();
  const label = wb.resumeActiveChat || "Resume active chat";
  const title = activeSess.title || UI_COPY.session.untitled;
  const stClass = `status-${esc(activeSess.status || "ready")}`;
  return `
    <button
      type="button"
      id="mobile-active-return-bar"
      class="mobile-active-return-bar"
      data-action="resume-active-session"
      aria-label="${esc(label)}: ${esc(title)}"
    >
      <span class="status-pill ${stClass}" aria-hidden="true"><span class="status-dot"></span></span>
      <span class="mobile-active-return-label">${esc(label)}</span>
      <span class="mobile-active-return-title">${esc(title)}</span>
      <span class="mobile-active-return-arrow" aria-hidden="true">${ICONS.chevronRight}</span>
    </button>
  `;
}

function patchMobileActiveReturnSlot() {
  const slot = document.getElementById("mobile-active-return-slot");
  if (slot) {
    slot.innerHTML = renderMobileActiveReturnBarMarkup();
  }
}

function patchDrawerClassesOnly({ skipHistorySync = false } = {}) {
  const shell = document.getElementById("cockpit-shell") || document.querySelector(".cockpit-shell");
  const bodyEl = document.getElementById("cockpit-body") || document.querySelector(".cockpit-body");
  if (!shell || !bodyEl) {
    render({ skipHistorySync });
    return;
  }
  shell.classList.toggle("is-mobile-detail", Boolean(state.mobileDetailOpen));
  shell.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  bodyEl.classList.toggle("mobile-detail-open", Boolean(state.mobileDetailOpen));
  bodyEl.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  bodyEl.classList.toggle("right-panel-open", Boolean(state.rightPanelOpen));
  const backdrop = bodyEl.querySelector(".drawer-backdrop");
  if (backdrop) {
    backdrop.style.removeProperty("--drawer-backdrop-alpha");
  }
  const rightPane = document.getElementById("right-pane-region");
  if (rightPane) {
    if (state.rightPanelOpen && !rightPane.firstElementChild) {
      patchRightPane();
    }
    rightPane.setAttribute("aria-hidden", state.rightPanelOpen ? "false" : "true");
  }
  const wsBtn = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]');
  if (wsBtn) {
    wsBtn.classList.toggle("btn-gold", Boolean(state.rightPanelOpen));
    const wsLabel = state.rightPanelOpen ? wbCopy().toolsClose || "Close" : wbCopy().toolsBtn || "Workspace";
    wsBtn.title = wsLabel;
    wsBtn.setAttribute("aria-label", wsLabel);
  }
  applyEffectivePaneWidths();
  if (state.tabletDrawerOpen) {
    const listEl = document.getElementById("session-list-region");
    if (listEl && state.sessionListScrollTop > 0 && Math.abs(listEl.scrollTop - state.sessionListScrollTop) > 1) {
      listEl.scrollTop = state.sessionListScrollTop;
    }
  }
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

function patchMasterDetailClassesOnly({ skipHistorySync = false } = {}) {
  const shell = document.getElementById("cockpit-shell") || document.querySelector(".cockpit-shell");
  const bodyEl = document.getElementById("cockpit-body") || document.querySelector(".cockpit-body");
  if (!shell || !bodyEl) {
    render({ skipHistorySync });
    return;
  }
  shell.classList.toggle("is-mobile-detail", Boolean(state.mobileDetailOpen));
  shell.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  bodyEl.classList.toggle("mobile-detail-open", Boolean(state.mobileDetailOpen));
  bodyEl.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  bodyEl.classList.toggle("right-panel-open", Boolean(state.rightPanelOpen));
  patchMobileActiveReturnSlot();
  if (!state.mobileDetailOpen) {
    const listEl = document.getElementById("session-list-region");
    if (listEl && state.sessionListScrollTop > 0 && Math.abs(listEl.scrollTop - state.sessionListScrollTop) > 1) {
      listEl.scrollTop = state.sessionListScrollTop;
    }
  } else {
    const tl = document.getElementById("timeline-region");
    if (tl && hasRenderedTimelineItems(tl, state.selectedId) && isElementLaidOut(tl)) {
      const savedAnchor = getSessionReadingAnchor(state.selectedId);
      if (state.stickyBottom) {
        scrollTimelineToBottom({ persist: false });
      } else if (savedAnchor) {
        restoreTimelineToSnapshot(tl, savedAnchor, { forceAnchor: false });
      }
    }
  }
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

function enterBackToListState({ useRender = true } = {}) {
  clearColdDeepLinkRetry();
  captureAndPersistActiveTimelineAnchor();
  state.drawerTimelineLock = null;
  state.mobileDetailOpen = false;
  state.loadingDetailFor = "";
  state.showDetailSkeleton = "";
  clearTimeout(detailSkeletonTimer);
  if (detailAbort) {
    try { detailAbort.abort(); } catch {}
  }
  const fromList = Boolean(state.enteredDetailFromList || window.history.state?.lmcpFromList);
  state.enteredDetailFromList = false;
  mobileHistory.scheduleSync({
    routeOp: {
      type: "back-to-list",
      basePath: buildChatBasePath(),
      fromList,
    },
  });
  if (useRender) {
    render({ skipHistorySync: true });
    const listEl = document.getElementById("session-list-region");
    if (listEl && state.sessionListScrollTop > 0) {
      listEl.scrollTop = state.sessionListScrollTop;
    }
  } else {
    patchMasterDetailClassesOnly({ skipHistorySync: true });
  }
}

function resumeActiveSession({ usePatchMasterDetail = false } = {}) {
  const activeSess = getActiveReturnSession();
  if (!activeSess) return false;
  const listEl = document.getElementById("session-list-region");
  if (listEl && !state.mobileDetailOpen && isElementLaidOut(listEl)) {
    state.sessionListScrollTop = listEl.scrollTop || 0;
  }
  state.tabletDrawerOpen = false;
  closeAllTransientMenus({ patch: false });
  state.mobileDetailOpen = true;
  state.enteredDetailFromList = true;
  if (!state.activeDetail || state.activeDetail.id !== activeSess.id) {
    const cached = getDetailCache(activeSess.id);
    state.activeDetail = cached?.session || { ...activeSess, timeline: [] };
  }
  const savedAnchor = getSessionReadingAnchor(activeSess.id);
  state.stickyBottom = savedAnchor ? savedAnchor.stickyBottom !== false : true;
  syncSessionUrl(state.activeDetail, { replace: false });
  const detailPane = document.getElementById("detail-pane-region");
  if (usePatchMasterDetail && detailPane && detailPane.querySelector("#detail-header-region")) {
    patchMasterDetailClassesOnly({ skipHistorySync: true });
  } else {
    patchDetailPaneOnly({ skipHistorySync: true });
  }
  syncLiveSubscription();
  void fetchSessionDetail(activeSess.id, { silent: true }).then((res) => {
    if (res && !res.unchanged && !res.aborted && state.selectedId === activeSess.id) {
      patchLiveRegions({ timelineChanged: true });
    }
  });
  if (state.rightPanelOpen) {
    void syncRightPanelForSession();
  }
  return true;
}

const mobileHistory = createMobileHistoryController({
  getHref: () => `${window.location.pathname}${window.location.search}`,
  getDetailHref: () => {
    if (state.activeDetail) return buildSessionUrl(state.activeDetail);
    if (state.selectedId && state.mobileDetailOpen) {
      const idx = state.selectedId.indexOf(":");
      if (idx > 0) {
        return buildSessionUrl({
          id: state.selectedId,
          engine: state.selectedId.slice(0, idx),
          sessionId: state.selectedId.slice(idx + 1),
        });
      }
      return window.location.pathname;
    }
    return "";
  },
  getPathname: () => window.location.pathname,
  getSnapshot: () => ({
    mobileOrTablet: isMobileOrTabletLayerViewport(),
    phoneViewport: isPhoneViewport(),
    tabletViewport: isTabletViewport(),
    rightDrawerViewport: isDrawerRightViewport(),
    isPhoneDetail: isPhoneViewport() && Boolean(state.mobileDetailOpen),
    mobileDetailOpen: Boolean(state.mobileDetailOpen),
    rightPanelOpen: Boolean(state.rightPanelOpen),
    tabletDrawerOpen: Boolean(state.tabletDrawerOpen),
    hasModal: hasAnyOpenModal(),
    modalLocked: Boolean(state.filesDeleteModal?.deleting),
    hasMenu: hasAnyOpenMenu(),
  }),
  getBaseState: () => {
    const activeId = state.activeDetail?.id || state.selectedId || "";
    if (activeId && (!isPhoneViewport() || state.mobileDetailOpen)) {
      return {
        lmcpDetail: activeId,
        lmcpFromList: Boolean(state.enteredDetailFromList),
      };
    }
    return { lmcpList: true };
  },
  onCloseMenu: () => closeAllTransientMenus({ patch: true }),
  onCloseModal: () => closeActiveModal({ patch: true }),
  onCloseDrawer: () => closeActiveDrawer({ patch: true }),
  onRestoreDrawer: (layer) => {
    if (layer === "right-panel" && isDrawerRightViewport()) {
      captureTimelineLockSnapshot({ force: true });
      state.rightPanelOpen = true;
      localStorage.setItem("lmcp_ui_right_open", "1");
      if (isTabletViewport()) state.tabletDrawerOpen = false;
      patchDrawerClassesOnly({ skipHistorySync: true });
      void syncRightPanelForSession();
      return true;
    }
    if (layer === "tablet-drawer" && isTabletViewport()) {
      captureTimelineLockSnapshot({ force: true });
      state.tabletDrawerOpen = true;
      state.rightPanelOpen = false;
      patchDrawerClassesOnly({ skipHistorySync: true });
      return true;
    }
    return false;
  },
  onRouteBackToList: () => {
    clearColdDeepLinkRetry();
    captureAndPersistActiveTimelineAnchor();
    state.drawerTimelineLock = null;
    state.mobileDetailOpen = false;
    state.enteredDetailFromList = false;
    patchMasterDetailClassesOnly({ skipHistorySync: true });
  },
  onRouteToSession: async (evState, { allowSameSelected = false } = {}) => {
    const parsed = parseRouteFromPathname(window.location.pathname);
    if (!parsed) return false;
    const coldTarget = resolveColdDeepLinkTarget({
      route: parsed,
      sessions: state.sessions,
      canReply: Boolean(state.capabilities?.agents),
      untitledLabel: UI_COPY.session.untitled,
    });
    if (!coldTarget) return false;
    const targetId = coldTarget.targetId;
    if (!allowSameSelected && targetId === state.selectedId) return false;
    captureAndPersistActiveTimelineAnchor();
    persistActiveRightTabScroll();
    state.drawerTimelineLock = null;
    const savedAnchor = getSessionReadingAnchor(targetId);
    state.selectedId = targetId;
    state.stickyBottom = savedAnchor ? savedAnchor.stickyBottom !== false : true;
    state.mobileDetailOpen = true;
    state.enteredDetailFromList = Boolean(evState?.lmcpFromList);
    state.activeDetail = getDetailCache(targetId)?.session || coldTarget.seedSession;
    syncLiveSubscription();
    render({ skipHistorySync: true });
    await fetchSessionDetail(targetId, {
      silent: Boolean(state.activeDetail?.timeline?.length),
      preserveDeepLinkSeed: Boolean(coldTarget.seedSession?._coldDeepLinkPending),
    });
    if (state.selectedId === targetId && state.activeDetail?._coldDeepLinkPending) {
      scheduleColdDeepLinkRetry(targetId);
    }
    render({ skipHistorySync: true });
    if (state.rightPanelOpen) void syncRightPanelForSession();
    return true;
  },
});

let bootedMobileOrigin = "";

async function resetWorkbenchForNativeOriginSwitch(nextDeviceId = "") {
  const cleanId = String(nextDeviceId || "").trim();
  stopLiveTransport();
  abortOlderLoad();
  cockpitBootSeq += 1;
  listLoadSeq += 1;
  detailLoadSeq += 1;
  detailCache.clear();
  roomDetailCache.clear();
  markdownHtmlCache.clear();
  wkDisposeMedia(state.openFile);
  mobileRenewedTokenState = { baseUrl: "", bridgeRawToken: "", token: "", expiresAt: 0 };

  state.hostDeviceId = "";
  state.activeDeviceId = cleanId;
  state.deviceId = cleanId;
  state.peersDevices = [];
  state.selectedId = "";
  state.activeDetail = null;
  state.activeRoomId = "";
  state.activeRoomDetail = null;
  state.mobileDetailOpen = false;
  state.enteredDetailFromList = false;
  state.sessions = [];
  state.projects = [];
  state.engines = [];
  state.skills = [];
  state.skillsLoaded = false;
  state.quotaData = null;
  state.pagedSessions.clear();
  state.anchoredProjectOrder = [];
  const nextSnap = readBootSnapshotSync(getSafeLocalStorage(), collectBootSnapshotHints(getMobileApiBaseUrl()));
  const snapHit = nextSnap ? applyBootSnapshotToState(nextSnap, { routeDeviceId: cleanId }) : false;
  state.listLoading = !snapHit;
  state.authenticated = true;
  state.booting = false;
  render({ skipHistorySync: true });

  void refreshWebPeers({ silent: true, renderAfter: true });
  const loaded = await loadCockpitData({ initial: true, targetId: state.selectedId });
  state.listLoading = false;
  if (loaded) {
    patchShellRegionsAfterSWR({ syncHeaderMeta: true, timelineChanged: Boolean(state.activeDetail), forceList: true });
    schedulePersistBootSnapshot({ immediate: true });
  } else {
    patchSessionListOnly({ force: true });
    patchLoadingBarsOnly();
  }
  startLiveTransport();
  if (state.rightPanelOpen) {
    void syncRightPanelForSession({ force: true, reloadFiles: true });
  }
}

async function openRemoteChatByUrlOrTarget(rawTarget) {
  const parsed = parseRemoteChatDeepLink(rawTarget);
  if (!parsed) return false;
  if (state.booting) {
    if (typeof window !== "undefined") {
      window.__lmcpPendingRemoteChatUrl = rawTarget;
    }
    state.pendingRoute =
      parsed.engine && parsed.sessionId
        ? {
            ...(parsed.deviceId ? { deviceId: parsed.deviceId } : {}),
            engine: parsed.engine,
            sessionId: parsed.sessionId,
          }
        : state.pendingRoute;
    return true;
  }

  if (isEmbeddedAndroidShell()) {
    const curNativeBase = getMobileApiBaseUrl();
    if (curNativeBase && curNativeBase !== bootedMobileOrigin) {
      bootedMobileOrigin = curNativeBase;
      await resetWorkbenchForNativeOriginSwitch(parsed.deviceId || "");
    }
  }

  const curDevId = String(state.activeDeviceId || state.hostDeviceId || state.deviceId || "").trim();
  if (
    parsed.deviceId &&
    parsed.deviceId !== curDevId &&
    (state.peersDevices || []).some((d) => d.deviceId === parsed.deviceId)
  ) {
    await switchActiveDevice(parsed.deviceId);
  }

  if (parsed.engine && parsed.sessionId) {
    const route = {
      ...(parsed.deviceId ? { deviceId: parsed.deviceId } : state.deviceId ? { deviceId: state.deviceId } : {}),
      engine: parsed.engine,
      sessionId: parsed.sessionId,
    };
    const coldTarget = resolveColdDeepLinkTarget({
      route,
      sessions: state.sessions,
      canReply: Boolean(state.capabilities?.agents),
      untitledLabel: UI_COPY.session.untitled,
    });
    if (!coldTarget) return false;
    const targetId = coldTarget.targetId;
    captureAndPersistActiveTimelineAnchor();
    persistActiveRightTabScroll();
    state.drawerTimelineLock = null;
    state.selectedId = targetId;
    state.stickyBottom = true;
    state.mobileDetailOpen = true;
    state.enteredDetailFromList = true;
    state.activeDetail = getDetailCache(targetId)?.session || coldTarget.seedSession;
    syncSessionUrl(coldTarget.urlSession, { replace: false });
    syncLiveSubscription();
    render({ skipHistorySync: true });
    await fetchSessionDetail(targetId, {
      silent: false,
      preserveDeepLinkSeed: Boolean(coldTarget.seedSession?._coldDeepLinkPending),
    });
    if (state.selectedId === targetId && state.activeDetail?._coldDeepLinkPending) {
      scheduleColdDeepLinkRetry(targetId);
    }
    state.stickyBottom = true;
    render({ skipHistorySync: true });
    requestAnimationFrame(() => {
      if (state.selectedId === targetId) {
        scrollTimelineToBottom({ persist: true, smooth: false });
      }
    });
    if (state.rightPanelOpen) void syncRightPanelForSession();
    return true;
  }

  state.mobileDetailOpen = false;
  state.enteredDetailFromList = false;
  const targetPath = buildRemoteChatRoutePath({ deviceId: parsed.deviceId || state.deviceId });
  try {
    window.history?.replaceState?.({ lmcpList: true }, "", targetPath);
  } catch {}
  render({ skipHistorySync: true });
  return true;
}

function readPreferNativeAppPref() {
  try {
    return getSafeLocalStorage()?.getItem(NATIVE_APP_PREF_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writePreferNativeAppPref(enabled) {
  try {
    const store = getSafeLocalStorage();
    if (!store) return;
    if (enabled) store.setItem(NATIVE_APP_PREF_STORAGE_KEY, "1");
    else store.removeItem(NATIVE_APP_PREF_STORAGE_KEY);
  } catch {}
}

let preferNativeAppState = readPreferNativeAppPref();
let nativeAppBarDismissed = false;
let nativeAppAutoLaunchAttempted = false;
let nativeAppFallbackNotified = false;
let activeAppLaunchProbe = null;

function openAppInstallGuidanceModal() {
  preferNativeAppState = false;
  nativeAppBarDismissed = true;
  writePreferNativeAppPref(false);
  state.mobileTopMenuOpen = false;
  state.showAppInstallModal = true;
  render({ skipHistorySync: true });
}

function triggerHiddenSchemeLaunch(schemeUrl) {
  try {
    const iframe = document.createElement("iframe");
    iframe.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;border:0;";
    iframe.setAttribute("aria-hidden", "true");
    iframe.src = schemeUrl;
    document.body.appendChild(iframe);
    setTimeout(() => {
      try {
        iframe.remove();
      } catch {}
    }, 1200);
  } catch {
    window.location.href = schemeUrl;
  }
}

function triggerOpenInAppLaunch({ fromAuto = false, persistPref = true } = {}) {
  const launchUrl = buildOpenInAppLaunchUrl(window.location.href);
  if (activeAppLaunchProbe) {
    activeAppLaunchProbe.cancel();
    activeAppLaunchProbe = null;
  }
  if (!fromAuto && persistPref) {
    preferNativeAppState = true;
    nativeAppBarDismissed = false;
    writePreferNativeAppPref(true);
  }
  state.mobileTopMenuOpen = false;
  if (!fromAuto) {
    activeAppLaunchProbe = startNativeAppLaunchProbe({
      timeoutMs: NATIVE_APP_PROBE_TIMEOUT_MS,
      storage: getSafeLocalStorage(),
      onLaunched: () => {
        activeAppLaunchProbe = null;
      },
      onNotInstalled: () => {
        activeAppLaunchProbe = null;
        openAppInstallGuidanceModal();
      },
    });
  }
  if (isAndroidInAppBrowser()) {
    triggerHiddenSchemeLaunch(buildOpenInAppDeepLink(window.location.href));
    return;
  }
  window.location.href = launchUrl;
}

function renderOpenInAppButtonMarkup(extraClass = "") {
  if (!isAndroidExternalBrowser()) return "";
  const wb = wbCopy();
  const fullLabel = wb.openInApp || "Open App";
  const shortLabel = wb.openInAppShort || "APP";
  const href = buildOpenInAppLaunchUrl(window.location.href);
  const cls = extraClass ? `btn btn-open-app ${extraClass}` : "btn btn-open-app";
  const isDetailMobile = extraClass.includes("detail-open-app-btn");
  return `<a class="${cls}" href="${esc(href)}" data-action="open-in-app" title="${esc(fullLabel)}" aria-label="${esc(fullLabel)}">${ICONS.smartphone}${
    isDetailMobile
      ? `<span>${esc(shortLabel)}</span>`
      : `<span class="btn-label-desktop">${esc(fullLabel)}</span><span class="mobile-only-btn">${esc(fullLabel)}</span>`
  }</a>`;
}

function renderMobileAppHandoffBarMarkup() {
  if (!isAndroidExternalBrowser() || !preferNativeAppState || nativeAppBarDismissed) return "";
  const wb = wbCopy();
  const href = buildOpenInAppLaunchUrl(window.location.href);
  return `
    <div class="mobile-app-handoff-bar" role="region" aria-label="${esc(wb.openInAppContinue || "Continue in App")}">
      <a class="btn btn-gold mobile-app-handoff-cta" href="${esc(href)}" data-action="open-in-app">
        ${ICONS.smartphone}
        <span>${esc(wb.openInAppContinue || "Continue in App")}</span>
      </a>
      <button type="button" class="btn btn-icon mobile-app-handoff-close" data-action="dismiss-native-app-bar" title="${esc(wb.openInAppAutoLabel || "Auto-open App")}" aria-label="${esc(UI_COPY.actions?.close || "Close")}">
        ${ICONS.close}
      </button>
    </div>
  `;
}

function readInitialNativeAppUpdateState() {
  try {
    const bridge = getMobileBridge();
    if (bridge && typeof bridge.getAppUpdateStateJson === "function") {
      const raw = String(bridge.getAppUpdateStateJson() || "").trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      }
    }
  } catch {}
  return null;
}

let nativeAppUpdateState = readInitialNativeAppUpdateState();
let lastNativeUpdateToastKey = "";

function formatAppUpdateBytes(rawBytes) {
  const bytes = Number(rawBytes || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function hasNativeAppUpdateAvailable(upd = nativeAppUpdateState) {
  if (!upd || typeof upd !== "object") return false;
  const st = String(upd.status || "");
  if (st === "available" || st === "downloading" || st === "verifying" || st === "permission_required" || st === "installing") {
    return true;
  }
  return Number(upd.latestVersionCode || 0) > Number(upd.currentVersionCode || 0) && st !== "idle";
}

function shouldShowMobileAppUpdateBanner(upd = nativeAppUpdateState) {
  if (!isEmbeddedAndroidShell() || !upd || typeof upd !== "object") return false;
  const st = String(upd.status || "idle");
  if (st === "available") return !upd.dismissed;
  if (st === "downloading" || st === "verifying" || st === "permission_required" || st === "installing") {
    return true;
  }
  if (st === "error") {
    const code = String(upd.errorCode || "");
    return code === "sha256_mismatch" || code === "download_failed";
  }
  return false;
}

function renderMobileAppUpdateBannerMarkup() {
  if (!shouldShowMobileAppUpdateBanner()) return "";
  const upd = nativeAppUpdateState;
  const wb = wbCopy();
  const st = String(upd.status || "idle");
  const sizeText = formatAppUpdateBytes(upd.sizeBytes);
  const dlText = formatAppUpdateBytes(upd.downloadedBytes);
  const pct = Math.max(0, Math.min(100, Number(upd.progress || 0)));
  let label = "";
  let isError = false;
  let showAction = false;
  let showClose = false;
  let showProgress = false;

  if (st === "available") {
    const verSuffix = sizeText ? ` (${sizeText})` : upd.latestVersionName ? ` (v${upd.latestVersionName})` : "";
    label = `${wb.appUpdateAvailable || "Update available"}${verSuffix}`;
    showAction = true;
    showClose = true;
  } else if (st === "downloading") {
    const detail = sizeText && dlText ? ` (${dlText}/${sizeText})` : "";
    label = `${wb.appUpdateDownloading || "Downloading"} ${pct}%${detail}`;
    showProgress = true;
  } else if (st === "verifying") {
    label = wb.appUpdateVerifying || "Verifying SHA-256...";
    showProgress = true;
  } else if (st === "permission_required") {
    label = wb.appUpdatePermRequired || "Allow unknown app installs, then return to continue";
    showClose = true;
  } else if (st === "installing") {
    label = wb.appUpdateInstalling || "Opening installer...";
    showAction = true;
    showClose = true;
  } else if (st === "error") {
    isError = true;
    label =
      upd.errorCode === "sha256_mismatch"
        ? wb.appUpdateShaMismatch || "APK SHA-256 mismatch; file deleted"
        : wb.appUpdateFailed || "Update failed; tap to retry";
    showAction = Number(upd.latestVersionCode || 0) > Number(upd.currentVersionCode || 0);
    showClose = true;
  }

  return `
    <div class="mobile-app-update-bar${isError ? " is-error" : ""}" role="status" aria-live="polite">
      <div class="mobile-app-update-main">
        ${ICONS.download}
        <span class="mobile-app-update-text">${esc(label)}</span>
      </div>
      <div class="mobile-app-update-ops">
        ${
          showAction
            ? `<button type="button" class="btn btn-gold mobile-app-update-cta" data-action="start-app-update">${esc(wb.appUpdateNow || "Update")}</button>`
            : ""
        }
        ${
          showClose
            ? `<button type="button" class="btn btn-icon mobile-app-update-close" data-action="dismiss-app-update" aria-label="${esc(UI_COPY.actions?.close || "Close")}">${ICONS.close}</button>`
            : ""
        }
      </div>
      ${showProgress ? `<div class="mobile-app-update-progress" style="width:${st === "verifying" ? 100 : pct}%"></div>` : ""}
    </div>
  `;
}

function renderMobileMoreUpdateItemsMarkup() {
  if (!isEmbeddedAndroidShell()) return "";
  const wb = wbCopy();
  const upd = nativeAppUpdateState || readInitialNativeAppUpdateState() || {};
  const bridge = getMobileBridge();
  const st = String(upd.status || "idle");
  const curVer =
    String(upd.currentVersionName || "").trim() ||
    (bridge && typeof bridge.getAppVersion === "function" ? String(bridge.getAppVersion() || "") : "");
  const channel =
    String(upd.channel || "").trim() ||
    (bridge && typeof bridge.getUpdateChannel === "function" ? String(bridge.getUpdateChannel() || "preview") : "preview");
  const isAvailable =
    Number(upd.latestVersionCode || 0) > Number(upd.currentVersionCode || 0) &&
    (st === "available" || st === "installing" || st === "permission_required" || st === "error");
  const isBusy = st === "checking" || st === "downloading" || st === "verifying";
  const sizeText = formatAppUpdateBytes(upd.sizeBytes);
  const actionName = isAvailable ? "start-app-update" : "check-app-update";
  const mainLabel = isAvailable
    ? `${wb.appUpdateNow || "Update"}${sizeText ? ` (${sizeText})` : ""}`
    : st === "downloading"
      ? `${wb.appUpdateDownloading || "Downloading"} ${Math.max(0, Math.min(100, Number(upd.progress || 0)))}%`
      : st === "verifying"
        ? wb.appUpdateVerifying || "Verifying SHA-256..."
        : st === "checking"
          ? wb.appUpdateChecking || "Checking..."
          : wb.appUpdateCheck || "Check for Updates";
  const metaLabel = isAvailable
    ? `v${upd.latestVersionName || ""}`
    : curVer
      ? `v${curVer}`
      : "";
  const channelLabel =
    channel === "stable" ? wb.appUpdateChannelStable || "Stable" : wb.appUpdateChannelPreview || "Preview";

  return `
    <button type="button" class="topbar-more-item${isAvailable ? " is-update-ready" : ""}" data-action="${actionName}"${isBusy ? " disabled" : ""}>
      <span class="topbar-more-item-main">${ICONS.download}<span>${esc(mainLabel)}</span></span>
      ${metaLabel ? `<span class="topbar-more-item-meta">${esc(metaLabel)}</span>` : ""}
    </button>
    <button type="button" class="topbar-more-item" data-action="toggle-app-update-channel"${isBusy ? " disabled" : ""}>
      <span class="topbar-more-item-main">${ICONS.gitBranch}<span>${esc(wb.appUpdateChannelLabel || "Update Channel")}</span></span>
      <span class="topbar-more-item-meta">${esc(channelLabel)}</span>
    </button>
  `;
}

function patchMobileAppUpdateSlot() {
  if (typeof document === "undefined") return;
  const slot = document.getElementById("mobile-app-update-slot");
  if (slot) {
    slot.innerHTML = renderMobileAppUpdateBannerMarkup();
  }
  const moreSlot = document.getElementById("topbar-more-update-slot");
  if (moreSlot) {
    moreSlot.innerHTML = renderMobileMoreUpdateItemsMarkup();
  }
  const moreBtn = document.querySelector(".topbar-more-btn");
  if (moreBtn) {
    moreBtn.classList.toggle("has-update-dot", Boolean(isEmbeddedAndroidShell() && hasNativeAppUpdateAvailable()));
  }
}

function applyNativeAppUpdateState(rawInput) {
  let parsed = null;
  if (rawInput && typeof rawInput === "object") {
    parsed = rawInput;
  } else {
    try {
      parsed = JSON.parse(String(rawInput || ""));
    } catch {
      return;
    }
  }
  if (!parsed || typeof parsed !== "object") return;
  nativeAppUpdateState = parsed;
  patchMobileAppUpdateSlot();

  const wb = wbCopy();
  const st = String(parsed.status || "");
  const toastKey = `${st}:${parsed.channel || ""}:${parsed.latestVersionCode || 0}:${parsed.errorCode || ""}:${parsed.manual ? 1 : 0}`;
  if (toastKey === lastNativeUpdateToastKey) return;

  if (st === "up_to_date" && parsed.manual) {
    lastNativeUpdateToastKey = toastKey;
    pushToast(wb.appUpdateUpToDate || "Already up to date");
  } else if (st === "permission_required") {
    lastNativeUpdateToastKey = toastKey;
    pushToast(wb.appUpdatePermRequired || "Allow unknown app installs, then return to continue");
  } else if (st === "error") {
    const code = String(parsed.errorCode || "");
    if (code === "sha256_mismatch") {
      lastNativeUpdateToastKey = toastKey;
      pushToast(wb.appUpdateShaMismatch || "APK SHA-256 mismatch; file deleted", "error");
    } else if (code === "not_found" && parsed.manual) {
      lastNativeUpdateToastKey = toastKey;
      pushToast(wb.appUpdateChannelEmpty || "No release available in this channel yet", "error");
    } else if (parsed.manual || code === "download_failed") {
      lastNativeUpdateToastKey = toastKey;
      pushToast(wb.appUpdateFailed || "Update failed; tap to retry", "error");
    }
  }
}

if (typeof window !== "undefined") {
  window.__lmcpHandleNativeBack = () => {
    if (hasAnyOpenMenu() && closeAllTransientMenus({ patch: true })) {
      triggerMobileHapticTick();
      mobileHistory.scheduleSync();
      return true;
    }
    if (hasAnyOpenModal()) {
      if (state.filesDeleteModal?.deleting) {
        triggerMobileHapticTick();
        return true;
      }
      if (closeActiveModal({ patch: true })) {
        triggerMobileHapticTick();
        mobileHistory.scheduleSync();
        return true;
      }
    }
    if (closeActiveDrawer({ patch: true })) {
      triggerMobileHapticTick();
      mobileHistory.scheduleSync();
      return true;
    }
    if (isPhoneViewport() && state.mobileDetailOpen) {
      enterBackToListState({ useRender: false });
      triggerMobileHapticTick();
      return true;
    }
    return false;
  };
  window.__lmcpOpenConnectScreen = (reason = "") => openMobileConnectScreen(reason);
  window.__lmcpExportBlobToNative = (blobUrl, fileName, mimeType) =>
    exportBlobUrlToNative(blobUrl, fileName, mimeType);
  window.__lmcpOpenSessionById = async (sid) => {
    const cleanSid = String(sid || "").trim();
    if (!cleanSid) return false;
    const found = (state.sessions || []).find((s) => s.id === cleanSid);
    if (!found) return false;
    state.selectedId = found.id;
    state.mobileDetailOpen = true;
    state.enteredDetailFromList = true;
    syncSessionUrl(found, { replace: false });
    render({ skipHistorySync: true });
    syncLiveSubscription();
    await fetchSessionDetail(found.id, { silent: false });
    render({ skipHistorySync: true });
    return true;
  };
  window.__lmcpOpenRemoteChatUrl = (rawTarget) => openRemoteChatByUrlOrTarget(rawTarget);
  window.__lmcpOnAppUpdateState = (rawState) => applyNativeAppUpdateState(rawState);
}

function matchSessionForRoute(route, sessions) {
  if (!route || !Array.isArray(sessions) || sessions.length === 0) return null;
  const eng = route.engine;
  const sid = route.sessionId;
  const composite = `${eng}:${sid}`;
  return (
    sessions.find((s) => s.id === composite) ||
    sessions.find((s) => String(s.engine || "").toLowerCase() === eng && s.sessionId === sid) ||
    sessions.find((s) => s.id === sid || s.sessionId === sid) ||
    null
  );
}

function extractUrlSecret() {
  const url = new URL(window.location.href);
  let key = (
    url.searchParams.get("secret-key") ||
    url.searchParams.get("secret_key") ||
    url.searchParams.get("key") ||
    ""
  ).trim();
  let changed = false;
  if (key) {
    url.searchParams.delete("secret-key");
    url.searchParams.delete("secret_key");
    url.searchParams.delete("key");
    changed = true;
  }
  if (!key && url.hash.startsWith("#")) {
    const hashParams = new URLSearchParams(url.hash.slice(1));
    key = (hashParams.get("k") || hashParams.get("secret-key") || hashParams.get("key") || "").trim();
    if (key) {
      url.hash = "";
      changed = true;
    }
  }
  if (changed) {
    window.history.replaceState(null, "", url.pathname + url.search);
  }
  return key;
}

function stripAnsiControls(rawText) {
  return String(rawText || "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\r(?!\n)/g, "\n");
}

function buildTerminalVisualLines(chunks) {
  const lines = [];
  let activeStdout = null;

  const applyControlEdits = (target, text) => {
    let buf = target.buf;
    let col = target.col;
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\n") {
        lines.push({ stream: target.stream, data: buf });
        buf = "";
        col = 0;
        i += 1;
        continue;
      }
      if (ch === "\r") {
        col = 0;
        i += 1;
        continue;
      }
      if (ch === "\x08") {
        if (col > 0) col -= 1;
        i += 1;
        continue;
      }
      if (ch === "\x1b") {
        if (text[i + 1] === "]") {
          const bel = text.indexOf("\x07", i + 2);
          const st = text.indexOf("\x1b\\", i + 2);
          const end = bel >= 0 && (st < 0 || bel < st) ? bel + 1 : st >= 0 ? st + 2 : text.length;
          i = end;
          continue;
        }
        if (text[i + 1] === "[") {
          const rest = text.slice(i + 2);
          const m = rest.match(/^([0-9;?]*)([A-Za-z@`])/);
          if (m) {
            const params = m[1];
            const final = m[2];
            if (final === "m") {
              const seq = m[0];
              buf = `${buf.slice(0, col)}\x1b[${seq}${buf.slice(col)}`;
              col += 2 + seq.length;
            } else if (final === "K") {
              const mode = Number(params || 0);
              if (mode === 2) {
                buf = "";
                col = 0;
              } else if (mode === 1) {
                buf = " ".repeat(col) + buf.slice(col);
              } else {
                buf = buf.slice(0, col);
              }
            } else if (final === "G") {
              const targetCol = Math.max(1, Number(params || 1)) - 1;
              col = Math.min(targetCol, buf.length);
            } else if (final === "J" && (params === "2" || params === "3")) {
              lines.length = 0;
              buf = "";
              col = 0;
            }
            i += 2 + m[0].length;
            continue;
          }
        }
      }
      if (col < buf.length && buf[col] === "\x1b") {
        const sgr = buf.slice(col).match(/^\x1b\[[0-9;]*m/);
        if (sgr) {
          col += sgr[0].length;
        }
      }
      if (col >= buf.length) {
        buf += ch;
      } else {
        buf = buf.slice(0, col) + ch + buf.slice(col + 1);
      }
      col += 1;
      i += 1;
    }
    target.buf = buf;
    target.col = col;
  };

  for (const chunk of chunks) {
    const stream = chunk.stream || "stdout";
    if (stream === "input" || stream === "meta") {
      if (activeStdout && activeStdout.buf) {
        lines.push({ stream: activeStdout.stream, data: activeStdout.buf });
      }
      activeStdout = null;
      lines.push({ stream, data: String(chunk.data || "") });
      continue;
    }
    if (!activeStdout || activeStdout.stream !== stream) {
      if (activeStdout && activeStdout.buf) {
        lines.push({ stream: activeStdout.stream, data: activeStdout.buf });
      }
      activeStdout = { stream, buf: "", col: 0 };
    }
    applyControlEdits(activeStdout, String(chunk.data || ""));
  }
  if (activeStdout && activeStdout.buf) {
    lines.push({ stream: activeStdout.stream, data: activeStdout.buf });
  }
  return lines;
}

function ansi256ToCss(idx) {
  const n = Number(idx);
  if (!Number.isInteger(n) || n < 0 || n > 255) return "";
  const base16 = [
    "#2e2b27", "#ef6b6b", "#4ec994", "#dfb053", "#6ca6f5", "#c78ff7", "#5bc9d1", "#e9e4db",
    "#8f8980", "#ff8c8c", "#72e0ae", "#f5cd79", "#8ec0ff", "#dbb0ff", "#80e3eb", "#ffffff",
  ];
  if (n < 16) return base16[n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const c = n - 16;
  const levels = [0, 95, 135, 175, 215, 255];
  const r = levels[Math.floor(c / 36)];
  const g = levels[Math.floor((c % 36) / 6)];
  const b = levels[c % 6];
  return `rgb(${r},${g},${b})`;
}

function renderAnsiHtml(rawText) {
  const text = String(rawText || "");
  const re = /\x1b\[([0-9;]*)m/g;
  let out = "";
  let lastIdx = 0;
  let fgClass = "";
  let fgCustom = "";
  let bgClass = "";
  let bgCustom = "";
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;

  const emit = (slice) => {
    if (!slice) return;
    const classes = [];
    const styles = [];
    if (bold) classes.push("ansi-bold");
    if (dim) classes.push("ansi-dim");
    if (italic) classes.push("ansi-italic");
    if (underline) classes.push("ansi-underline");
    if (fgClass) classes.push(`ansi-fg-${fgClass}`);
    if (bgClass) classes.push(`ansi-bg-${bgClass}`);
    if (fgCustom) styles.push(`color:${fgCustom}`);
    if (bgCustom) styles.push(`background-color:${bgCustom}`);
    const safe = esc(slice);
    if (!classes.length && !styles.length) {
      out += safe;
      return;
    }
    const clsAttr = classes.length ? ` class="${classes.join(" ")}"` : "";
    const styleAttr = styles.length ? ` style="${styles.join(";")}"` : "";
    out += `<span${clsAttr}${styleAttr}>${safe}</span>`;
  };

  let m;
  while ((m = re.exec(text)) !== null) {
    emit(text.slice(lastIdx, m.index));
    lastIdx = re.lastIndex;
    const codes = (m[1] || "0").split(";").map((c) => Number(c || 0));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === 0) {
        fgClass = "";
        fgCustom = "";
        bgClass = "";
        bgCustom = "";
        bold = false;
        dim = false;
        italic = false;
        underline = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 3) {
        italic = true;
      } else if (code === 4) {
        underline = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 23) {
        italic = false;
      } else if (code === 24) {
        underline = false;
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        fgClass = String(code);
        fgCustom = "";
      } else if (code === 39) {
        fgClass = "";
        fgCustom = "";
      } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
        bgClass = String(code);
        bgCustom = "";
      } else if (code === 49) {
        bgClass = "";
        bgCustom = "";
      } else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = codes[i + 1];
        let colorVal = "";
        if (mode === 5 && codes[i + 2] !== undefined) {
          colorVal = ansi256ToCss(codes[i + 2]);
          i += 2;
        } else if (mode === 2 && codes[i + 4] !== undefined) {
          const r = Math.max(0, Math.min(255, Math.floor(codes[i + 2])));
          const g = Math.max(0, Math.min(255, Math.floor(codes[i + 3])));
          const b = Math.max(0, Math.min(255, Math.floor(codes[i + 4])));
          colorVal = `rgb(${r},${g},${b})`;
          i += 4;
        }
        if (colorVal) {
          if (isFg) {
            fgCustom = colorVal;
            fgClass = "";
          } else {
            bgCustom = colorVal;
            bgClass = "";
          }
        }
      }
    }
  }
  emit(text.slice(lastIdx));
  return out;
}

/* Mobile VisualViewport & Outer-Scroll Guard (ported from DSH viewport.ts) */
function bindMobileViewportEngine() {
  const vv = window.visualViewport;
  const inputSelector = 'textarea, input:not([type="checkbox"])';
  let rafId = 0;
  let focusSettleTimer1 = null;
  let focusSettleTimer2 = null;

  const resetOuterScroll = () => {
    if (
      window.scrollY !== 0 ||
      window.scrollX !== 0 ||
      document.documentElement.scrollTop !== 0 ||
      document.body.scrollTop !== 0
    ) {
      try {
        window.scrollTo(0, 0);
      } catch {}
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    }
  };

  const ensureFocusedFieldVisibleInModal = (el) => {
    if (!(el instanceof Element)) return;
    const body = el.closest(".modal-body");
    if (!body) return;
    const bodyRect = body.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (!bodyRect.height || !elRect.height) return;
    const pad = 10;
    if (elRect.bottom > bodyRect.bottom - pad) {
      body.scrollTop += Math.min(elRect.bottom - (bodyRect.bottom - pad), Math.max(0, elRect.top - (bodyRect.top + pad)));
    } else if (elRect.top < bodyRect.top + pad) {
      body.scrollTop -= (bodyRect.top + pad) - elRect.top;
    }
  };

  const updateViewportVars = () => {
    const usesVisualVp = isPhoneViewport() || mqShortLandscape.matches;
    if (usesVisualVp) {
      resetOuterScroll();
    }
    const createPromptEl = document.getElementById("create-prompt");
    if (!usesVisualVp || (vv && vv.scale !== 1)) {
      document.documentElement.classList.remove("is-mobile-keyboard-open");
      document.documentElement.style.removeProperty("--app-vh");
      document.documentElement.style.removeProperty("--app-vtop");
      if (createPromptEl) autoResizeFieldTextarea(createPromptEl);
      return;
    }
    const nativeInsets = document.documentElement.classList.contains("is-native-insets");
    const isInputFocused = Boolean(document.activeElement?.matches(inputSelector));
    const nativeImeFlag = document.documentElement.dataset.nativeImeOpen;
    const isKeyboardActive =
      nativeInsets && (nativeImeFlag === "0" || nativeImeFlag === "1")
        ? nativeImeFlag === "1"
        : isInputFocused;
    document.documentElement.classList.toggle("is-mobile-keyboard-open", Boolean(isKeyboardActive && isPhoneViewport()));
    if (!isInputFocused && !isKeyboardActive) {
      document.documentElement.style.removeProperty("--app-vh");
      document.documentElement.style.removeProperty("--app-vtop");
      if (createPromptEl) autoResizeFieldTextarea(createPromptEl);
      if (state.stickyBottom && !isOverlayDrawerActive() && !state.drawerTimelineLock) {
        scheduleStickyBottomSettle({ smooth: false, persist: false, settleDelayMs: 80 });
      }
      return;
    }
    const effVh = Math.round(vv?.height ?? window.innerHeight);
    const effVtop = nativeInsets ? 0 : Math.max(0, Math.round(vv?.offsetTop ?? 0));
    document.documentElement.style.setProperty("--app-vh", `${effVh}px`);
    document.documentElement.style.setProperty("--app-vtop", `${effVtop}px`);
    if (createPromptEl) autoResizeFieldTextarea(createPromptEl);
    if (isInputFocused) ensureFocusedFieldVisibleInModal(document.activeElement);
    resetOuterScroll();
    if (state.stickyBottom && !isOverlayDrawerActive() && !state.drawerTimelineLock) {
      scheduleStickyBottomSettle({ smooth: false, persist: false, settleDelayMs: 120 });
    } else {
      updateScrollBottomPill();
    }
  };

  const scheduleUpdate = () => {
    updateViewportVars();
    applyEffectivePaneWidths();
    positionComposerPopovers();
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      updateViewportVars();
      positionComposerPopovers();
    });
  };

  vv?.addEventListener("resize", scheduleUpdate);
  vv?.addEventListener("scroll", scheduleUpdate);
  window.addEventListener("resize", scheduleUpdate);
  window.addEventListener("localmcp:insets-changed", scheduleUpdate);
  window.addEventListener(
    "scroll",
    () => {
      if (isPhoneViewport() || mqShortLandscape.matches) {
        resetOuterScroll();
      }
    },
    { passive: true }
  );
  document.addEventListener("focusin", (e) => {
    if (e.target instanceof Element && e.target.matches(inputSelector)) {
      abortActiveSwipeGesture?.();
      resetOuterScroll();
      scheduleUpdate();
      clearTimeout(focusSettleTimer1);
      clearTimeout(focusSettleTimer2);
      focusSettleTimer1 = setTimeout(() => {
        resetOuterScroll();
        updateViewportVars();
      }, 90);
      focusSettleTimer2 = setTimeout(() => {
        resetOuterScroll();
        updateViewportVars();
      }, 240);
    }
  });
  document.addEventListener("focusout", () => {
    clearTimeout(focusSettleTimer1);
    clearTimeout(focusSettleTimer2);
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      resetOuterScroll();
      updateViewportVars();
    });
  });

  // Prevent mobile/tablet page bounce & backdrop scroll bleed outside scrollable containers
  document.addEventListener(
    "touchmove",
    (event) => {
      if (event.touches.length !== 1) return;
      const tgt = event.target instanceof Element ? event.target : null;
      if (tgt && (tgt.classList.contains("drawer-backdrop") || tgt.classList.contains("modal-backdrop"))) {
        if (event.cancelable) event.preventDefault();
        return;
      }
      if (!isPhoneViewport()) return;
      for (
        let el = tgt;
        el && el !== document.body;
        el = el.parentElement
      ) {
        const st = getComputedStyle(el);
        const canY = /(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight;
        const canX = /(auto|scroll)/.test(st.overflowX) && el.scrollWidth > el.clientWidth;
        if (canY || canX) return;
      }
      if (event.cancelable) event.preventDefault();
    },
    { passive: false }
  );

  // Sync browser Back / Forward and layered mobile/tablet overlay stack
  window.addEventListener("popstate", (ev) => {
    void mobileHistory.handlePopstate(ev);
  });

  mqPhone.addEventListener("change", () => {
    state.tabletDrawerOpen = false;
    render();
  });
  mqTablet.addEventListener("change", () => {
    state.tabletDrawerOpen = false;
    render();
  });
  mqNarrow.addEventListener("change", () => {
    state.tabletDrawerOpen = false;
    render();
  });
  mqUltrawide.addEventListener("change", () => {
    applyEffectivePaneWidths();
  });
}

let overlayWheelBound = false;

function bindOverlayWheelContainment() {
  if (overlayWheelBound) return;
  overlayWheelBound = true;

  document.addEventListener(
    "wheel",
    (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      const modalBackdrop = target.closest(".modal-backdrop");
      const drawerBackdrop = target.closest(".drawer-backdrop");
      const popoverEl = target.closest(
        ".topbar-more-popover, .combo-popover, .rtt-popover, .composer-popover, .skill-popover"
      );
      const rightPaneEl = state.rightPanelOpen ? target.closest("#right-pane-region, .right-pane") : null;
      const sessionPaneEl = target.closest(".session-pane");
      const boundaryEl = modalBackdrop || drawerBackdrop || popoverEl || rightPaneEl || sessionPaneEl;
      if (!boundaryEl) return;

      if (shouldContainOverlayWheel(target, e.deltaX, e.deltaY, { boundaryEl })) {
        if (e.cancelable) e.preventDefault();
      }
    },
    { passive: false }
  );
}

let swipeGestureBound = false;

function bindMobileSwipeGestureEngine() {
  if (swipeGestureBound) return;
  swipeGestureBound = true;

  let activeGesture = null;
  let settleTimer = null;
  let settleTransitionClean = null;

  const collectScrollSnapshots = (target) => {
    const seen = new Set();
    const list = [];
    const pushEl = (el) => {
      if (!el || seen.has(el) || !isElementLaidOut(el)) return;
      seen.add(el);
      list.push({ el, scrollTop: Number(el.scrollTop || 0), scrollLeft: Number(el.scrollLeft || 0) });
    };
    pushEl(document.getElementById("timeline-region"));
    pushEl(document.getElementById("session-list-region"));
    pushEl(getRightPaneScrollEl());
    for (let cur = target instanceof Element ? target : null; cur && cur !== document.body; cur = cur.parentElement) {
      try {
        const st = getComputedStyle(cur);
        if (/(auto|scroll|overlay)/.test(st.overflowY) && cur.scrollHeight > cur.clientHeight) {
          pushEl(cur);
        }
      } catch {}
    }
    return list;
  };

  const enforceFrozenVerticalScroll = (snapshots) => {
    if (!Array.isArray(snapshots)) return;
    for (const snap of snapshots) {
      if (!snap?.el || !snap.el.isConnected) continue;
      if (Math.abs(Number(snap.el.scrollTop || 0) - snap.scrollTop) > 0.5) {
        snap.el.scrollTop = snap.scrollTop;
        markProgrammaticTimelineScroll(snap.el, { targetTop: snap.el.scrollTop, durationMs: 120, mode: "instant" });
        if (typeof snap.el.__setLastTop === "function") snap.el.__setLastTop(snap.scrollTop);
      }
    }
  };

  const clearAxisLockClasses = () => {
    isHorizontalSwipeActive = false;
    const bodyEl = document.getElementById("cockpit-body");
    bodyEl?.classList.remove("is-axis-locked-x");
  };

  const finalizeSettle = () => {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (typeof settleTransitionClean === "function") {
      const fn = settleTransitionClean;
      settleTransitionClean = null;
      fn();
    }
    clearAxisLockClasses();
    const shell = document.getElementById("cockpit-shell");
    const bodyEl = document.getElementById("cockpit-body");
    const detailPane = document.getElementById("detail-pane-region");
    const rightPane = document.getElementById("right-pane-region");
    const sessionPane = document.querySelector(".session-pane");
    const backdrop = bodyEl?.querySelector(".drawer-backdrop");
    shell?.classList.remove("is-swiping-master-detail");
    bodyEl?.classList.remove("is-swiping-master-detail", "is-swiping-drawer");
    if (backdrop) backdrop.style.removeProperty("--drawer-backdrop-alpha");
    for (const el of [detailPane, rightPane, sessionPane]) {
      if (!el) continue;
      el.classList.remove("is-gesture-dragging", "is-gesture-settling");
      el.style.removeProperty("transform");
    }
  };

  const abortActiveGesture = () => {
    if (!activeGesture) return;
    const g = activeGesture;
    activeGesture = null;
    if (g.lock === "horizontal") {
      enforceFrozenVerticalScroll(g.scrollSnapshots);
      finalizeSettle();
    } else {
      clearAxisLockClasses();
    }
  };

  abortActiveSwipeGesture = abortActiveGesture;
  window.addEventListener("blur", abortActiveGesture);

  document.addEventListener(
    "touchstart",
    (e) => {
      cancelPendingDrawerRestoreVerify();
      if (e.touches.length !== 1) {
        abortActiveGesture();
        return;
      }
      if (!isMobileOrTabletLayerViewport()) return;
      if (hasAnyOpenModal() || hasAnyOpenMenu()) return;
      if (state.editingSessionId) return;

      const touch = e.touches[0];
      const startX = Number(touch.clientX);
      const startY = Number(touch.clientY);
      const vw = window.innerWidth || document.documentElement.clientWidth || 390;
      const edgeGuardPx = isAndroidMobileShell() ? ANDROID_EDGE_GUARD_PX : IOS_EDGE_GUARD_PX;
      if (isPointInIosEdgeHotZone(startX, vw, edgeGuardPx)) return;

      const shell = document.getElementById("cockpit-shell");
      if (isSwipeBlockedTarget(e.target, { rootEl: shell, mode: "hard" })) return;

      if (settleTimer || settleTransitionClean) {
        finalizeSettle();
      }

      const now = nowPerfMs();
      activeGesture = {
        startX,
        startY,
        startTime: now,
        target: e.target,
        lock: "pending",
        mode: "",
        lockDx: 0,
        paneWidth: vw,
        samples: [{ x: startX, t: now }],
        scrollSnapshots: collectScrollSnapshots(e.target),
      };
    },
    { passive: true }
  );

  document.addEventListener(
    "touchmove",
    (e) => {
      if (!activeGesture) return;
      if (e.touches.length !== 1) {
        abortActiveGesture();
        return;
      }
      if (activeGesture.lock === "vertical") return;

      const touch = e.touches[0];
      const curX = Number(touch.clientX);
      const curY = Number(touch.clientY);
      const dx = curX - activeGesture.startX;
      const dy = curY - activeGesture.startY;
      const now = nowPerfMs();

      if (activeGesture.lock === "pending") {
        const axis = evaluateGestureAxisLock(dx, dy);
        if (axis === "pending") return;
        if (axis === "vertical") {
          activeGesture.lock = "vertical";
          return;
        }
        const shell = document.getElementById("cockpit-shell");
        if (isSwipeBlockedTarget(activeGesture.target, { rootEl: shell, direction: axis })) {
          activeGesture.lock = "vertical";
          return;
        }
        if (isPhoneViewport() && !state.mobileDetailOpen && state.mobileTab !== "messages") {
          activeGesture.lock = "vertical";
          return;
        }
        const mode = resolveSwipeTransitionMode({
          direction: axis,
          isPhone: isPhoneViewport(),
          isTablet: isTabletViewport(),
          isNarrowDrawer: mqNarrow.matches,
          mobileDetailOpen: Boolean(state.mobileDetailOpen),
          rightPanelOpen: Boolean(state.rightPanelOpen),
          tabletDrawerOpen: Boolean(state.tabletDrawerOpen),
          hasActiveSession: Boolean(getActiveReturnSession()),
        });
        if (!mode) {
          activeGesture.lock = "vertical";
          return;
        }

        const bodyEl = document.getElementById("cockpit-body");
        const detailPane = document.getElementById("detail-pane-region");
        const rightPane = document.getElementById("right-pane-region");
        const sessionPane = document.querySelector(".session-pane");
        const vw = window.innerWidth || document.documentElement.clientWidth || 390;

        if (mode === "open-right" || mode === "open-left") {
          captureTimelineLockSnapshot({ force: true });
        } else if (mode === "close-detail") {
          captureAndPersistActiveTimelineAnchor();
        } else if (mode === "open-detail") {
          const listEl = document.getElementById("session-list-region");
          if (listEl && isElementLaidOut(listEl)) {
            state.sessionListScrollTop = listEl.scrollTop || 0;
          }
        }

        if (mode === "open-right" || mode === "close-right") {
          if (!rightPane) {
            activeGesture.lock = "vertical";
            return;
          }
          if (mode === "open-right" && !rightPane.firstElementChild) {
            patchRightPane();
          }
          const rw = rightPane.getBoundingClientRect().width;
          activeGesture.paneWidth = rw > 20 ? rw : vw;
          rightPane.classList.add("is-gesture-dragging");
          if (!isPhoneViewport()) bodyEl?.classList.add("is-swiping-drawer");
        } else if (mode === "open-left" || mode === "close-left") {
          if (!sessionPane) {
            activeGesture.lock = "vertical";
            return;
          }
          const lw = sessionPane.getBoundingClientRect().width;
          activeGesture.paneWidth = lw > 20 ? lw : Math.min(360, Math.round(vw * 0.84));
          sessionPane.classList.add("is-gesture-dragging");
          bodyEl?.classList.add("is-swiping-drawer");
        } else {
          if (!shell || !bodyEl || !detailPane) {
            activeGesture.lock = "vertical";
            return;
          }
          if (mode === "open-detail" && !detailPane.querySelector("#detail-header-region")) {
            const activeSess = getActiveReturnSession();
            if (activeSess && (!state.activeDetail || state.activeDetail.id !== activeSess.id)) {
              state.activeDetail = getDetailCache(activeSess.id)?.session || { ...activeSess, timeline: [] };
            }
            patchDetailPaneOnly({ skipHistorySync: true });
          }
          patchMobileActiveReturnSlot();
          hideTitleTooltip();
          activeGesture.paneWidth = vw;
          shell.classList.add("is-swiping-master-detail");
          bodyEl.classList.add("is-swiping-master-detail");
          detailPane.classList.add("is-gesture-dragging");
        }

        isHorizontalSwipeActive = true;
        bodyEl?.classList.add("is-axis-locked-x");
        enforceFrozenVerticalScroll(activeGesture.scrollSnapshots);

        activeGesture.lock = "horizontal";
        activeGesture.mode = mode;
        activeGesture.lockDx = dx;
      }

      if (activeGesture.lock !== "horizontal") return;
      if (e.cancelable) e.preventDefault();
      enforceFrozenVerticalScroll(activeGesture.scrollSnapshots);

      activeGesture.samples.push({ x: curX, t: now });
      while (activeGesture.samples.length > 2 && now - activeGesture.samples[0].t > 120) {
        activeGesture.samples.shift();
      }

      const netDx = dx - activeGesture.lockDx;
      const w = activeGesture.paneWidth;
      const bodyEl = document.getElementById("cockpit-body");
      const detailPane = document.getElementById("detail-pane-region");
      const rightPane = document.getElementById("right-pane-region");
      const sessionPane = document.querySelector(".session-pane");
      const backdrop = bodyEl?.querySelector(".drawer-backdrop");

      if (activeGesture.mode === "close-right" && rightPane) {
        const tx = Math.max(0, Math.min(w, netDx));
        rightPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
        if (backdrop && !isPhoneViewport()) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", String(Math.max(0, 1 - tx / Math.max(1, w))));
        }
      } else if (activeGesture.mode === "open-right" && rightPane) {
        const dist = Math.max(0, Math.min(w, -netDx));
        const tx = Math.max(0, w - dist);
        rightPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
        if (backdrop && !isPhoneViewport()) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", String(Math.min(1, dist / Math.max(1, w))));
        }
      } else if (activeGesture.mode === "close-left" && sessionPane) {
        const dist = Math.max(0, Math.min(w, -netDx));
        sessionPane.style.transform = `translate3d(${Math.round(-dist)}px, 0, 0)`;
        if (backdrop) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", String(Math.max(0, 1 - dist / Math.max(1, w))));
        }
      } else if (activeGesture.mode === "open-left" && sessionPane) {
        const dist = Math.max(0, Math.min(w, netDx));
        const tx = Math.min(0, -w + dist);
        sessionPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
        if (backdrop) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", String(Math.min(1, dist / Math.max(1, w))));
        }
      } else if (activeGesture.mode === "close-detail" && detailPane) {
        const tx = Math.max(0, Math.min(w, netDx));
        detailPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
      } else if (activeGesture.mode === "open-detail" && detailPane) {
        const dist = Math.max(0, Math.min(w, -netDx));
        const tx = Math.max(0, w - dist);
        detailPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
      }
    },
    { passive: false }
  );

  const onTouchFinish = (e) => {
    if (!activeGesture) return;
    const g = activeGesture;
    activeGesture = null;
    clearAxisLockClasses();
    if (g.lock !== "horizontal") return;

    enforceFrozenVerticalScroll(g.scrollSnapshots);

    const endTouch = e.changedTouches?.[0];
    const lastSample = g.samples[g.samples.length - 1] || { x: g.startX, t: g.startTime };
    const endX = endTouch ? Number(endTouch.clientX) : lastSample.x;
    const refSample = g.samples[0] || { x: g.startX, t: g.startTime };
    const netDx = endX - g.startX - g.lockDx;
    const expectsPositive = g.mode === "close-right" || g.mode === "close-detail" || g.mode === "open-left";
    const distancePx = expectsPositive ? Math.max(0, netDx) : Math.max(0, -netDx);
    const dt = Math.max(1, nowPerfMs() - refSample.t);
    const signedDelta = expectsPositive ? endX - refSample.x : refSample.x - endX;
    const velocityPxPerMs = Math.max(0, signedDelta / dt);
    const commit =
      e.type !== "touchcancel" &&
      shouldCommitSwipe({
        distancePx,
        containerWidth: g.paneWidth,
        velocityPxPerMs,
      });

    const rightPane = document.getElementById("right-pane-region");
    const sessionPane = document.querySelector(".session-pane");
    const detailPane = document.getElementById("detail-pane-region");

    if (g.mode === "close-right" || g.mode === "open-right") {
      if (rightPane) {
        rightPane.classList.remove("is-gesture-dragging");
        void rightPane.offsetWidth;
        rightPane.style.removeProperty("transform");
      }
      if (commit) {
        const opening = g.mode === "open-right";
        if (!opening) persistActiveRightTabScroll();
        state.rightPanelOpen = opening;
        localStorage.setItem("lmcp_ui_right_open", opening ? "1" : "0");
        if (opening && isTabletViewport()) state.tabletDrawerOpen = false;
        patchDrawerClassesOnly();
        if (opening) {
          void syncRightPanelForSession();
        } else if (!isOverlayDrawerActive()) {
          restoreLockedTimelinePosition({ releaseLock: true });
        }
      } else {
        if (g.mode === "open-right" && !isOverlayDrawerActive()) {
          restoreLockedTimelinePosition({ releaseLock: true });
        }
        const bodyEl = document.getElementById("cockpit-body");
        const backdrop = bodyEl?.querySelector(".drawer-backdrop");
        if (backdrop) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", state.rightPanelOpen ? "1" : "0");
        }
      }
      settleTimer = setTimeout(finalizeSettle, 180);
      return;
    }

    if (g.mode === "close-left" || g.mode === "open-left") {
      if (sessionPane) {
        sessionPane.classList.remove("is-gesture-dragging");
        void sessionPane.offsetWidth;
        sessionPane.style.removeProperty("transform");
      }
      if (commit) {
        const opening = g.mode === "open-left";
        if (!opening) {
          const listEl = document.getElementById("session-list-region");
          if (listEl && isElementLaidOut(listEl)) state.sessionListScrollTop = listEl.scrollTop || 0;
        }
        state.tabletDrawerOpen = opening;
        if (opening && isTabletViewport()) {
          state.rightPanelOpen = false;
          localStorage.setItem("lmcp_ui_right_open", "0");
        }
        patchDrawerClassesOnly();
        if (!opening && !isOverlayDrawerActive()) {
          restoreLockedTimelinePosition({ releaseLock: true });
        }
      } else {
        if (g.mode === "open-left" && !isOverlayDrawerActive()) {
          restoreLockedTimelinePosition({ releaseLock: true });
        }
        const bodyEl = document.getElementById("cockpit-body");
        const backdrop = bodyEl?.querySelector(".drawer-backdrop");
        if (backdrop) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", state.tabletDrawerOpen ? "1" : "0");
        }
      }
      settleTimer = setTimeout(finalizeSettle, 180);
      return;
    }

    if ((g.mode === "close-detail" || g.mode === "open-detail") && detailPane) {
      detailPane.classList.remove("is-gesture-dragging");
      detailPane.classList.add("is-gesture-settling");
      void detailPane.offsetWidth;

      const targetTx =
        (g.mode === "close-detail" && commit) || (g.mode === "open-detail" && !commit)
          ? "translate3d(100%, 0, 0)"
          : "translate3d(0, 0, 0)";
      detailPane.style.transform = targetTx;

      if (commit) {
        if (g.mode === "close-detail") {
          enterBackToListState({ useRender: false });
        } else {
          resumeActiveSession({ usePatchMasterDetail: true });
        }
      }

      const onEnd = (ev) => {
        if (ev.target !== detailPane || ev.propertyName !== "transform") return;
        finalizeSettle();
      };
      settleTransitionClean = () => {
        detailPane.removeEventListener("transitionend", onEnd);
      };
      detailPane.addEventListener("transitionend", onEnd);
      settleTimer = setTimeout(finalizeSettle, 190);
    }
  };

  document.addEventListener("touchend", onTouchFinish, { passive: true });
  document.addEventListener("touchcancel", onTouchFinish, { passive: true });
}

async function bootstrap() {
  applyTheme(state.theme, { persist: false });
  syncLanguage();
  bindThemeSyncEngine();
  bindMobileViewportEngine();
  bindOverlayWheelContainment();
  bindMobileSwipeGestureEngine();
  bindSelectionQuoteEngine();
  bindVisibilitySyncEngine();
  installUiVersionWatcher();
  const protocolInterceptor = installProtocolPasteInterceptor({
    root: document,
    win: window,
    getCopy: () => UI_COPY.protocolPair,
    onToast: pushToast,
    fetchImpl: unifiedFetch,
    joinEndpoint: "/api/peers/join",
  });

  let activeMobileDevice = null;
  if (isEmbeddedAndroidShell()) {
    activeMobileDevice = readActiveMobileDevice();
    if (!activeMobileDevice || !activeMobileDevice.origin) {
      openMobileConnectScreen("no_device");
      return;
    }
    bootedMobileOrigin = activeMobileDevice.origin;
  }

  let initialNativeRoute = null;
  try {
    const bridge = getMobileBridge();
    const rawNativeRoute =
      bridge && typeof bridge.consumePendingRouteJson === "function"
        ? String(bridge.consumePendingRouteJson() || "").trim()
        : "";
    if (rawNativeRoute) {
      initialNativeRoute = parseRemoteChatDeepLink(rawNativeRoute);
    }
  } catch {}

  const parsedPathnameRoute = parseRouteFromPathname(window.location.pathname);
  state.pendingRoute =
    initialNativeRoute && initialNativeRoute.engine && initialNativeRoute.sessionId
      ? {
          ...(initialNativeRoute.deviceId ? { deviceId: initialNativeRoute.deviceId } : {}),
          engine: initialNativeRoute.engine,
          sessionId: initialNativeRoute.sessionId,
        }
      : parsedPathnameRoute;
  const routeDeviceId =
    state.pendingRoute?.deviceId ||
    initialNativeRoute?.deviceId ||
    parseDeviceRootFromPathname(window.location.pathname);
  if (routeDeviceId) {
    state.activeDeviceId = routeDeviceId;
  }
  if (state.pendingRoute?.engine && state.pendingRoute?.sessionId) {
    state.selectedId = `${state.pendingRoute.engine}:${state.pendingRoute.sessionId}`;
    state.mobileDetailOpen = true;
    state.stickyBottom = true;
  }

  const urlSecret = extractUrlSecret();
  const bootSnap = !urlSecret
    ? readBootSnapshotSync(getSafeLocalStorage(), collectBootSnapshotHints(bootedMobileOrigin))
    : null;
  const hydratedFromSnapshot = bootSnap
    ? applyBootSnapshotToState(bootSnap, {
        routeDeviceId,
        hasPendingRoute: Boolean(state.pendingRoute?.engine && state.pendingRoute?.sessionId),
      })
    : false;

  // Synchronous 0ms optimistic shell mount (never block UI paint on network probes or bootstrap).
  if (state.selectedId && state.mobileDetailOpen && !window.history?.state?.lmcpDetail) {
    try {
      window.history?.replaceState?.(
        { lmcpDetail: state.selectedId, lmcpFromList: Boolean(state.enteredDetailFromList) },
        "",
        `${window.location.pathname}${window.location.search || ""}${window.location.hash || ""}`
      );
    } catch {}
  } else {
    canonicalizeChatBaseUrl();
  }
  state.authenticated = true;
  state.booting = false;
  state.listLoading = !hydratedFromSnapshot;
  render();

  if (document.documentElement.dataset.pagehideBound !== "1") {
    document.documentElement.dataset.pagehideBound = "1";
    window.addEventListener("pagehide", () => {
      captureAndPersistActiveTimelineAnchor();
      persistActiveRightWorkspaceState();
      persistBootSnapshotNow();
    });
  }

  let loginReadyPromise = Promise.resolve(true);
  if (urlSecret) {
    loginReadyPromise = (async () => {
      try {
        const loginRes = await apiFetch("/api/ui/login", {
          method: "POST",
          body: JSON.stringify({ key: urlSecret }),
        });
        if (!loginRes.ok && (loginRes.status === 401 || loginRes.status === 403)) {
          handleAuthExpired("login_failed");
          return false;
        }
        return Boolean(loginRes.ok);
      } catch {
        return true;
      }
    })();
  }

  const peersPromise = loginReadyPromise.then((ok) =>
    ok ? refreshWebPeers({ silent: true, renderAfter: true }) : false
  );
  const endpointRacePromise =
    isEmbeddedAndroidShell() && collectMobileEndpointCandidates(activeMobileDevice).length >= 2
      ? probeAndSwitchMobileEndpoint({ reason: "boot", force: true })
      : Promise.resolve(null);

  const initialSwrPromise = (async () => {
    const authReady = await loginReadyPromise;
    if (!authReady || !state.authenticated) return false;
    const loaded = await loadCockpitData({ initial: true, targetId: state.selectedId });
    state.listLoading = false;
    if (!state.authenticated) return false;
    if (loaded) {
      patchShellRegionsAfterSWR({
        syncHeaderMeta: true,
        timelineChanged: Boolean(state.activeDetail),
        forceList: true,
      });
      schedulePersistBootSnapshot({ immediate: true });
    } else {
      patchSessionListOnly({ force: true });
      patchLoadingBarsOnly();
    }
    return loaded;
  })();

  void endpointRacePromise.then(async (raceRes) => {
    if (!state.authenticated) return;
    if (raceRes?.origin && raceRes.origin !== bootedMobileOrigin) {
      bootedMobileOrigin = raceRes.origin;
      if (raceRes.switched) {
        const reloadOk = await loadCockpitData({ initial: true, targetId: state.selectedId });
        state.listLoading = false;
        if (reloadOk && state.authenticated) {
          patchShellRegionsAfterSWR({
            syncHeaderMeta: true,
            timelineChanged: Boolean(state.activeDetail),
            forceList: true,
          });
          schedulePersistBootSnapshot({ immediate: true });
        }
        restartLiveTransport("boot_endpoint_switched");
      }
    }
  });

  void loginReadyPromise.then((ok) => {
    if (ok && state.authenticated) startLiveTransport();
  });
  if (state.rightPanelOpen) {
    void syncRightPanelForSession();
  } else {
    const prewarmRightKit = () => { void ensureWorkspaceKit().catch(() => {}); };
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(prewarmRightKit, { timeout: 600 });
    } else {
      setTimeout(prewarmRightKit, 600);
    }
  }
  if (!state.quotaData) {
    const loadQuotaIdle = () => { void loadQuotaOverview({ refresh: false }); };
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(loadQuotaIdle, { timeout: 2200 });
    } else {
      setTimeout(loadQuotaIdle, 1500);
    }
  }
  scheduleInitialTopPrefetch();
  const fallbackState = consumeAppFallbackFlag(window.location.href);
  if (fallbackState.wasFallback) {
    preferNativeAppState = false;
    nativeAppBarDismissed = true;
    writePreferNativeAppPref(false);
    try {
      const cleanObj = new URL(fallbackState.cleanedUrl);
      window.history?.replaceState?.(
        window.history.state,
        "",
        `${cleanObj.pathname}${cleanObj.search}${cleanObj.hash}`
      );
    } catch {}
    if (!nativeAppFallbackNotified) {
      nativeAppFallbackNotified = true;
      state.showAppInstallModal = true;
      render({ skipHistorySync: true });
    }
  } else if (isAndroidExternalBrowser() && preferNativeAppState && !nativeAppAutoLaunchAttempted) {
    nativeAppAutoLaunchAttempted = true;
    setTimeout(() => {
      if (!document.hidden && isAndroidExternalBrowser() && preferNativeAppState) {
        triggerOpenInAppLaunch({ fromAuto: true, persistPref: false });
      }
    }, 120);
  }
  if (typeof window !== "undefined" && window.__lmcpPendingRemoteChatUrl) {
    const queuedTarget = window.__lmcpPendingRemoteChatUrl;
    window.__lmcpPendingRemoteChatUrl = null;
    void openRemoteChatByUrlOrTarget(queuedTarget);
  }
  try {
    const joinSearch = new URLSearchParams(window.location.search);
    const joinRaw = (joinSearch.get("join") || "").trim();
    if (joinRaw) {
      joinSearch.delete("join");
      const nextSearch = joinSearch.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash || ""}`;
      window.history?.replaceState?.(null, "", nextUrl);
      protocolInterceptor?.promptJoin?.(joinRaw, { trigger: "web-join" });
    }
  } catch {}
  await Promise.allSettled([initialSwrPromise, peersPromise]);
}

function scheduleInitialTopPrefetch() {
  clearTimeout(prefetchTimer);
  const runPrefetch = async () => {
    const visible = getFilteredSessions();
    const candidates = visible
      .filter((s) => s && s.id && s.id !== state.selectedId && !getDetailCache(s.id)?.session)
      .slice(0, 2);
    for (const item of candidates) {
      if (state.selectedId && state.loadingDetailFor) break;
      await prefetchSessionDetail(item.id);
    }
  };
  prefetchTimer = setTimeout(() => {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => {
        void runPrefetch();
      }, { timeout: 2500 });
    } else {
      void runPrefetch();
    }
  }, 2500);
}

function buildSessionListQueryParams({ offset = 0, limit = 0, projectOverride = "" } = {}) {
  const params = new URLSearchParams();
  const effProjects = projectOverride ? [projectOverride] : state.projectFilters;
  const effectiveView =
    state.sessionView === "projects" && effProjects.length === 0 && !state.searchQuery.trim() ? "projects" : "recent";
  params.set("view", projectOverride ? "projects" : effectiveView);
  for (const eng of state.engineFilters) {
    if (eng && eng !== "all") params.append("engine", eng);
  }
  for (const proj of effProjects) {
    if (proj && proj !== "all") params.append("project", proj);
  }
  if (state.runningOnly) params.set("running", "1");
  if (state.searchQuery.trim()) params.set("q", state.searchQuery.trim());
  if (offset > 0) params.set("offset", String(offset));
  if (limit > 0) {
    params.set("limit", String(limit));
  } else if (effectiveView === "recent" && !projectOverride) {
    params.set("limit", state.searchQuery.trim() ? "60" : "30");
  }
  if (!projectOverride && effectiveView === "projects") {
    params.set("perProject", "5");
    params.set("recentDays", "7");
    params.set("ungroupedLimit", "20");
  }
  return params;
}

function mergeSessionRecords(existingList, incomingList, { prepend = false } = {}) {
  const byId = new Map();
  if (prepend) {
    for (const s of incomingList) if (s?.id) byId.set(s.id, s);
    for (const s of existingList) if (s?.id && !byId.has(s.id)) byId.set(s.id, s);
  } else {
    for (const s of existingList) if (s?.id) byId.set(s.id, s);
    for (const s of incomingList) if (s?.id) byId.set(s.id, s);
  }
  return Array.from(byId.values());
}

function syncCreateModelSelection(engine, { resetFromSaved = true } = {}) {
  const eng = engine || state.createEngine;
  if (!eng) {
    state.createModel = "";
    state.createEffort = "";
    return;
  }
  const cat = resolveEngineCatalog(eng);
  const nextModel = resetFromSaved ? getSavedModelPref(eng) : state.createModel;
  const efforts = resolveEffortOptionsForEngine(eng, nextModel || cat?.defaultModel || "");
  let nextEffort = resetFromSaved ? getSavedEffortPref(eng) : state.createEffort;
  if (nextEffort && efforts.length > 0 && !efforts.includes(nextEffort)) {
    nextEffort = "";
  }
  state.createModel = nextModel;
  state.createEffort = nextEffort;
}

async function refreshModelsCatalog({ refresh = false } = {}) {
  if (state.modelsLoading && !refresh) return;
  state.modelsLoading = true;
  if (state.showCreateModal && state.openCombo === "create-model") {
    const listEl = document.getElementById("combo-list-region");
    if (listEl) listEl.innerHTML = renderComboListMarkup("create-model");
  }
  try {
    const res = await apiFetch(`/api/ui/models${refresh ? "?refresh=1" : ""}`);
    if (res.ok && res.data?.modelsByEngine) {
      state.modelsByEngine = res.data.modelsByEngine;
      if (state.showCreateModal || state.openCombo === "composer-model") {
        if (state.showCreateModal) syncCreateModelSelection(state.createEngine, { resetFromSaved: false });
        render();
      } else if (state.activeDetail) {
        patchLiveRegions();
        const wrap = document.getElementById("composer-form");
        const mBtn = wrap?.querySelector('[data-combo="composer-model"]');
        if (mBtn) {
          const tmp = document.createElement("div");
          tmp.innerHTML = renderComposerModelSelectorsMarkup(state.activeDetail);
          const nextBtn = tmp.querySelector('[data-combo="composer-model"]');
          if (nextBtn) mBtn.outerHTML = nextBtn.outerHTML;
        }
      }
    }
  } finally {
    state.modelsLoading = false;
    if (state.showCreateModal && state.openCombo === "create-model") {
      const listEl = document.getElementById("combo-list-region");
      if (listEl) listEl.innerHTML = renderComboListMarkup("create-model");
    }
  }
}

async function loadQuotaOverview({ refresh = false } = {}) {
  if (state.quotaLoading) return;
  state.quotaLoading = true;
  state.quotaError = "";
  if (state.showQuotaModal) render();
  try {
    const res = await apiFetch(`/api/ui/quota${refresh ? "?refresh=1" : ""}`);
    if (res.ok && Array.isArray(res.data?.engines)) {
      state.quotaData = res.data;
    } else {
      state.quotaError = res.data?.error || UI_COPY.session.quotaUnavailable || "Quota unavailable";
    }
  } catch (err) {
    state.quotaError = err?.message || UI_COPY.session.quotaUnavailable || "Quota unavailable";
  } finally {
    state.quotaLoading = false;
    if (state.showQuotaModal) {
      render();
    } else {
      patchRingWrapOnly();
    }
  }
}

function resolveCreateModalDefaults(explicitProjectPath = "") {
  const launchable = (state.engines || []).filter((e) => e.available);
  const isLaunchable = (eng) => Boolean(eng && launchable.some((e) => e.engine === eng));

  const prefEng = !isAllEnginesSelected() ? state.engineFilters[0] : "";
  if (prefEng && isLaunchable(prefEng)) {
    state.createEngine = prefEng;
  } else if (isLaunchable(state.activeDetail?.engine)) {
    state.createEngine = state.activeDetail.engine;
  } else if (!isLaunchable(state.createEngine)) {
    state.createEngine = launchable[0]?.engine || state.engines[0]?.engine || "codex";
  }

  const pickNonRoot = (list) =>
    (list || []).find((r) => {
      const clean = String(r || "").replace(/[\\/]+$/, "");
      return clean && !/^[a-zA-Z]:$/.test(clean) && clean !== "/";
    });

  const prefProj = !isAllProjectsSelected() ? state.projectFilters[0] : "";
  if (explicitProjectPath && explicitProjectPath !== "all" && explicitProjectPath !== "__ungrouped__") {
    state.createCwd = explicitProjectPath;
  } else if (prefProj && prefProj !== "all" && prefProj !== "__ungrouped__") {
    state.createCwd = prefProj;
  } else if (state.activeDetail?.projectPath || state.activeDetail?.cwd) {
    state.createCwd = state.activeDetail.projectPath || state.activeDetail.cwd;
  } else if (!state.createCwd) {
    const firstAllowedProj = (state.projects || []).find((p) => p.inAllowedRoots) || state.projects?.[0];
    state.createCwd = firstAllowedProj?.path || pickNonRoot(state.allowedRoots) || state.allowedRoots[0] || "";
  }
  syncCreateModelSelection(state.createEngine, { resetFromSaved: true });
}

function mergeDetailPreservingPrefix(prev, incoming) {
  if (!incoming) return prev || null;
  let merged = incoming;
  if (prev && prev.id === incoming.id) {
    const prevTurns = (Array.isArray(prev.timeline) ? prev.timeline : []).filter((t) => !t?._optimistic);
    const nextTurns = Array.isArray(incoming.timeline) ? incoming.timeline : [];
    const nextOldest = Number(incoming.oldestSeq || nextTurns[0]?.seq || 0);
    const prevOldest = Number(prevTurns[0]?.seq || prev.oldestSeq || 0);
    if (prevTurns.length > 0 && nextOldest > 1 && prevOldest > 0 && prevOldest < nextOldest) {
      const prefix = prevTurns.filter((t) => Number.isFinite(Number(t.seq)) && Number(t.seq) < nextOldest);
      if (prefix.length > 0) {
        const mergedTimeline = [...prefix, ...nextTurns];
        const effOldest = Number(prefix[0].seq);
        merged = {
          ...incoming,
          timeline: mergedTimeline,
          oldestSeq: effOldest,
          hasOlder: effOldest > 1,
          olderCount: Math.max(0, effOldest - 1),
        };
      }
    }
  }
  return reconcileOptimisticWithServer(merged.id, merged);
}

async function loadCockpitData({ initial = false, targetId = state.selectedId, keepExtra = false } = {}) {
  const bootSeq = ++cockpitBootSeq;
  const seq = ++listLoadSeq;
  const deviceAtStart = String(state.activeDeviceId || "");
  const targetSelectionAtStart = String(targetId || "");
  const params = buildSessionListQueryParams();
  let requestedInlineDetailId = "";
  if (initial && state.pendingRoute?.engine && state.pendingRoute?.sessionId) {
    requestedInlineDetailId = `${state.pendingRoute.engine}:${state.pendingRoute.sessionId}`;
  } else if (targetId) {
    requestedInlineDetailId = targetId;
  }
  if (requestedInlineDetailId) {
    params.set("detailId", requestedInlineDetailId);
    params.set("detailLimit", String(DEFAULT_DETAIL_LIMIT));
  } else if (initial && !isPhoneViewport()) {
    params.set("autoDetail", "1");
    params.set("detailLimit", String(DEFAULT_DETAIL_LIMIT));
  }

  const bootUrl = `/api/ui/bootstrap?${params.toString()}`;
  let boot = null;
  if (initial && typeof window !== "undefined" && window.__lmcpEarlyBoot) {
    const early = window.__lmcpEarlyBoot;
    window.__lmcpEarlyBoot = null;
    if (
      !isMobileContainerEnv() &&
      early.url === bootUrl &&
      Date.now() - Number(early.startedAt || 0) < 15000 &&
      early.promise
    ) {
      try {
        let timer = null;
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { early.controller?.abort?.(); } catch {}
            reject(new Error("Early boot timeout"));
          }, 8000);
        });
        const res = await Promise.race([early.promise, timeoutPromise]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        if (res.ok || res.status === 401) {
          const data = await res.json().catch(() => ({}));
          boot = { ok: res.ok && data?.ok !== false, status: res.status, data };
        }
      } catch {
        boot = null;
      }
    }
  }
  if (!boot) {
    try {
      boot = await apiFetch(bootUrl);
    } catch {
      return false;
    }
  }
  if (boot.status === 401) {
    const expired = await verifyAndHandleHub401(null, boot.data, toActiveDeviceUiUrl(bootUrl), "bootstrap_401");
    if (!expired && bootSeq === cockpitBootSeq && String(state.activeDeviceId || "") === deviceAtStart && isRemoteDeviceSelected()) {
      state.activeDeviceError = {
        code: String(boot.data?.code || "PEER_AUTH_FAILED"),
        message: String(boot.data?.error || ""),
      };
      const activePeerMeta = getActiveDeviceRecord();
      if (activePeerMeta) {
        state.serverName = activePeerMeta.alias || activePeerMeta.name || activePeerMeta.hostname || state.activeDeviceId;
      }
    }
    return false;
  }
  if (!boot.ok) {
    if (bootSeq === cockpitBootSeq && String(state.activeDeviceId || "") === deviceAtStart && isRemoteDeviceSelected()) {
      const errCode = String(boot.data?.code || "").trim() || (boot.status === 503 ? "PEER_OFFLINE" : "PEER_ERROR");
      if (errCode === "PEER_OFFLINE" || errCode === "PEER_RECONNECTING" || errCode === "PEER_NO_ENDPOINT") {
        const activeId = String(state.activeDeviceId || "").trim();
        state.peersDevices = (state.peersDevices || []).map((d) =>
          d.deviceId === activeId ? { ...d, online: false, status: "reconnecting" } : d
        );
      }
      state.activeDeviceError = {
        code: errCode,
        message: String(boot.data?.error || ""),
      };
      const activePeerMeta = getActiveDeviceRecord();
      if (activePeerMeta) {
        state.serverName = activePeerMeta.alias || activePeerMeta.name || activePeerMeta.hostname || state.activeDeviceId;
      }
    }
    return false;
  }
  if (bootSeq !== cockpitBootSeq || String(state.activeDeviceId || "") !== deviceAtStart) return false;
  if (typeof boot.data?.uiVersion === "string" && boot.data.uiVersion) {
    void checkUiVersionUpdate(boot.data.uiVersion);
  }

  state.authenticated = true;
  state.activeDeviceError = null;
  state.activePeerPermission = String(boot.data?.peerPermission || "").trim();
  if (!isRemoteDeviceSelected()) {
    const prevHostId = String(state.hostDeviceId || "").trim();
    const nextHostId = String(boot.data.deviceId || state.hostDeviceId || "").trim();
    state.hostDeviceId = nextHostId;
    if ((!state.activeDeviceId || (prevHostId && state.activeDeviceId === prevHostId)) && nextHostId) {
      state.activeDeviceId = nextHostId;
    }
    if (nextHostId && prevHostId && prevHostId !== nextHostId && Array.isArray(state.peersDevices)) {
      state.peersDevices = state.peersDevices.map((d) =>
        d.isSelf && d.deviceId === prevHostId ? { ...d, deviceId: nextHostId } : d
      );
    }
  } else {
    const activeId = String(state.activeDeviceId || "").trim();
    state.peersDevices = (state.peersDevices || []).map((d) =>
      d.deviceId === activeId
        ? {
            ...d,
            online: true,
            status: "online",
            ...(state.activePeerPermission === "readonly" ? { permission: "readonly" } : {}),
          }
        : d
    );
  }
  const activePeerMeta = getActiveDeviceRecord();
  state.serverName =
    (isRemoteDeviceSelected() && (activePeerMeta?.alias || activePeerMeta?.name)) ||
    boot.data.serverName ||
    "";
  if (boot.data.deviceId !== undefined) state.deviceId = boot.data.deviceId || state.activeDeviceId || "";
  state.connectionMode = boot.data.connectionMode || "tunnel";
  state.isLoopback = typeof boot.data.isLoopback === "boolean" ? boot.data.isLoopback : null;
  if (typeof boot.data.linkRoute === "string") {
    state.netStats.linkRoute = boot.data.linkRoute;
  }
  if (boot.data.language) {
    state.serverLanguage = boot.data.language;
    syncLanguage();
  }
  if (initial) {
    canonicalizeChatBaseUrl();
  }
  state.allowedRoots = boot.data.allowedRoots || [];
  state.capabilities = boot.data.capabilities || {};
  state.updateStatus = boot.data.updateStatus || null;
  if (boot.data.quota && Array.isArray(boot.data.quota.engines)) {
    state.quotaData = boot.data.quota;
  }
  state.engines = boot.data.engines || [];
  if (boot.data.modelsByEngine && typeof boot.data.modelsByEngine === "object") {
    state.modelsByEngine = boot.data.modelsByEngine;
  }
  const agCat = state.modelsByEngine?.antigravity;
  if (
    !state.modelsAutoRefreshed &&
    agCat &&
    (!Array.isArray(agCat.models) || agCat.models.length === 0 || Boolean(agCat.modelsIncomplete))
  ) {
    state.modelsAutoRefreshed = true;
    void refreshModelsCatalog({ refresh: false });
  }
  state.projects = boot.data.projects || [];
  if (Array.isArray(boot.data.rooms)) state.rooms = boot.data.rooms;
  if (Array.isArray(boot.data.botTemplates)) state.botTemplates = boot.data.botTemplates;
  if (Array.isArray(boot.data.pendingQuestions)) state.pendingQuestions = boot.data.pendingQuestions;
  if (boot.data.pendingQuestionCount !== undefined) {
    state.pendingQuestionCount = Number(boot.data.pendingQuestionCount || 0);
  }
  if (boot.data.globalPolicy) state.globalPolicy = boot.data.globalPolicy;
  if (initial && state.mobileTab === "automation") {
    void loadAllRoomTriggersForAutomation();
  }
  if (seq === listLoadSeq || state.sessions.length === 0) {
    state.stats = boot.data.stats || null;
    state.hasMore = Boolean(boot.data.hasMore);
    state.nextOffset = Number(boot.data.nextOffset ?? (boot.data.sessions || []).length);

    const incoming = boot.data.sessions || [];
    state.sessions = keepExtra && state.sessions.length > incoming.length
      ? mergeSessionRecords(state.sessions, incoming, { prepend: true })
      : incoming;
  }

  if (!state.createCwd || !state.createEngine) {
    resolveCreateModalDefaults();
  }

  const userChangedSelectionInFlight = Boolean(state.selectedId && state.selectedId !== targetSelectionAtStart);
  let effectiveTargetId = userChangedSelectionInFlight ? state.selectedId : targetId;
  let coldDeepLinkTarget = null;
  if (initial && state.pendingRoute && !userChangedSelectionInFlight) {
    const routeRef = state.pendingRoute;
    state.pendingRoute = null;
    coldDeepLinkTarget = resolveColdDeepLinkTarget({
      route: routeRef,
      sessions: state.sessions,
      initialDetail: boot.data?.initialDetail || null,
      canReply: Boolean(state.capabilities?.agents),
      untitledLabel: UI_COPY.session.untitled,
    });
    if (coldDeepLinkTarget) {
      effectiveTargetId = coldDeepLinkTarget.targetId;
      state.selectedId = effectiveTargetId;
      state.mobileDetailOpen = true;
      syncSessionUrl(coldDeepLinkTarget.urlSession, { replace: true });
    }
  } else if (initial && state.pendingRoute && userChangedSelectionInFlight) {
    state.pendingRoute = null;
  }

  if (initial && !effectiveTargetId && isPhoneViewport()) {
    state.rightPanelOpen = false;
  }

  if (initial && !effectiveTargetId && !isPhoneViewport()) {
    const visible = getFilteredSessions();
    if (visible.length > 0) {
      effectiveTargetId = visible[0].id;
      state.selectedId = effectiveTargetId;
      syncSessionUrl(visible[0], { replace: true });
    } else if (isTabletViewport()) {
      state.tabletDrawerOpen = true;
    }
  }

  if (effectiveTargetId) {
    const savedAnchor = getSessionReadingAnchor(effectiveTargetId);
    state.stickyBottom = savedAnchor ? savedAnchor.stickyBottom !== false : true;
    const inlined = coldDeepLinkTarget?.initialDetail || boot.data?.initialDetail || null;
    if (inlined && inlined.id === effectiveTargetId) {
      const prev =
        state.activeDetail?.id === effectiveTargetId
          ? state.activeDetail
          : getDetailCache(effectiveTargetId)?.session || null;
      const merged = mergeDetailPreservingPrefix(prev, inlined);
      putDetailCache(effectiveTargetId, { session: merged });
      if (state.selectedId === effectiveTargetId) {
        state.activeDetail = merged;
      }
      clearColdDeepLinkRetry();
    } else {
      if (coldDeepLinkTarget && (!state.activeDetail || state.activeDetail.id !== effectiveTargetId)) {
        state.activeDetail = getDetailCache(effectiveTargetId)?.session || coldDeepLinkTarget.seedSession;
      }
      await fetchSessionDetail(effectiveTargetId, {
        silent: keepExtra,
        preserveDeepLinkSeed: Boolean(coldDeepLinkTarget),
      });
      if (state.selectedId === effectiveTargetId && state.activeDetail?._coldDeepLinkPending) {
        scheduleColdDeepLinkRetry(effectiveTargetId);
      }
    }
  }
  schedulePersistBootSnapshot();
  return true;
}

const COLD_DEEPLINK_RETRY_DELAYS_MS = [400, 800, 1200, 1800, 2500, 3500];
let coldDeepLinkRetryTimer = null;
let coldDeepLinkRetryTargetId = "";
let coldDeepLinkRetryAttempt = 0;

function clearColdDeepLinkRetry() {
  if (coldDeepLinkRetryTimer) {
    clearTimeout(coldDeepLinkRetryTimer);
    coldDeepLinkRetryTimer = null;
  }
  coldDeepLinkRetryTargetId = "";
  coldDeepLinkRetryAttempt = 0;
}

function scheduleColdDeepLinkRetry(targetId) {
  if (!targetId) return;
  if (coldDeepLinkRetryTargetId !== targetId) {
    clearColdDeepLinkRetry();
    coldDeepLinkRetryTargetId = targetId;
  }
  if (coldDeepLinkRetryTimer) return;
  if (coldDeepLinkRetryAttempt >= COLD_DEEPLINK_RETRY_DELAYS_MS.length) return;
  const delayMs = COLD_DEEPLINK_RETRY_DELAYS_MS[coldDeepLinkRetryAttempt++];
  coldDeepLinkRetryTimer = setTimeout(async () => {
    coldDeepLinkRetryTimer = null;
    if (
      !state.authenticated ||
      state.selectedId !== targetId ||
      !state.activeDetail ||
      state.activeDetail.id !== targetId ||
      !state.activeDetail._coldDeepLinkPending
    ) {
      clearColdDeepLinkRetry();
      return;
    }
    const res = await fetchSessionDetail(targetId, {
      silent: true,
      forceFresh: true,
      preserveDeepLinkSeed: true,
    });
    if (res?.session && state.selectedId === targetId) {
      clearColdDeepLinkRetry();
      patchLiveRegions({ timelineChanged: true });
      void refreshSessionsSlice({ background: true });
      return;
    }
    if (state.selectedId === targetId && state.activeDetail?._coldDeepLinkPending) {
      scheduleColdDeepLinkRetry(targetId);
    }
  }, delayMs);
}

let listFreezeFlushTimer = null;

function isLeftListAutoFrozen() {
  if (state.editingSessionId || state.renamingSession || state.sessionMenuId) return true;
  if (state.openCombo === "engine" || state.openCombo === "project") return true;
  if (state.listPointerDown || state.listTouchActive || state.listHovering) return true;
  const now = Date.now();
  if (now < state.listScrollFrozenUntil || now < state.listTouchFrozenUntil) return true;
  try {
    const pane = typeof document !== "undefined" ? document.querySelector(".session-pane") : null;
    if (pane && pane.matches(":hover")) return true;
  } catch {}
  return false;
}

function isLeftListRefreshFrozen() {
  return Boolean(state.listRefreshPaused || isLeftListAutoFrozen());
}

function resetProjectOrderAnchor() {
  state.anchoredProjectOrder = [];
}

function anchorOrderedProjectGroups(rawGroups) {
  const list = Array.isArray(rawGroups) ? rawGroups : [];
  if (list.length === 0) return list;
  if (!Array.isArray(state.anchoredProjectOrder) || state.anchoredProjectOrder.length === 0) {
    state.anchoredProjectOrder = list.map((g) => g.key);
    return list;
  }
  const byKey = new Map(list.map((g) => [g.key, g]));
  const ordered = [];
  const seen = new Set();
  for (const key of state.anchoredProjectOrder) {
    const g = byKey.get(key);
    if (g && !seen.has(key)) {
      seen.add(key);
      ordered.push(g);
    }
  }
  for (const g of list) {
    if (!seen.has(g.key)) {
      seen.add(g.key);
      state.anchoredProjectOrder.push(g.key);
      ordered.push(g);
    }
  }
  return ordered;
}

function patchListPauseButtonOnly() {
  const btn = document.getElementById("list-pause-btn");
  if (!btn) return;
  const paused = Boolean(state.listRefreshPaused);
  const tip = paused ? UI_COPY.session.resumeRefresh || "Resume refresh" : UI_COPY.session.pauseRefresh || "Pause refresh";
  btn.classList.toggle("is-active", paused);
  btn.title = tip;
  btn.setAttribute("aria-label", tip);
  btn.innerHTML = paused ? ICONS.play : ICONS.pause;
}

function flushPendingListUpdates({ force = false } = {}) {
  if (!force && isLeftListRefreshFrozen()) {
    const remain = Math.max(state.listScrollFrozenUntil - Date.now(), state.listTouchFrozenUntil - Date.now());
    if (remain > 0) {
      scheduleDeferredListFlush(Math.max(80, remain + 20));
    }
    return false;
  }
  const snap = state.pendingListSnapshot;
  const hadPending = Boolean(state.pendingListPatch || snap);
  if (snap) {
    state.pendingListSnapshot = null;
    state.sessions = snap.sessions;
    if (Array.isArray(snap.projects)) state.projects = snap.projects;
    if (snap.stats) state.stats = snap.stats;
    state.hasMore = snap.hasMore;
    state.nextOffset = snap.nextOffset;
  }
  if (hadPending) {
    state.pendingListPatch = false;
    patchSessionListOnly({ force: true });
    return true;
  }
  return false;
}

function scheduleDeferredListFlush(delayMs = 150) {
  clearTimeout(listFreezeFlushTimer);
  listFreezeFlushTimer = setTimeout(() => {
    flushPendingListUpdates();
  }, delayMs);
}

function patchLoadingBarsOnly() {
  const listBusy = Boolean(state.listLoading || state.listFetching || state.loadingMore || state.loadingProjectKey);
  const sessPane = document.querySelector(".session-pane");
  if (sessPane) {
    sessPane.classList.toggle("is-top-loading", listBusy);
  }
  const detailBusy = Boolean(state.loadingDetailFor || state.loadingOlderFor);
  const detailPane = document.getElementById("detail-pane-region");
  if (detailPane) {
    detailPane.classList.toggle("is-top-loading", detailBusy);
  }
}

async function refreshSessionsSlice({ skipPatch = false, background = false } = {}) {
  const seq = ++listLoadSeq;
  const hasAny = state.sessions.length > 0;
  let skelTimer = null;
  if (!background) {
    state.listFetching = true;
    patchLoadingBarsOnly();
  }
  if (!hasAny) {
    skelTimer = setTimeout(() => {
      if (seq === listLoadSeq && state.sessions.length === 0) {
        state.listLoading = true;
        patchSessionListOnly({ force: true });
      }
    }, 80);
  }
  try {
    const params = buildSessionListQueryParams();
    const queryStr = params.toString();
    const fetchOpts =
      background && lastSessionsListEtag && queryStr === lastSessionsListQuery
        ? { headers: { "If-None-Match": lastSessionsListEtag } }
        : {};
    const res = await apiFetch(`/api/ui/sessions?${queryStr}`, fetchOpts);
    if (!res.ok || seq !== listLoadSeq) return;
    if (res.notModified) {
      state.listLoading = false;
      state.listFetching = false;
      return;
    }
    lastSessionsListQuery = queryStr;
    if (res.etag) lastSessionsListEtag = res.etag;
    state.listLoading = false;
    state.listFetching = false;
    let metaChanged = false;
    if (res.data?.capabilities && typeof res.data.capabilities === "object") {
      const prevAgents = Boolean(state.capabilities?.agents);
      const nextAgents = Boolean(res.data.capabilities.agents);
      state.capabilities = res.data.capabilities;
      if (prevAgents !== nextAgents) metaChanged = true;
    }
    if (!isRemoteDeviceSelected() && typeof res.data?.serverName === "string" && res.data.serverName) {
      if (state.serverName !== res.data.serverName) {
        state.serverName = res.data.serverName;
        metaChanged = true;
      }
    }
    const incoming = {
      sessions: res.data.sessions || [],
      projects: Array.isArray(res.data.projects) ? res.data.projects : null,
      stats: res.data.stats || null,
      hasMore: Boolean(res.data.hasMore),
      nextOffset: Number(res.data.nextOffset ?? (res.data.sessions || []).length),
    };
    if (background && isLeftListRefreshFrozen()) {
      state.pendingListSnapshot = incoming;
      state.pendingListPatch = true;
      if (metaChanged) {
        patchShellRegionsAfterSWR({ syncHeaderMeta: true, timelineChanged: false, forceList: false });
      }
      return;
    }
    state.pendingListSnapshot = null;
    state.sessions = incoming.sessions;
    if (incoming.projects) state.projects = incoming.projects;
    if (incoming.stats) state.stats = incoming.stats;
    state.hasMore = incoming.hasMore;
    state.nextOffset = incoming.nextOffset;
    if (metaChanged) {
      patchShellRegionsAfterSWR({ syncHeaderMeta: true, timelineChanged: false, forceList: !skipPatch && !background });
    } else if (!skipPatch) {
      patchSessionListOnly({ force: !background });
    }
    if (!background) scheduleWarmTopVisibleSession();
    schedulePersistBootSnapshot();
  } finally {
    clearTimeout(skelTimer);
    if (seq === listLoadSeq) {
      state.listLoading = false;
      state.listFetching = false;
      patchLoadingBarsOnly();
    }
  }
}

function scheduleWarmTopVisibleSession() {
  clearTimeout(warmTopSessionTimer);
  warmTopSessionTimer = setTimeout(() => {
    warmTopSessionTimer = null;
    if (activeForegroundDetailFetch || state.batchMode) return;
    const candidate = (state.sessions || []).find(
      (s) => s?.id && s.id !== state.selectedId && !getDetailCache(s.id)?.session
    );
    if (candidate?.id) {
      void prefetchSessionDetail(candidate.id);
    }
  }, 350);
}

async function loadMoreRecentSessions() {
  if (state.loadingMore || !state.hasMore) return;
  state.loadingMore = true;
  patchSessionListOnly({ force: true });
  try {
    const params = buildSessionListQueryParams({ offset: state.nextOffset, limit: 20 });
    const res = await apiFetch(`/api/ui/sessions?${params.toString()}`);
    if (res.ok) {
      const more = res.data.sessions || [];
      state.sessions = mergeSessionRecords(state.sessions, more);
      state.hasMore = Boolean(res.data.hasMore);
      state.nextOffset = Number(res.data.nextOffset ?? state.sessions.length);
      if (res.data.stats) state.stats = res.data.stats;
    }
  } finally {
    state.loadingMore = false;
    patchSessionListOnly({ force: true });
  }
}

async function loadMoreProjectSessions(projectKey, pageSize = 15) {
  if (!projectKey || state.loadingProjectKey === projectKey) return;
  const loadedInProj = state.sessions.filter((s) => (s.projectKey || "__ungrouped__") === projectKey);
  state.loadingProjectKey = projectKey;
  patchSessionListOnly({ force: true });
  try {
    const params = buildSessionListQueryParams({
      offset: loadedInProj.length,
      limit: pageSize,
      projectOverride: projectKey,
    });
    const res = await apiFetch(`/api/ui/sessions?${params.toString()}`);
    if (res.ok) {
      const more = res.data.sessions || [];
      state.sessions = mergeSessionRecords(state.sessions, more);
      const grp = state.stats?.projectGroups?.find((g) => g.key === projectKey);
      if (grp) {
        const nextCount = state.sessions.filter((s) => (s.projectKey || "__ungrouped__") === projectKey).length;
        grp.loadedCount = nextCount;
        grp.hasMore = nextCount < grp.totalCount;
      }
    }
  } finally {
    state.loadingProjectKey = "";
    patchSessionListOnly({ force: true });
  }
}

function abortOlderLoad() {
  if (olderAbort) {
    try { olderAbort.abort(); } catch {}
    olderAbort = null;
  }
  state.loadingOlderFor = "";
  state.olderErrorFor = "";
  state.olderErrorMsg = "";
}

async function fetchSessionDetail(sessionId, opts = {}) {
  const silent = typeof opts === "object" ? Boolean(opts.silent) : false;
  const forceFresh = typeof opts === "object" ? Boolean(opts.forceFresh) : false;
  const limit = typeof opts === "object" && opts.limit > 0 ? opts.limit : DEFAULT_DETAIL_LIMIT;
  if (!sessionId) return { unchanged: false };

  // Never let a silent background poll abort an active user-initiated foreground session load.
  if (silent && !forceFresh && activeForegroundDetailFetch && activeForegroundDetailFetch.sessionId === sessionId) {
    return { aborted: true, coalesced: true };
  }

  const seq = ++detailLoadSeq;
  if (!silent) {
    activeForegroundDetailFetch = { sessionId, seq };
  }
  const clearForegroundMarker = () => {
    if (activeForegroundDetailFetch && activeForegroundDetailFetch.seq === seq) {
      activeForegroundDetailFetch = null;
    }
  };

  const inflightPrefetchPromise = !forceFresh ? inflightPrefetchPromises.get(sessionId) : null;
  if (inflightPrefetchPromise) {
    if (detailAbort) {
      try { detailAbort.abort(); } catch {}
      detailAbort = null;
    }
    if (!silent && !getDetailCache(sessionId)?.session) {
      state.loadingDetailFor = sessionId;
      patchLoadingBarsOnly();
    }
    try {
      const prefetchedSession = await inflightPrefetchPromise;
      if (seq === detailLoadSeq && prefetchedSession && state.selectedId === sessionId) {
        if (state.loadingDetailFor === sessionId) state.loadingDetailFor = "";
        if (state.showDetailSkeleton === sessionId) state.showDetailSkeleton = "";
        patchLoadingBarsOnly();
        const prev = state.activeDetail?.id === sessionId ? state.activeDetail : null;
        const merged = mergeDetailPreservingPrefix(prev, prefetchedSession);
        putDetailCache(sessionId, { session: merged });
        state.activeDetail = merged;
        clearForegroundMarker();
        return { unchanged: false, session: merged };
      }
    } catch {}
  }

  if (detailAbort) {
    try { detailAbort.abort(); } catch {}
  }
  clearTimeout(detailSkeletonTimer);
  const ctl = new AbortController();
  detailAbort = ctl;

  const cachedEntry = getDetailCache(sessionId);
  const cachedIsSnapshotOnly = Boolean(cachedEntry?.session?._snapshotHydrated);
  const knownVersion =
    forceFresh || cachedIsSnapshotOnly
      ? ""
      : (state.activeDetail?.id === sessionId && !state.activeDetail?._snapshotHydrated
          ? state.activeDetail.version
          : "") ||
        cachedEntry?.session?.version ||
        "";

  if (!silent && !cachedEntry?.session) {
    state.loadingDetailFor = sessionId;
    if (isPhoneViewport() || isTabletViewport()) {
      state.showDetailSkeleton = sessionId;
      const tl = document.getElementById("timeline-region");
      if (tl && state.activeDetail?.id === sessionId && !(state.activeDetail.timeline || []).length) {
        tl.innerHTML = renderTimelineSkeletonMarkup();
      }
    } else {
      detailSkeletonTimer = setTimeout(() => {
        if (state.selectedId === sessionId && state.loadingDetailFor === sessionId && !ctl.signal.aborted) {
          state.showDetailSkeleton = sessionId;
          const tl = document.getElementById("timeline-region");
          if (tl && state.activeDetail?.id === sessionId && !(state.activeDetail.timeline || []).length) {
            tl.innerHTML = renderTimelineSkeletonMarkup();
          }
        }
      }, 80);
    }
    patchLoadingBarsOnly();
  }

  try {
    const qs = new URLSearchParams({ detail: sessionId, limit: String(limit) });
    if (knownVersion) qs.set("version", knownVersion);
    const wantRawSegment = Boolean(
      (typeof opts === "object" && opts.rawSegment) || state.rawSegmentViewBySession.has(sessionId)
    );
    if (wantRawSegment) qs.set("rawSegment", "1");
    const fetchOpts = {
      signal: ctl.signal,
      ...(knownVersion && !wantRawSegment ? { headers: { "If-None-Match": `"${knownVersion}"` } } : {}),
    };
    const detail = await apiFetch(`/api/ui/sessions?${qs.toString()}`, fetchOpts);
    if (ctl.signal.aborted || seq !== detailLoadSeq) return { aborted: true };
    clearTimeout(detailSkeletonTimer);
    if (state.loadingDetailFor === sessionId) state.loadingDetailFor = "";
    if (state.showDetailSkeleton === sessionId) state.showDetailSkeleton = "";
    patchLoadingBarsOnly();

    if (detail.ok && (detail.notModified || detail.data?.unchanged)) {
      const tl = document.getElementById("timeline-region");
      if (tl && state.selectedId === sessionId && tl.querySelector(".skel-timeline") && state.activeDetail) {
        patchTimelineIncremental(tl, state.activeDetail, { forceTimeline: true });
      }
      return { unchanged: true };
    }
    if (detail.ok && detail.data.session) {
      const prev =
        state.activeDetail?.id === sessionId ? state.activeDetail : cachedEntry?.session || null;
      const merged = mergeDetailPreservingPrefix(prev, detail.data.session);
      putDetailCache(sessionId, { session: merged });
      if (state.selectedId === sessionId) {
        state.activeDetail = merged;
        clearColdDeepLinkRetry();
      }
      schedulePersistBootSnapshot();
      return { unchanged: false, session: merged };
    }
    const preserveDeepLinkSeed = Boolean(
      (typeof opts === "object" && opts.preserveDeepLinkSeed) ||
        (state.activeDetail?.id === sessionId && state.activeDetail?._coldDeepLinkPending)
    );
    if (detail.status === 404 && !preserveDeepLinkSeed && !state.sessions.some((s) => s.id === sessionId) && state.selectedId === sessionId) {
      state.activeDetail = null;
    }
    return { unchanged: false };
  } catch (err) {
    clearTimeout(detailSkeletonTimer);
    if (state.loadingDetailFor === sessionId) state.loadingDetailFor = "";
    if (state.showDetailSkeleton === sessionId) state.showDetailSkeleton = "";
    patchLoadingBarsOnly();
    if (err?.name === "AbortError") return { aborted: true };
    return { unchanged: false };
  } finally {
    clearForegroundMarker();
  }
}

async function prefetchSessionDetail(sessionId) {
  if (!sessionId || getDetailCache(sessionId)?.session || inflightPrefetch.has(sessionId)) {
    return getDetailCache(sessionId)?.session || null;
  }
  const lastTry = prefetchCooldown.get(sessionId) || 0;
  if (Date.now() - lastTry < 10_000) return null;
  if (activePrefetchCtl && activePrefetchId !== sessionId) {
    try { activePrefetchCtl.abort(); } catch {}
  }
  const ctl = new AbortController();
  activePrefetchCtl = ctl;
  activePrefetchId = sessionId;
  inflightPrefetch.add(sessionId);
  prefetchCooldown.set(sessionId, Date.now());
  const promise = (async () => {
    try {
      const res = await apiFetch(
        `/api/ui/sessions?detail=${encodeURIComponent(sessionId)}&limit=${DEFAULT_DETAIL_LIMIT}&prefetch=1`,
        {
          signal: ctl.signal,
        }
      );
      if (res.ok && res.data?.session && !getDetailCache(sessionId)?.session) {
        putDetailCache(sessionId, { session: res.data.session });
        return res.data.session;
      }
      return res.ok ? res.data?.session || null : null;
    } catch {
      return null;
    } finally {
      inflightPrefetch.delete(sessionId);
      inflightPrefetchPromises.delete(sessionId);
      if (activePrefetchCtl === ctl) {
        activePrefetchCtl = null;
        activePrefetchId = "";
      }
    }
  })();
  inflightPrefetchPromises.set(sessionId, promise);
  return promise;
}

async function loadOlderTurns(sessionId, { manual = false } = {}) {
  const detail = state.activeDetail;
  if (!detail || detail.id !== sessionId) return;
  if (!detail.hasOlder || Number(detail.oldestSeq || 1) <= 1) return;
  if (state.loadingOlderFor === sessionId) return;

  if (olderAbort) {
    try { olderAbort.abort(); } catch {}
  }
  const ctl = new AbortController();
  olderAbort = ctl;
  const timeoutId = setTimeout(() => {
    try { ctl.abort(new Error("timeout")); } catch {}
  }, 12_000);

  state.loadingOlderFor = sessionId;
  state.olderErrorFor = "";
  state.olderErrorMsg = "";
  state.pagedSessions.add(sessionId);
  state.lastOlderLoadAt = Date.now();
  patchTimelineHistoryBar();

  try {
    const beforeSeq = Number(detail.oldestSeq || 1);
    const qs = new URLSearchParams({
      detail: sessionId,
      before: String(beforeSeq),
      limit: String(DEFAULT_DETAIL_LIMIT),
    });
    const res = await apiFetch(`/api/ui/sessions?${qs.toString()}`, { signal: ctl.signal });
    if (ctl.signal.aborted || state.selectedId !== sessionId || state.activeDetail?.id !== sessionId) {
      return;
    }
    if (!res.ok || !res.data?.session) {
      throw new Error(res.data?.error || UI_COPY.session.retryOlderTurns || "Failed");
    }
    const incoming = res.data.session;
    const rawOlder = Array.isArray(incoming.timeline) ? incoming.timeline : [];
    const existingSeqs = new Set(
      (state.activeDetail.timeline || [])
        .map((t) => Number(t.seq))
        .filter((n) => Number.isFinite(n))
    );
    const uniqueOlder = rawOlder.filter((t) => {
      const sq = Number(t.seq);
      return !Number.isFinite(sq) || !existingSeqs.has(sq);
    });

    const nextOldest = Number(incoming.oldestSeq ?? uniqueOlder[0]?.seq ?? 1);
    const nextHasOlder = Boolean(incoming.hasOlder && nextOldest > 1 && uniqueOlder.length > 0);
    const nextOlderCount = nextHasOlder ? Math.max(0, Number(incoming.olderCount ?? nextOldest - 1)) : 0;

    state.activeDetail = {
      ...state.activeDetail,
      timeline: [...uniqueOlder, ...(state.activeDetail.timeline || [])],
      oldestSeq: nextOldest,
      hasOlder: nextHasOlder,
      hasMore: nextHasOlder,
      olderCount: nextOlderCount,
      partialTail: Boolean(incoming.partialTail),
      totalTurns: Number(incoming.totalTurns || state.activeDetail.totalTurns || 0),
    };
    putDetailCache(sessionId, { session: state.activeDetail });

    const tl = document.getElementById("timeline-region");
    const bar = document.getElementById("timeline-history-bar");
    if (tl && bar) {
      const prevHeight = tl.scrollHeight;
      const prevTop = tl.scrollTop;
      if (uniqueOlder.length > 0) {
        const olderHtml = uniqueOlder
          .map((item, idx) => renderSingleTimelineItemMarkup(sessionId, item, idx))
          .join("");
        bar.insertAdjacentHTML("afterend", olderHtml);
      }
      state.loadingOlderFor = "";
      patchTimelineHistoryBar();
      const inner = tl.querySelector(".timeline-inner");
      if (inner) inner.dataset.oldestSeq = String(nextOldest);
      tl.dataset.renderedSig = computeTimelineSignature(state.activeDetail);
      tl.dataset.turnsSig = computeTurnsSignature(state.activeDetail);
      const delta = tl.scrollHeight - prevHeight;
      const nextTop = manual && delta > 0 ? Math.max(0, prevTop + delta - 12) : prevTop + Math.max(0, delta);
      tl.scrollTop = nextTop;
      if (typeof tl.__setLastTop === "function") tl.__setLastTop(nextTop);
      const savedAnchor = captureTimelineReadingAnchor(tl, { stickyBottom: state.stickyBottom });
      persistSessionReadingAnchor(sessionId, savedAnchor);
    }
  } catch (err) {
    if (ctl.signal.aborted && err?.message !== "timeout") return;
    if (state.selectedId === sessionId) {
      state.olderErrorFor = sessionId;
      state.olderErrorMsg = err?.message || UI_COPY.session.retryOlderTurns || "Failed";
    }
  } finally {
    clearTimeout(timeoutId);
    if (olderAbort === ctl) olderAbort = null;
    if (state.loadingOlderFor === sessionId) {
      state.loadingOlderFor = "";
    }
    if (state.selectedId === sessionId) {
      patchTimelineHistoryBar();
    }
  }
}

async function fetchStepDetail(sessionId, stepId, { force = false } = {}) {
  if (!sessionId || !stepId) return;
  const cacheKey = `${sessionId}::${stepId}`;
  const cur = state.stepDetailCache.get(cacheKey);
  if (!force && (cur?.loading || cur?.data)) return;
  state.stepDetailCache.set(cacheKey, { loading: true, error: "", data: null });
  patchLiveRegions({ timelineChanged: true, preserveScroll: true });
  const res = await apiFetch(
    `/api/ui/sessions?detail=${encodeURIComponent(sessionId)}&step=${encodeURIComponent(stepId)}`
  );
  if (res.ok && res.data?.step) {
    state.stepDetailCache.set(cacheKey, { loading: false, error: "", data: res.data.step });
  } else {
    state.stepDetailCache.set(cacheKey, {
      loading: false,
      error: res.data?.error || UI_COPY.session.detailLoadFailed || "Failed to load",
      data: null,
    });
  }
  patchLiveRegions({ timelineChanged: true, preserveScroll: true });
}

function escapeAttrSelectorValue(val) {
  const str = String(val || "");
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(str);
  }
  return str.replace(/["\\]/g, "\\$&");
}

function patchDetailPaneOnly({ skipHistorySync = false } = {}) {
  const detailPane = document.getElementById("detail-pane-region");
  if (!detailPane) {
    render({ skipHistorySync });
    return;
  }
  const shell = document.getElementById("cockpit-shell") || document.querySelector(".cockpit-shell");
  if (shell) {
    shell.classList.toggle("is-mobile-detail", Boolean(state.mobileDetailOpen));
    shell.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  }
  const bodyEl = document.getElementById("cockpit-body") || document.querySelector(".cockpit-body");
  if (bodyEl) {
    bodyEl.classList.toggle("mobile-detail-open", Boolean(state.mobileDetailOpen));
    bodyEl.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  }
  patchMobileActiveReturnSlot();
  const listEl = document.getElementById("session-list-region");
  if (listEl) {
    for (const item of listEl.querySelectorAll(".session-item.is-selected")) {
      if (item.dataset.id !== state.selectedId) item.classList.remove("is-selected");
    }
    if (state.selectedId) {
      const targetBtn = listEl.querySelector(`.session-item[data-id="${escapeAttrSelectorValue(state.selectedId)}"]`);
      if (targetBtn) targetBtn.classList.add("is-selected");
    }
  }
  const existingTimeline = document.getElementById("timeline-region");
  const existingInner = existingTimeline?.querySelector(".timeline-inner");
  const sameRenderedDetail = Boolean(
    state.activeDetail &&
      !state.showDetailSkeleton &&
      existingTimeline &&
      existingInner?.dataset.sessionId === state.activeDetail.id &&
      existingTimeline.dataset.renderedSig === computeTimelineSignature(state.activeDetail)
  );
  if (!sameRenderedDetail) {
    detailPane.innerHTML = renderDetailPaneMarkup();
    patchLoadingBarsOnly();
    const composerEl = document.getElementById("composer-input");
    if (composerEl) autoResizeComposer(composerEl);
    bindTimelineScrollTracker();
    const timeline = document.getElementById("timeline-region");
    if (timeline && state.activeDetail) {
      const savedAnchor = getSessionReadingAnchor(state.activeDetail.id);
      if (state.drawerTimelineLock && state.drawerTimelineLock.sessionId === state.activeDetail.id) {
        restoreTimelineToSnapshot(timeline, state.drawerTimelineLock, { forceAnchor: true });
      } else if (!state.stickyBottom && savedAnchor) {
        restoreTimelineToSnapshot(timeline, savedAnchor, { forceAnchor: false });
      } else {
        scheduleStickyBottomSettle({ persist: false, smooth: false, settleDelayMs: 180 });
      }
      updateScrollBottomPill();
    }
  } else {
    patchLoadingBarsOnly();
  }
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

async function selectSessionById(id) {
  if (!id) return;
  clearColdDeepLinkRetry();
  cancelStickyBottomSettle();
  const prevSelectedId = state.selectedId;
  const isFirstOrDifferentSession = Boolean(!prevSelectedId || prevSelectedId !== id || !state.openedSessions.has(id));
  const listEl = document.getElementById("session-list-region");
  if (listEl && !state.mobileDetailOpen && isElementLaidOut(listEl)) {
    state.sessionListScrollTop = listEl.scrollTop || 0;
  }
  if (prevSelectedId && prevSelectedId !== id) {
    if (state.sending && state.sendingSessionId && state.sendingSessionId !== id) {
      state.sending = false;
      state.sendingSessionId = "";
    }
    if (detailAbort) {
      try { detailAbort.abort(); } catch {}
      detailAbort = null;
    }
    captureAndPersistActiveTimelineAnchor();
    persistActiveRightTabScroll();
    state.drawerTimelineLock = null;
  }
  abortOlderLoad();
  clearTimeout(detailSkeletonTimer);
  clearTimeout(postSendFallbackTimer);
  subagentReqSeq += 1;
  if (subagentAbort) {
    try { subagentAbort.abort(); } catch {}
    subagentAbort = null;
  }
  state.subagentSelectedId = "";
  state.subagentDetail = null;
  state.subagentLoading = false;
  state.subagentError = "";
  state.subagentDraft = "";
  state.subagentSending = false;
  state.loadingDetailFor = "";
  state.showDetailSkeleton = "";

  state.selectedId = id;
  if (!state._keepingReturnToRoom) {
    state.returnToRoomId = "";
  }
  state._keepingReturnToRoom = false;
  state.activeRoomId = "";
  state.activeRoomDetail = null;
  state.roomMasterMenuOpen = false;
  state.roomMentionOpen = false;
  state.openedSessions.add(id);
  state.hasUnreadBelow = false;
  state.tabletDrawerOpen = false;
  state.openCombo = "";
  state.mobileTopMenuOpen = false;
  state.rttPopoverOpen = false;
  state.rttPopoverOrigin = "";
  state.mobileDetailOpen = true;
  if (state.authenticated) {
    syncLiveSubscription();
  }

  const savedAnchor = isFirstOrDifferentSession ? null : getSessionReadingAnchor(id);
  if (isFirstOrDifferentSession) {
    state.stickyBottom = true;
    persistSessionReadingAnchor(id, { stickyBottom: true, scrollTop: 0, anchorKey: "", anchorOffset: 0 });
  }
  const cached = getDetailCache(id);
  if (cached?.session) {
    state.activeDetail = reconcileOptimisticWithServer(id, cached.session);
    state.stickyBottom = isFirstOrDifferentSession
      ? true
      : savedAnchor
      ? savedAnchor.stickyBottom !== false
      : cached.stickyBottom !== false;
    syncSessionUrl(state.activeDetail);
    patchDetailPaneOnly();
    if (state.rightPanelOpen) void syncRightPanelForSession();
    const res = await fetchSessionDetail(id, { silent: true });
    if (!res?.unchanged && !res?.aborted && state.selectedId === id) {
      patchLiveRegions({ timelineChanged: true });
      if (state.activeDetail) syncSessionUrl(state.activeDetail, { replace: true });
    }
    return;
  }

  state.stickyBottom = isFirstOrDifferentSession ? true : savedAnchor ? savedAnchor.stickyBottom !== false : true;
  const summaryMatch = state.sessions.find((s) => s.id === id);
  const optimisticSeed = summaryMatch || {
    id,
    engine: id.includes(":") ? id.split(":")[0] : "",
    title: UI_COPY.session.untitled,
    status: "ready",
    canReply: Boolean(state.capabilities?.agents),
  };
  syncSessionUrl(optimisticSeed);
  state.loadingDetailFor = id;
  state.showDetailSkeleton =
    (isPhoneViewport() || isTabletViewport()) && !inflightPrefetchPromises.has(id) ? id : "";
  if (!state.activeDetail || state.activeDetail.id !== id || (state.activeDetail.timeline || []).length === 0) {
    state.activeDetail = reconcileOptimisticWithServer(id, {
      ...optimisticSeed,
      timeline: state.activeDetail?.id === id ? state.activeDetail.timeline || [] : [],
    });
  }
  patchDetailPaneOnly();

  const res = await fetchSessionDetail(id);
  if (state.selectedId !== id) return;
  if (res?.aborted) {
    const tl = document.getElementById("timeline-region");
    if (tl && tl.querySelector(".skel-timeline") && state.loadingDetailFor !== id) {
      state.showDetailSkeleton = "";
      patchDetailPaneOnly();
    }
    return;
  }
  if (state.loadingDetailFor === id) state.loadingDetailFor = "";
  if (state.showDetailSkeleton === id) state.showDetailSkeleton = "";
  if (state.activeDetail) syncSessionUrl(state.activeDetail, { replace: true });
  patchDetailPaneOnly();
  if (state.rightPanelOpen) {
    void syncRightPanelForSession();
  }
}

async function openToolFileInRightPanel(filePath) {
  if (!filePath) return;
  const overlayMode = isDrawerRightViewport();
  const inlineSnap = !state.rightPanelOpen ? captureTimelineLockSnapshot({ force: true, persistLock: overlayMode }) : null;
  if (state.rightPanelOpen) {
    persistActiveRightTabScroll();
  }
  state.rightPanelOpen = true;
  localStorage.setItem("lmcp_ui_right_open", "1");
  state.rightTab = "files";
  localStorage.setItem("lmcp_ui_right_tab", "files");
  if (isTabletViewport()) state.tabletDrawerOpen = false;
  if (!state.filesCwd) state.filesCwd = getActiveWorkspaceCwd();
  if (!state.filesProjectKey) state.filesProjectKey = getActiveWorkspaceProjectContextKey();
  patchDrawerClassesOnly();
  if (!overlayMode && inlineSnap) {
    restoreTimelineToSnapshot(document.getElementById("timeline-region"), inlineSnap, { forceAnchor: !inlineSnap.stickyBottom });
  }
  await openWorkspaceFile(filePath);
}

async function ensureSkillsLoaded() {
  if (state.skillsLoaded) return;
  const res = await apiFetch("/api/ui/skills");
  if (res.ok) {
    state.skills = Array.isArray(res.data?.skills) ? res.data.skills : [];
    state.skillsLoaded = true;
  }
}

function getActiveWorkspaceCwd() {
  return state.activeDetail?.cwd || state.allowedRoots[0] || "";
}

function getActiveWorkspaceProjectContextKey() {
  const detail = state.activeDetail || state.sessions.find((s) => s.id === state.selectedId) || null;
  const cwd = detail?.cwd || state.allowedRoots[0] || "";
  return resolveWorkspaceContextKey({
    cwd,
    projectKey: detail?.projectKey || "",
    projectName: detail?.projectName || "",
  });
}

function getRightTabScrollKey(tab = state.rightTab) {
  const projKey =
    state.filesProjectKey || getActiveWorkspaceProjectContextKey() || state.diffCwd || getActiveWorkspaceCwd() || "default";
  if (tab === "shell") return `shell::${state.activeShellId || "default"}`;
  if (tab === "subagents") return `subagents::${state.selectedId || ""}::${state.subagentSelectedId || ""}`;
  if (tab === "diff") return `${projKey}::diff::${state.diffCwd || getActiveWorkspaceCwd() || ""}`;
  return `${projKey}::files::${state.openFile?.path || state.filesSub || ""}`;
}

function getRightPaneScrollEl(tab = state.rightTab) {
  const pane = document.getElementById("right-pane-region");
  if (!pane) return null;
  if (tab === "shell") return document.getElementById("shell-output-view");
  if (tab === "subagents") return pane.querySelector(".subagent-drawer-feed");
  if (tab === "diff") return pane.querySelector(".wb-scroll");
  return pane.querySelector(".wb-file-preview, .wb-md-preview, .wb-csv-wrap, .wb-svg-wrap, .wb-image-wrap, .wb-media-stage, .wb-scroll");
}

function persistActiveRightTabScroll(tabOverride = "") {
  const body = document.querySelector("#right-pane-region .right-pane-body");
  const renderedTab = tabOverride || body?.dataset?.renderedTab || state.rightTab;
  const renderedKey = (!tabOverride && body?.dataset?.renderedScrollKey) || getRightTabScrollKey(renderedTab);
  const scrollEl = getRightPaneScrollEl(renderedTab);
  if (renderedTab === "shell") {
    if (scrollEl && state.activeShellId && isElementLaidOut(scrollEl)) {
      const nearBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 60;
      state.shellScrollById.set(state.activeShellId, {
        top: Number(scrollEl.scrollTop || 0),
        stickyBottom: nearBottom,
      });
    }
    return;
  }
  if (scrollEl && isElementLaidOut(scrollEl)) {
    state.rightTabScrollByKey.set(renderedKey, {
      top: Number(scrollEl.scrollTop || 0),
      left: Number(scrollEl.scrollLeft || 0),
    });
  }
  if (renderedTab === "files" && state.rightTab === "files" && renderedKey === getRightTabScrollKey("files")) {
    persistActiveRightWorkspaceState();
  }
}

function persistActiveRightWorkspaceState({ projectKeyOverride = "" } = {}) {
  const projKey = projectKeyOverride || state.filesProjectKey || getActiveWorkspaceProjectContextKey();
  if (!projKey) return null;
  const scrollEl = getRightPaneScrollEl("files");
  const curScrollTop = scrollEl && isElementLaidOut(scrollEl) ? Number(scrollEl.scrollTop || 0) : undefined;
  const curScrollLeft = scrollEl && isElementLaidOut(scrollEl) ? Number(scrollEl.scrollLeft || 0) : undefined;
  const existing = getStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey);
  return updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
    cwd: state.filesCwd || getActiveWorkspaceCwd() || existing?.cwd || "",
    filesSub: state.filesSub || "",
    openFilePath: state.openFile?.path || "",
    openFileRelPath: state.openFile?.relPath || "",
    fileViewMode: state.fileViewMode || "preview",
    previewScrollTop: curScrollTop !== undefined ? curScrollTop : existing?.previewScrollTop || 0,
    previewScrollLeft: curScrollLeft !== undefined ? curScrollLeft : existing?.previewScrollLeft || 0,
  });
}

let silentFilesRefreshTimer = null;

function computeWorkspaceEntriesSig(entries) {
  return (entries || [])
    .map((e) => `${e.kind}:${e.name}:${e.size}:${Math.round(e.mtimeMs || 0)}:${e.mediaKind || ""}`)
    .join("|");
}

function resetWorkspaceFileActionStates({ keepSelectMode = false } = {}) {
  state.filesCreatingKind = "";
  state.filesCreateDraft = "";
  state.filesCreateBusy = false;
  state.filesCreateError = "";
  if (!keepSelectMode) {
    state.filesSelectMode = false;
  }
  state.filesSelectedPaths.clear();
  state.filesLastSelectAnchor = "";
}

function setSilentRefreshSpin(active) {
  const btn = document.getElementById("wb-files-refresh-btn");
  if (btn) btn.classList.toggle("is-spinning", Boolean(active || state.filesLoading));
}

async function loadWorkspaceFiles(cwd, sub = "", { preserveScroll = false, silent = false } = {}) {
  if (!cwd) {
    state.filesCwd = "";
    state.filesSub = "";
    state.filesEntries = [];
    state.filesEntriesCwd = "";
    state.filesEntriesSub = "";
    state.filesLastLoadedAt = 0;
    state.filesError = wbCopy().filesNoCwd || "No workspace directory";
    resetWorkspaceFileActionStates();
    patchRightPane();
    return;
  }
  const projKey = state.filesProjectKey || getActiveWorkspaceProjectContextKey();
  const dirChanged = state.filesCwd !== cwd || state.filesSub !== sub;
  if (dirChanged) {
    resetWorkspaceFileActionStates();
  }
  if (!preserveScroll) {
    state.pendingRightScroll = null;
  }
  const prevSig = computeWorkspaceEntriesSig(state.filesEntries);
  const prevErr = state.filesError;
  const prevCwd = state.filesCwd;
  const prevSub = state.filesSub;

  if (silent) {
    state.filesRefreshingSilent = true;
    setSilentRefreshSpin(true);
  } else {
    state.filesLoading = true;
    state.filesError = "";
    state.filesCwd = cwd;
    state.filesSub = sub;
    patchRightPane();
  }

  const params = new URLSearchParams({ cwd });
  if (sub) params.set("sub", sub);
  const res = await apiFetch(`/api/ui/workspace/files?${params.toString()}`);

  if (silent) {
    state.filesRefreshingSilent = false;
    setSilentRefreshSpin(false);
  } else {
    state.filesLoading = false;
  }

  if (res.ok) {
    const nextCwd = res.data.cwd || cwd;
    const nextSub = res.data.relPath || "";
    const nextEntries = (Array.isArray(res.data.entries) ? res.data.entries : []).map((ent) => ({
      ...ent,
      ...(ent?.downloadUrl ? { downloadUrl: resolveApiUrl(toActiveDeviceUiUrl(ent.downloadUrl)) } : {}),
      ...(ent?.previewUrl ? { previewUrl: toActiveDeviceUiUrl(ent.previewUrl) } : {}),
    }));
    state.filesCwd = nextCwd;
    state.filesSub = nextSub;
    state.filesEntries = nextEntries;
    state.filesEntriesCwd = nextCwd;
    state.filesEntriesSub = nextSub;
    state.filesError = "";
    state.filesLastLoadedAt = Date.now();
    if (state.filesSelectedPaths.size > 0) {
      const validPaths = new Set(nextEntries.map((e) => e.path));
      for (const p of Array.from(state.filesSelectedPaths)) {
        if (!validPaths.has(p)) state.filesSelectedPaths.delete(p);
      }
    }
    if (projKey && !state.openFile) {
      updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
        cwd: state.filesCwd,
        filesSub: state.filesSub,
        openFilePath: "",
        openFileRelPath: "",
        ...(preserveScroll ? {} : { previewScrollTop: 0, previewScrollLeft: 0 }),
      });
    }
    const nextSig = computeWorkspaceEntriesSig(nextEntries);
    if (!silent || nextSig !== prevSig || prevErr !== "" || nextCwd !== prevCwd || nextSub !== prevSub) {
      patchRightPane();
    }
  } else {
    state.filesEntries = [];
    state.filesEntriesCwd = "";
    state.filesEntriesSub = "";
    state.filesError = res.data?.error || wbCopy().filesOutsideRoots || "Access denied";
    state.filesLastLoadedAt = Date.now();
    patchRightPane();
  }
  if (state.authenticated) {
    syncLiveSubscription();
  }
}

function scheduleSilentFilesRefresh({ force = false, minAgeMs = 3000, delayMs = 250 } = {}) {
  if (
    !state.authenticated ||
    document.hidden ||
    !state.rightPanelOpen ||
    state.rightTab !== "files" ||
    state.openFile ||
    state.filesCreatingKind ||
    state.filesLoading ||
    state.filesRefreshingSilent ||
    state.filesDeleteModal?.deleting
  ) {
    return;
  }
  const cwd = state.filesCwd || getActiveWorkspaceCwd();
  if (!cwd) return;
  if (!force && Date.now() - state.filesLastLoadedAt < minAgeMs) return;
  clearTimeout(silentFilesRefreshTimer);
  silentFilesRefreshTimer = setTimeout(() => {
    silentFilesRefreshTimer = null;
    if (
      !state.authenticated ||
      document.hidden ||
      !state.rightPanelOpen ||
      state.rightTab !== "files" ||
      state.openFile ||
      state.filesCreatingKind ||
      state.filesLoading ||
      state.filesRefreshingSilent
    ) {
      return;
    }
    const activeCwd = state.filesCwd || getActiveWorkspaceCwd();
    if (!activeCwd) return;
    void loadWorkspaceFiles(activeCwd, state.filesSub || "", { preserveScroll: true, silent: true });
  }, delayMs);
}

function focusWorkspaceCreateInput() {
  requestAnimationFrame(() => {
    const inp = document.getElementById("wb-create-input");
    if (inp) {
      inp.focus();
      inp.select();
    }
  });
}

function startWorkspaceCreate(kind) {
  const wb = wbCopy();
  if (!state.capabilities?.writes) {
    pushToast(wb.filesReadOnly || "Read-only", true);
    return;
  }
  const cwd = state.filesCwd || getActiveWorkspaceCwd();
  if (!cwd) {
    pushToast(wb.filesNoCwd || "No workspace directory", true);
    return;
  }
  state.filesSelectMode = false;
  state.filesSelectedPaths.clear();
  state.filesLastSelectAnchor = "";
  state.filesCreatingKind = kind === "dir" ? "dir" : "file";
  state.filesCreateDraft = "";
  state.filesCreateError = "";
  state.filesCreateBusy = false;
  patchRightPane();
  focusWorkspaceCreateInput();
}

async function submitWorkspaceCreate() {
  const wb = wbCopy();
  const kind = state.filesCreatingKind;
  if (!kind || state.filesCreateBusy) return;
  const rawName = String(state.filesCreateDraft || "").trim();
  if (!rawName) {
    state.filesCreateError = wb.filesInvalidName || "Invalid name";
    patchRightPane();
    focusWorkspaceCreateInput();
    return;
  }
  const cwd = state.filesCwd || getActiveWorkspaceCwd();
  if (!cwd) return;
  state.filesCreateBusy = true;
  state.filesCreateError = "";
  patchRightPane();
  const res = await apiFetch("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({
      cwd,
      sub: state.filesSub || "",
      kind,
      name: rawName,
    }),
  });
  state.filesCreateBusy = false;
  if (!res.ok) {
    const code = res.data?.code;
    state.filesCreateError =
      code === "ALREADY_EXISTS"
        ? wb.filesAlreadyExists || "Target already exists"
        : code === "INVALID_NAME"
          ? wb.filesInvalidName || "Invalid name"
          : res.data?.error || wb.filesCreateFailed || "Create failed";
    patchRightPane();
    focusWorkspaceCreateInput();
    return;
  }
  const entry = res.data?.entry;
  const displayName = entry?.name || rawName;
  state.filesCreatingKind = "";
  state.filesCreateDraft = "";
  state.filesCreateError = "";
  const toastTpl =
    kind === "dir"
      ? wb.filesCreatedFolderToast || "Folder created: {name}"
      : wb.filesCreatedFileToast || "File created: {name}";
  pushToast(toastTpl.replace("{name}", displayName));
  await loadWorkspaceFiles(cwd, state.filesSub || "", { preserveScroll: true, silent: true });
  if (kind === "file" && entry?.path) {
    await openWorkspaceFile(entry.path, entry.relPath || "", { startEditing: true });
  }
}

function openWorkspaceDeleteConfirm(items) {
  const wb = wbCopy();
  if (!state.capabilities?.writes) {
    pushToast(wb.filesReadOnly || "Read-only", true);
    return;
  }
  const cwd = state.filesCwd || getActiveWorkspaceCwd();
  const cleanItems = (items || []).filter((it) => it && it.path);
  if (!cwd || cleanItems.length === 0) return;
  state.filesDeleteModal = {
    cwd,
    items: cleanItems,
    deleting: false,
  };
  render();
}

async function confirmWorkspaceDelete() {
  const modal = state.filesDeleteModal;
  if (!modal || modal.deleting) return;
  const wb = wbCopy();
  modal.deleting = true;
  render();
  const res = await apiFetch("/api/ui/workspace/delete", {
    method: "POST",
    body: JSON.stringify({
      cwd: modal.cwd,
      paths: modal.items.map((it) => it.path),
    }),
  });
  state.filesDeleteModal = null;
  if (res.ok || (res.data && Array.isArray(res.data.deleted) && res.data.deleted.length > 0)) {
    const deletedList = Array.isArray(res.data?.deleted) ? res.data.deleted : [];
    const failedList = Array.isArray(res.data?.failed) ? res.data.failed : [];
    const deletedPaths = new Set(deletedList.map((d) => d.path));
    for (const p of deletedPaths) {
      state.filesSelectedPaths.delete(p);
    }
    if (Array.isArray(state.rightTabs) && state.rightTabs.length > 0) {
      state.rightTabs = state.rightTabs.filter((t) => {
        if (t.kind !== "file" || !t.path) return true;
        return !Array.from(deletedPaths).some(
          (dp) => t.path === dp || t.path.startsWith(`${dp}/`) || t.path.startsWith(`${dp}\\`)
        );
      });
    }
    if (state.openFile?.path) {
      const openPath = state.openFile.path;
      const openWasDeleted = Array.from(deletedPaths).some(
        (dp) => openPath === dp || openPath.startsWith(`${dp}/`) || openPath.startsWith(`${dp}\\`)
      );
      if (openWasDeleted) {
        wkDisposeMedia(state.openFile);
        state.openFile = null;
        state.openFileHighlight = null;
        state.fileEditing = false;
        ensureRightPanelTab("files", { activate: true });
        const projKey = state.filesProjectKey || getActiveWorkspaceProjectContextKey();
        if (projKey) {
          updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
            openFilePath: "",
            openFileRelPath: "",
            previewScrollTop: 0,
            previewScrollLeft: 0,
          });
        }
      }
    }
    if (state.filesSelectedPaths.size === 0 && failedList.length === 0) {
      state.filesSelectMode = false;
      state.filesLastSelectAnchor = "";
    }
    if (failedList.length > 0) {
      const tpl = wb.filesDeletePartialToast || "Deleted {deleted}, failed {failed}";
      pushToast(
        tpl.replace("{deleted}", String(deletedList.length)).replace("{failed}", String(failedList.length)),
        true
      );
    } else {
      const tpl = wb.filesDeletedToast || "Deleted {count} item(s)";
      pushToast(tpl.replace("{count}", String(deletedList.length)));
    }
    render();
    await loadWorkspaceFiles(modal.cwd, state.filesSub || "", { preserveScroll: true, silent: true });
    if (state.diffCwd && state.diffCwd === modal.cwd) {
      void loadWorkspaceDiff(modal.cwd);
    }
    return;
  }
  pushToast(res.data?.error || wb.filesDeleteFailed || "Delete failed", true);
  render();
}

async function loadMentionFiles(cwd, sub = "") {
  void ensureWorkspaceKit().catch(() => {});
  const targetCwd = cwd || getActiveWorkspaceCwd();
  if (!targetCwd) {
    state.mentionCwd = "";
    state.mentionSub = "";
    state.mentionEntries = [];
    state.mentionError = wbCopy().filesNoCwd || "No workspace directory";
    return;
  }
  state.mentionLoading = true;
  state.mentionError = "";
  state.mentionCwd = targetCwd;
  state.mentionSub = sub;
  const listEl = document.getElementById("combo-list-region");
  if (listEl && state.openCombo === "mention") {
    listEl.innerHTML = renderRightListSkeletonMarkup(4);
  }
  const params = new URLSearchParams({ cwd: targetCwd });
  if (sub) params.set("sub", sub);
  const res = await apiFetch(`/api/ui/workspace/files?${params.toString()}`);
  state.mentionLoading = false;
  if (res.ok) {
    state.mentionCwd = res.data.cwd || targetCwd;
    state.mentionSub = res.data.relPath || "";
    state.mentionEntries = Array.isArray(res.data.entries) ? res.data.entries : [];
    state.mentionError = "";
  } else {
    state.mentionEntries = [];
    state.mentionError = res.data?.error || wbCopy().filesOutsideRoots || "Access denied";
  }
  if (state.openCombo === "mention") {
    const nextList = document.getElementById("combo-list-region");
    if (nextList) nextList.innerHTML = renderComboListMarkup("mention");
    positionComposerPopovers();
  }
}

function getSessionAttachments(sid) {
  return sid ? state.attachmentsBySession.get(sid) || [] : [];
}

function getSessionSnippets(sid) {
  return sid ? state.pastedSnippetsBySession.get(sid) || [] : [];
}

function hasComposerPayload(sid) {
  if (!sid) return false;
  const draft = String(state.draftBySession.get(sid) || "").trim();
  const skills = state.selectedSkillsBySession.get(sid) || [];
  const caps = state.selectedCapabilitiesBySession.get(sid) || [];
  const atts = getSessionAttachments(sid);
  const snips = getSessionSnippets(sid);
  return Boolean(draft || skills.length > 0 || caps.length > 0 || atts.length > 0 || snips.length > 0);
}

function clearSessionComposerExtras(sid) {
  if (!sid) return;
  const atts = state.attachmentsBySession.get(sid) || [];
  for (const a of atts) {
    if (a?.localPreviewUrl) {
      try { URL.revokeObjectURL(a.localPreviewUrl); } catch {}
    }
  }
  state.attachmentsBySession.delete(sid);
  state.pastedSnippetsBySession.delete(sid);
}

async function handleComposerFiles(fileList, sid) {
  if (!sid || !state.capabilities?.agents || !state.activeDetail?.canReply) return;
  const files = Array.from(fileList || []).filter(Boolean);
  if (files.length === 0) return;
  const existing = [...(state.attachmentsBySession.get(sid) || [])];
  const slots = Math.max(0, 12 - existing.length);
  const batch = files.slice(0, slots);
  if (batch.length === 0) return;

  const sessionCwd = state.activeDetail?.id === sid ? String(state.activeDetail.cwd || "").trim() : "";
  const jobs = batch.map((rawFile, idx) => {
    const localId = `loc_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
    const isImg = String(rawFile.type || "").startsWith("image/");
    const pendingItem = {
      localId,
      id: "",
      name: rawFile.name || "attachment",
      mimeType: rawFile.type || "application/octet-stream",
      size: Number(rawFile.size || 0),
      kind: isImg ? "image" : "file",
      localPreviewUrl: "",
      previewUrl: "",
      compressed: false,
      originalSize: Number(rawFile.size || 0),
      uploading: true,
    };
    return { localId, rawFile, pendingItem };
  });

  state.attachmentsBySession.set(sid, [...existing, ...jobs.map((j) => j.pendingItem)]);
  patchComposerAttachmentTray();
  patchComposerSendButton();

  const updateJobItem = (localId, updater) => {
    const listNow = state.attachmentsBySession.get(sid) || [];
    const next = listNow
      .map((item) => (item.localId === localId ? updater(item) : item))
      .filter(Boolean);
    state.attachmentsBySession.set(sid, next);
    patchComposerAttachmentTray();
    patchComposerSendButton();
  };

  await runWithConcurrency(jobs, UPLOAD_CONCURRENCY, async ({ localId, rawFile }) => {
    let processed;
    try {
      processed = await compressImageFileForUpload(rawFile);
    } catch {
      processed = { file: rawFile, compressed: false, originalSize: rawFile.size, finalSize: rawFile.size };
    }
    const uploadFile = processed.file;
    if (uploadFile.size > MAX_CLIENT_ATTACHMENT_BYTES) {
      updateJobItem(localId, () => null);
      pushToast(wbCopy().uploadTooLarge || "File exceeds 10 MB limit", true);
      return;
    }
    const isImg = String(uploadFile.type || "").startsWith("image/");
    const localPreviewUrl = isImg ? URL.createObjectURL(uploadFile) : "";
    const nextName = uploadFile.name || rawFile.name || "attachment";
    const nextMime = uploadFile.type || "application/octet-stream";

    updateJobItem(localId, (item) => ({
      ...item,
      name: nextName,
      mimeType: nextMime,
      size: uploadFile.size,
      kind: isImg ? "image" : "file",
      localPreviewUrl,
      previewUrl: localPreviewUrl,
      compressed: Boolean(processed.compressed),
      originalSize: processed.originalSize || rawFile.size,
      uploading: true,
    }));

    try {
      const qs = new URLSearchParams({
        sessionId: sid,
        name: nextName,
        mime: nextMime,
      });
      if (sessionCwd) qs.set("cwd", sessionCwd);
      const headers = {
        "Content-Type": nextMime,
        "X-Session-Id": sid,
        "X-Attachment-Name": encodeURIComponent(nextName),
      };
      if (sessionCwd) headers["X-Workspace-Cwd"] = encodeURIComponent(sessionCwd);
      const resp = await unifiedFetch(toActiveDeviceUiUrl(`/api/ui/attachments/upload?${qs.toString()}`), {
        method: "POST",
        headers,
        body: uploadFile,
        skipDefaultJsonContentType: true,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.ok || !data?.attachment?.id) {
        throw new Error(data?.error || wbCopy().uploadFailed || "Attachment upload failed");
      }
      const nextAtt = { ...data.attachment };
      if (nextAtt.previewUrl) nextAtt.previewUrl = toActiveDeviceUiUrl(nextAtt.previewUrl);
      if (nextAtt.url) nextAtt.url = toActiveDeviceUiUrl(nextAtt.url);
      updateJobItem(localId, (item) => ({
        ...item,
        ...nextAtt,
        localPreviewUrl,
        previewUrl: localPreviewUrl || nextAtt.previewUrl,
        uploading: false,
      }));
    } catch (err) {
      if (localPreviewUrl) {
        try { URL.revokeObjectURL(localPreviewUrl); } catch {}
      }
      updateJobItem(localId, () => null);
      pushToast(err?.message || wbCopy().uploadFailed || "Attachment upload failed", true);
    }
  });
}

function deriveRelativeWorkspacePath(absPath, baseCwd) {
  const full = String(absPath || "").trim();
  const base = String(baseCwd || "").trim().replace(/[\\/]+$/, "");
  if (!full || !base) return "";
  const fullNorm = full.replace(/\\/g, "/");
  const baseNorm = base.replace(/\\/g, "/");
  if (fullNorm.toLowerCase().startsWith(`${baseNorm.toLowerCase()}/`)) {
    return fullNorm.slice(baseNorm.length + 1);
  }
  return "";
}

function resolveFriendlyFileError(resData) {
  const wb = wbCopy();
  if (resData?.code === "OUTSIDE_ROOTS") {
    return wb.fileOutsideRoots || wb.filesOutsideRoots || "File is outside allowed workspace roots";
  }
  if (resData?.code === "NOT_FOUND") {
    return wb.fileNotFound || "Target file does not exist or was moved";
  }
  return resData?.error || wb.fileOpenFailed || "Failed to open file";
}

function buildSvgDataUri(rawSvg) {
  let svg = String(rawSvg || "").trim();
  if (!svg) return "";
  if (/<svg\b/i.test(svg) && !/\bxmlns\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function syncCodeEditorScroll(textarea) {
  if (!textarea) return;
  const editorEl = textarea.closest(".wb-code-editor");
  if (!editorEl) return;
  const gutterEl = editorEl.querySelector(".wb-code-gutter");
  const highlightEl = editorEl.querySelector(".wb-code-highlight");
  if (gutterEl) gutterEl.scrollTop = textarea.scrollTop;
  if (highlightEl) {
    highlightEl.scrollTop = textarea.scrollTop;
    highlightEl.scrollLeft = textarea.scrollLeft;
  }
}

const MAX_RIGHT_FILE_TABS = 8;

function rightPanelTabId(panel) {
  return `panel:${normalizePersistedRightTab(panel)}`;
}

function rightFileTabId(filePath) {
  return `file:${String(filePath || "")}`;
}

function ensureRightPanelTab(panel, { activate = true } = {}) {
  const normalized = normalizePersistedRightTab(panel);
  const id = rightPanelTabId(normalized);
  if (!Array.isArray(state.rightTabs)) state.rightTabs = [];
  if (!state.rightTabs.some((t) => t.id === id)) {
    state.rightTabs.push({ id, kind: "panel", panel: normalized });
  }
  if (activate) {
    state.activeRightTabId = id;
    state.rightTab = normalized;
  }
  return id;
}

function ensureRightFileTab({ path, relPath, name, cwd }, { activate = true } = {}) {
  const cleanPath = String(path || "");
  if (!cleanPath) return "";
  if (!Array.isArray(state.rightTabs)) state.rightTabs = [];
  const id = rightFileTabId(cleanPath);
  const baseName = name || cleanPath.split(/[\\/]/).filter(Boolean).pop() || cleanPath;
  const cleanRel = relPath || baseName;
  const existing = state.rightTabs.find((t) => t.id === id);
  if (existing) {
    existing.relPath = cleanRel;
    existing.name = baseName;
    if (cwd) existing.cwd = cwd;
  } else {
    state.rightTabs.push({
      id,
      kind: "file",
      path: cleanPath,
      relPath: cleanRel,
      name: baseName,
      cwd: cwd || "",
    });
    const fileTabs = state.rightTabs.filter((t) => t.kind === "file");
    if (fileTabs.length > MAX_RIGHT_FILE_TABS) {
      const victim = fileTabs.find((t) => t.id !== id && t.id !== state.activeRightTabId) || fileTabs[0];
      if (victim) {
        const vIdx = state.rightTabs.findIndex((t) => t.id === victim.id);
        if (vIdx >= 0) state.rightTabs.splice(vIdx, 1);
      }
    }
  }
  if (activate) {
    state.activeRightTabId = id;
    state.rightTab = "files";
  }
  return id;
}

function syncRightTabsInvariant() {
  if (!Array.isArray(state.rightTabs)) state.rightTabs = [];
  if (state.rightTab === "launcher") {
    state.activeRightTabId = "";
    return;
  }
  if (state.rightTab === "files") {
    const activeTarget = state.openFile || state.fileLoadingTarget;
    if (activeTarget?.path) {
      ensureRightFileTab(
        {
          path: activeTarget.path,
          relPath: activeTarget.relPath || activeTarget.name || "",
          name: activeTarget.name || "",
          cwd: state.filesCwd || getActiveWorkspaceCwd(),
        },
        { activate: true }
      );
      return;
    }
  }
  ensureRightPanelTab(state.rightTab, { activate: true });
}

function renderFileBreadcrumbHtml(relPath, fileName, isDirty) {
  const raw = String(relPath || fileName || "").replace(/\\/g, "/");
  const segments = raw.split("/").filter(Boolean);
  const base = segments.length > 0 ? segments.pop() : String(fileName || raw || "");
  let ancestorText = "";
  if (segments.length === 1 || segments.length === 2) {
    ancestorText = `${segments.join(" › ")} › `;
  } else if (segments.length > 2) {
    ancestorText = `${segments[0]} › … › ${segments[segments.length - 1]} › `;
  }
  return (
    (ancestorText ? `<span class="wb-crumb-ancestors">${esc(ancestorText)}</span>` : "") +
    `<span class="wb-crumb-base">${esc(base)}</span>` +
    `<span class="wb-crumb-dirty">${isDirty ? " *" : ""}</span>`
  );
}

function syncCodeEditorDirtyCrumb() {
  if (!state.openFile) return;
  const isDirty = state.fileEditing && state.fileDraft !== String(state.openFile.content || "");
  const dirtyEl = document.querySelector(".wb-file-header .wb-crumb-dirty");
  const nextDirty = isDirty ? " *" : "";
  if (dirtyEl && dirtyEl.textContent !== nextDirty) {
    dirtyEl.textContent = nextDirty;
  }
  const tabDirtyEl = document.querySelector(".right-tab-item.is-active .right-tab-dirty");
  const nextTabDirty = isDirty ? "*" : "";
  if (tabDirtyEl && tabDirtyEl.textContent !== nextTabDirty) {
    tabDirtyEl.textContent = nextTabDirty;
  }
}

let codeEditorHighlightTimer = 0;

function applyCodeEditorHighlightNow(textarea) {
  if (!textarea || !textarea.isConnected || !workspaceKitMod) return;
  const editorEl = textarea.closest(".wb-code-editor");
  if (!editorEl) return;
  const value = textarea.value;
  const filePath = state.openFile?.relPath || state.openFile?.name || state.openFile?.path || "";
  const lang = editorEl.dataset.lang || workspaceKitMod.resolveLanguageFromPath(filePath, value);
  const next = workspaceKitMod.renderEditorHighlightHtml(value, { lang, filePath });

  editorEl.classList.toggle("is-plain-fallback", next.degraded);
  editorEl.dataset.highlightMode = next.degraded ? "plain" : "syntax";
  if (next.lang && editorEl.dataset.lang !== next.lang) {
    editorEl.dataset.lang = next.lang;
  }

  const codeEl = editorEl.querySelector(".wb-code-highlight > code");
  if (codeEl) {
    if (next.degraded) {
      if (codeEl.innerHTML !== "") codeEl.innerHTML = "";
    } else {
      codeEl.innerHTML = next.html;
    }
  }
  syncCodeEditorScroll(textarea);
}

function syncCodeEditorPresentation(textarea, { immediate = false } = {}) {
  if (!textarea || !workspaceKitMod) return;
  const editorEl = textarea.closest(".wb-code-editor");
  if (!editorEl) return;
  const lineCount = workspaceKitMod.countCodeLines(textarea.value);
  const gutterEl = editorEl.querySelector(".wb-code-gutter");
  const prevLines = Number(gutterEl?.dataset.lineCount || 0);
  if (gutterEl && prevLines !== lineCount) {
    gutterEl.dataset.lineCount = String(lineCount);
    gutterEl.textContent = workspaceKitMod.buildLineNumbersText(lineCount);
    editorEl.style.setProperty("--wb-gutter-digits", String(workspaceKitMod.getGutterDigitWidth(lineCount)));
  }

  if (codeEditorHighlightTimer) {
    clearTimeout(codeEditorHighlightTimer);
    codeEditorHighlightTimer = 0;
  }
  if (!immediate && lineCount > workspaceKitMod.EDITOR_HIGHLIGHT_DEBOUNCE_LINES) {
    syncCodeEditorScroll(textarea);
    codeEditorHighlightTimer = setTimeout(() => {
      codeEditorHighlightTimer = 0;
      applyCodeEditorHighlightNow(textarea);
    }, workspaceKitMod.EDITOR_HIGHLIGHT_DEBOUNCE_MS);
    return;
  }
  applyCodeEditorHighlightNow(textarea);
}

const FILE_WINDOW_STEP_LINES = 500;

function scrollHighlightedFileLineIntoView() {
  const target = document.querySelector(".wb-file-preview-pre .wb-code-line.is-target");
  if (!target) return false;
  const container = target.closest(".wb-file-preview");
  if (container && isElementLaidOut(container)) {
    const cRect = container.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    const relTop = tRect.top - cRect.top + container.scrollTop;
    const desiredTop = Math.max(0, relTop - Math.max(0, (container.clientHeight - tRect.height) / 2));
    container.scrollTop = Math.min(Math.max(0, container.scrollHeight - container.clientHeight), desiredTop);
    return true;
  }
  target.scrollIntoView({ block: "center", inline: "nearest" });
  return true;
}

let openFileReqSeq = 0;
let openFileAbort = null;

function cancelPendingWorkspaceFileLoad() {
  openFileReqSeq += 1;
  if (openFileAbort) {
    try {
      openFileAbort.abort();
    } catch {}
    openFileAbort = null;
  }
  state.fileLoadingTarget = null;
  state.fileSliceLoadingDir = "";
}

function guessImageFilePath(filePath) {
  return /\.(png|jpe?g|webp|gif|bmp|ico|svg|avif)$/i.test(String(filePath || "").trim());
}

const WORKSPACE_FILE_CACHE_MAX = 32;
const workspaceFileCache = new Map();

function buildWorkspaceFileCacheKey(cwd, filePath, { line = 0, endLine = 0, full = false, maxLines = FILE_WINDOW_STEP_LINES } = {}) {
  const deviceKey = String(state.activeDeviceId || "local");
  return `${deviceKey}|${cwd || ""}|${filePath || ""}|${line > 0 ? line : 0}|${endLine > 0 ? endLine : 0}|${full ? 1 : 0}|${maxLines}`;
}

function getCachedWorkspaceFile(key) {
  if (!key || !workspaceFileCache.has(key)) return null;
  const entry = workspaceFileCache.get(key);
  workspaceFileCache.delete(key);
  workspaceFileCache.set(key, entry);
  return entry;
}

function putCachedWorkspaceFile(key, data) {
  if (!key || !data) return;
  if (workspaceFileCache.has(key)) workspaceFileCache.delete(key);
  workspaceFileCache.set(key, data);
  while (workspaceFileCache.size > WORKSPACE_FILE_CACHE_MAX) {
    const oldest = workspaceFileCache.keys().next().value;
    if (!oldest) break;
    workspaceFileCache.delete(oldest);
  }
}

function invalidateWorkspaceFileCacheForPath(filePath) {
  const target = String(filePath || "");
  if (!target) return;
  for (const key of workspaceFileCache.keys()) {
    if (key.includes(`|${target}|`)) workspaceFileCache.delete(key);
  }
}

function prewarmImageUrlIfKnown(normalizedPath, activeCwd) {
  if (!normalizedPath || typeof globalThis.__lmcpMobileFetch === "function" || liveP2p.isActive()) return;
  const entries = Array.isArray(state.filesEntries) ? state.filesEntries : [];
  const matched = entries.find((e) => e && e.path === normalizedPath);
  const encPath = encodeURIComponent(normalizedPath);
  const versionPart = matched?.mtimeMs ? `&v=${Math.trunc(Number(matched.mtimeMs))}` : "";
  const cwdPart = activeCwd ? `&cwd=${encodeURIComponent(activeCwd)}` : "";
  const url = resolveApiUrl(
    toActiveDeviceUiUrl(`/api/ui/workspace/file-raw?path=${encPath}${cwdPart}&mode=preview&w=1600${versionPart}`)
  );
  try {
    const preImg = new Image();
    preImg.decoding = "async";
    preImg.src = url;
  } catch {}
}

function applyOpenedWorkspaceFileData(
  data,
  {
    wk,
    filePath,
    normalizedPath,
    relPath,
    activeCwd,
    line,
    endLine,
    preferredMode,
    preserveScroll,
    startEditing,
    projKey,
  }
) {
  const isPartial = Boolean(data.partial);
  const routeKind = wk.resolvePreviewRouteKind(data.name || filePath, data);
  const derivedRel = relPath || deriveRelativeWorkspacePath(data.path, activeCwd) || data.name;
  const defaultMode = !isPartial && line <= 0 && wk.isVisualPreviewRouteKind(routeKind) ? "preview" : "source";
  state.fileViewMode =
    preferredMode === "source" || (preferredMode === "preview" && !isPartial && wk.isVisualPreviewRouteKind(routeKind))
      ? preferredMode
      : defaultMode;
  let resolvedLine = line > 0 ? Math.floor(line) : 0;
  let resolvedEndLine = endLine >= resolvedLine ? Math.floor(endLine) : resolvedLine;
  if (resolvedLine > 0 && data.clamped && Number(data.endLine) > 0) {
    resolvedLine = Math.min(resolvedLine, Number(data.endLine));
    resolvedEndLine = Math.min(resolvedEndLine, Number(data.endLine));
  }
  state.openFileHighlight =
    resolvedLine > 0 ? { line: resolvedLine, endLine: resolvedEndLine, scrollOnce: true } : null;
  state.openFile = {
    ...data,
    ...(data.downloadUrl ? { downloadUrl: resolveApiUrl(toActiveDeviceUiUrl(data.downloadUrl)) } : {}),
    ...(data.previewUrl ? { previewUrl: toActiveDeviceUiUrl(data.previewUrl) } : {}),
    ...(data.rawUrl ? { rawUrl: toActiveDeviceUiUrl(data.rawUrl) } : {}),
    ...(data.streamUrl ? { streamUrl: toActiveDeviceUiUrl(data.streamUrl) } : {}),
    routeKind,
    relPath: derivedRel,
  };
  ensureRightFileTab(
    {
      path: state.openFile.path || normalizedPath,
      relPath: derivedRel,
      name: state.openFile.name || "",
      cwd: activeCwd || state.filesCwd || "",
    },
    { activate: true }
  );
  state.fileDraft = data.kind === "text" && !isPartial ? String(data.content || "") : "";
  if (startEditing && data.kind === "text" && data.editable && !isPartial) {
    state.fileEditing = true;
  }
  if (projKey) {
    state.filesProjectKey = projKey;
    updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
      cwd: activeCwd || state.filesCwd || "",
      filesSub: state.filesSub || "",
      openFilePath: state.openFile.path || normalizedPath,
      openFileRelPath: derivedRel || "",
      fileViewMode: state.fileViewMode,
      ...(preserveScroll ? {} : { previewScrollTop: 0, previewScrollLeft: 0 }),
    });
  }
  wk.initWorkspaceMediaPreview(state.openFile, {
    onUpdate: () => {
      if (state.openFile?.path === data.path) {
        patchRightPane();
      }
    },
  });
}

async function openWorkspaceFile(
  filePath,
  relPath = "",
  {
    line = 0,
    endLine = 0,
    openRightPanel = false,
    preferredMode = "",
    preserveScroll = false,
    silentOnError = false,
    startEditing = false,
    cwdOverride = "",
    full = false,
    alignFunction = true,
    maxLines = FILE_WINDOW_STEP_LINES,
  } = {}
) {
  wkDisposeMedia(state.openFile);
  if (openFileAbort) {
    try {
      openFileAbort.abort();
    } catch {}
  }
  const reqSeq = ++openFileReqSeq;
  const ctrl = new AbortController();
  openFileAbort = ctrl;

  const normalizedPath = String(filePath || "");
  const baseName = normalizedPath.split(/[\\/]/).filter(Boolean).pop() || normalizedPath;
  const activeCwd = cwdOverride || getActiveWorkspaceCwd();
  const displayRel = relPath || deriveRelativeWorkspacePath(normalizedPath, activeCwd) || baseName;
  const isImageGuess = guessImageFilePath(baseName || normalizedPath);
  const cacheKey = buildWorkspaceFileCacheKey(activeCwd, normalizedPath, {
    line,
    endLine,
    full: Boolean(full || startEditing),
    maxLines: Math.max(20, Math.floor(Number(maxLines) || FILE_WINDOW_STEP_LINES)),
  });
  const cachedData = !startEditing ? getCachedWorkspaceFile(cacheKey) : null;

  if (isImageGuess) {
    prewarmImageUrlIfKnown(normalizedPath, activeCwd);
  }

  if (!preserveScroll) {
    state.pendingRightScroll = null;
  }
  state.fileSliceLoadingDir = "";
  state.fileEditing = false;
  state.fileDraft = "";

  if (openRightPanel) {
    const wasOpen = state.rightPanelOpen;
    const overlayMode = isDrawerRightViewport();
    const inlineSnap = !wasOpen ? captureTimelineLockSnapshot({ force: true, persistLock: overlayMode }) : null;
    if (wasOpen) {
      persistActiveRightTabScroll();
    }
    state.rightTab = "files";
    localStorage.setItem("lmcp_ui_right_tab", "files");
    state.rightPanelOpen = true;
    localStorage.setItem("lmcp_ui_right_open", "1");
    if (isTabletViewport()) state.tabletDrawerOpen = false;
    const sessionCwd = getActiveWorkspaceCwd();
    const nextProjKey = getActiveWorkspaceProjectContextKey();
    const workspaceSwitched =
      Boolean(sessionCwd && state.filesCwd && state.filesCwd !== sessionCwd) ||
      Boolean(nextProjKey && state.filesProjectKey && state.filesProjectKey !== nextProjKey);
    if (workspaceSwitched) {
      state.filesCwd = sessionCwd || activeCwd;
      state.filesSub = "";
      state.filesProjectKey = nextProjKey;
      state.filesEntries = [];
      state.filesEntriesCwd = "";
      state.filesEntriesSub = "";
    } else {
      if (!state.filesCwd) state.filesCwd = sessionCwd || activeCwd;
      if (!state.filesProjectKey) state.filesProjectKey = nextProjKey;
    }
    if (!wasOpen) {
      patchDrawerClassesOnly();
      if (!overlayMode && inlineSnap) {
        restoreTimelineToSnapshot(document.getElementById("timeline-region"), inlineSnap, { forceAnchor: !inlineSnap.stickyBottom });
      }
    }
  }

  const projKey = state.filesProjectKey || getActiveWorkspaceProjectContextKey();
  let renderedFromCache = false;
  if (cachedData && workspaceKitMod) {
    state.fileLoadingTarget = null;
    state.filesLoading = false;
    applyOpenedWorkspaceFileData(cachedData, {
      wk: workspaceKitMod,
      filePath,
      normalizedPath,
      relPath,
      activeCwd,
      line,
      endLine,
      preferredMode,
      preserveScroll,
      startEditing: false,
      projKey,
    });
    if (state.openFile?.kind !== "image") {
      patchRightPane();
    }
    renderedFromCache = true;
  } else {
    state.openFile = null;
    state.openFileHighlight = null;
    state.fileLoadingTarget = {
      path: normalizedPath,
      relPath: displayRel,
      name: baseName,
      isImage: isImageGuess,
    };
    ensureRightFileTab(
      {
        path: normalizedPath,
        relPath: displayRel,
        name: baseName,
        cwd: activeCwd || state.filesCwd || "",
      },
      { activate: true }
    );
    state.filesLoading = true;
    patchRightPane();
  }

  const params = new URLSearchParams({ path: normalizedPath });
  if (activeCwd) params.set("cwd", activeCwd);
  if (full || startEditing) {
    params.set("full", "1");
  } else {
    params.set("windowed", "1");
    params.set("maxLines", String(Math.max(20, Math.floor(Number(maxLines) || FILE_WINDOW_STEP_LINES))));
    if (line > 0) {
      params.set("line", String(Math.floor(line)));
      if (endLine >= line) params.set("endLine", String(Math.floor(endLine)));
      params.set("align", alignFunction ? "function" : "none");
    } else {
      params.set("preferFullVisual", "1");
    }
  }
  let res;
  let wk;
  try {
    [res, wk] = await Promise.all([
      apiFetch(`/api/ui/workspace/file?${params.toString()}`, { signal: ctrl.signal }),
      ensureWorkspaceKit(),
    ]);
  } catch (err) {
    if (err?.name === "AbortError" || reqSeq !== openFileReqSeq) return;
    res = { ok: false, data: { error: err?.message || "Failed to read file" } };
  }
  if (reqSeq !== openFileReqSeq || ctrl.signal.aborted) return;
  if (openFileAbort === ctrl) openFileAbort = null;
  state.fileLoadingTarget = null;
  state.filesLoading = false;

  if (res.ok) {
    putCachedWorkspaceFile(cacheKey, res.data);
    if (
      renderedFromCache &&
      cachedData &&
      cachedData.kind === res.data.kind &&
      cachedData.mtimeMs === res.data.mtimeMs &&
      cachedData.size === res.data.size &&
      cachedData.startLine === res.data.startLine &&
      cachedData.endLine === res.data.endLine
    ) {
      return;
    }
    applyOpenedWorkspaceFileData(res.data, {
      wk,
      filePath,
      normalizedPath,
      relPath,
      activeCwd,
      line,
      endLine,
      preferredMode,
      preserveScroll,
      startEditing,
      projKey,
    });
  } else if (!renderedFromCache) {
    if (projKey && silentOnError) {
      updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
        openFilePath: "",
        openFileRelPath: "",
        previewScrollTop: 0,
        previewScrollLeft: 0,
      });
    }
    if (!silentOnError) {
      pushToast(resolveFriendlyFileError(res.data), true);
    }
    if ((openRightPanel || silentOnError) && !state.openFile && state.filesEntries.length === 0 && activeCwd) {
      void loadWorkspaceFiles(activeCwd, state.filesSub || "");
      return;
    }
  }
  if (state.openFile?.kind !== "image") {
    patchRightPane();
    if (startEditing && state.fileEditing) {
      requestAnimationFrame(() => document.getElementById("file-editor-input")?.focus());
    }
  }
}

async function loadWorkspaceFileMore(dir) {
  const f = state.openFile;
  if (!f || f.kind !== "text" || state.fileSliceLoadingDir) return;
  const isUp = dir === "up";
  const curStart = Math.max(1, Number(f.startLine || 1));
  const curEnd = Math.max(curStart, Number(f.endLine || curStart));
  if (isUp && (!f.hasMoreAbove || curStart <= 1)) return;
  if (!isUp && !f.hasMoreBelow) return;

  const reqStart = isUp ? Math.max(1, curStart - FILE_WINDOW_STEP_LINES) : curEnd + 1;
  const reqEnd = isUp ? curStart - 1 : curEnd + FILE_WINDOW_STEP_LINES;
  const targetPath = f.path;
  const previewEl = document.querySelector("#right-pane-region .wb-file-preview");
  const prevScrollHeight = previewEl ? previewEl.scrollHeight : 0;
  const prevScrollTop = previewEl ? previewEl.scrollTop : 0;
  const prevScrollLeft = previewEl ? previewEl.scrollLeft : 0;
  const computedLineH = previewEl
    ? parseFloat(getComputedStyle(previewEl).getPropertyValue("--wb-code-line-height")) || 21
    : 21;

  state.fileSliceLoadingDir = isUp ? "up" : "down";
  state.pendingRightScroll = { top: prevScrollTop, left: prevScrollLeft };
  patchRightPane();

  const params = new URLSearchParams({
    path: targetPath,
    startLine: String(reqStart),
    endLine: String(reqEnd),
    maxLines: String(FILE_WINDOW_STEP_LINES),
  });
  let res;
  let wk;
  try {
    [res, wk] = await Promise.all([
      apiFetch(`/api/ui/workspace/file?${params.toString()}`),
      ensureWorkspaceKit(),
    ]);
  } catch (err) {
    res = { ok: false, data: { error: err?.message || "Failed to load slice" } };
  }

  if (state.openFile?.path !== targetPath) return;
  state.fileSliceLoadingDir = "";

  if (!res.ok || res.data?.kind !== "text") {
    state.pendingRightScroll = { top: prevScrollTop, left: prevScrollLeft };
    pushToast(resolveFriendlyFileError(res.data), true);
    patchRightPane();
    return;
  }

  const prevStartLine = curStart;
  const prevEndLine = curEnd;
  const merged = wk.mergeFileWindowSlice(state.openFile, res.data, isUp ? "up" : "down");
  const stillPartial = Boolean(merged.partial);
  state.openFile = {
    ...state.openFile,
    ...merged,
    editable: Boolean(state.openFile.canEditFull) && !stillPartial,
  };
  if (!stillPartial) {
    state.fileDraft = String(merged.content || "");
  }

  if (isUp) {
    const droppedBottom = merged.trimmedOpposite ? Math.max(0, prevEndLine - merged.endLine) : 0;
    state.pendingRightScroll = {
      left: prevScrollLeft,
      anchorPrevScrollHeight: prevScrollHeight,
      anchorPrevScrollTop: prevScrollTop,
      anchorDroppedBottomPx: droppedBottom * computedLineH,
    };
  } else {
    const droppedTop = merged.trimmedOpposite ? Math.max(0, merged.startLine - prevStartLine) : 0;
    state.pendingRightScroll = {
      top: Math.max(0, prevScrollTop - droppedTop * computedLineH),
      left: prevScrollLeft,
    };
  }
  patchRightPane();
}

async function expandOpenWorkspaceFileFull({ startEditing = false, preferredMode = "" } = {}) {
  const f = state.openFile;
  if (!f || f.kind !== "text" || !f.fullPreviewAllowed) return;
  const hl = state.openFileHighlight;
  const keepLine = startEditing ? 0 : hl?.line || 0;
  const keepEndLine = startEditing ? 0 : hl?.endLine || keepLine;
  await openWorkspaceFile(f.path, f.relPath || "", {
    line: keepLine,
    endLine: keepEndLine,
    full: true,
    startEditing,
    preferredMode: preferredMode || (startEditing ? "source" : state.fileViewMode),
    preserveScroll: !keepLine && !startEditing,
  });
}

async function jumpOpenWorkspaceFileToLine(rawValue) {
  const f = state.openFile;
  if (!f || f.kind !== "text") return;
  const parsed = Math.floor(Number(String(rawValue || "").trim()));
  if (!Number.isFinite(parsed) || parsed < 1) {
    document.getElementById("wb-file-jump-input")?.focus();
    return;
  }
  const clampedTarget = f.totalLinesExact && Number(f.totalLines) > 0 ? Math.min(parsed, Number(f.totalLines)) : parsed;
  const curStart = Math.max(1, Number(f.startLine || 1));
  const curEnd = Math.max(curStart, Number(f.endLine || curStart));
  if (!f.partial || (clampedTarget >= curStart && clampedTarget <= curEnd)) {
    state.fileViewMode = "source";
    state.openFileHighlight = { line: clampedTarget, endLine: clampedTarget, scrollOnce: true };
    state.pendingRightScroll = null;
    patchRightPane();
    return;
  }
  await openWorkspaceFile(f.path, f.relPath || "", {
    line: clampedTarget,
    endLine: clampedTarget,
    alignFunction: true,
    preferredMode: "source",
  });
}

async function saveOpenWorkspaceFile() {
  if (!state.openFile || state.openFile.kind !== "text" || state.fileSaving) return;
  state.fileSaving = true;
  patchRightPane();
  const res = await apiFetch("/api/ui/workspace/file", {
    method: "POST",
    body: JSON.stringify({ path: state.openFile.path, content: state.fileDraft }),
  });
  state.fileSaving = false;
  if (res.ok) {
    state.openFile = {
      ...state.openFile,
      content: state.fileDraft,
      size: res.data?.size ?? state.openFile.size,
      mtimeMs: res.data?.mtimeMs ?? state.openFile.mtimeMs,
    };
    state.fileEditing = false;
    state.filesLastLoadedAt = 0;
    invalidateWorkspaceFileCacheForPath(state.openFile.path);
    pushToast(wbCopy().filesSavedToast || "Saved");
  } else {
    pushToast(res.data?.error || wbCopy().filesSaveFailed || "Save failed", true);
  }
  patchRightPane();
}

async function loadWorkspaceDiff(cwd) {
  if (!cwd) {
    state.diffCwd = "";
    state.diffData = null;
    state.diffError = wbCopy().filesNoCwd || "No workspace directory";
    patchRightPane();
    return;
  }
  state.diffLoading = true;
  state.diffError = "";
  state.diffCwd = cwd;
  patchRightPane();
  const res = await apiFetch(`/api/ui/workspace/diff?cwd=${encodeURIComponent(cwd)}`);
  state.diffLoading = false;
  if (res.ok) {
    state.diffData = res.data;
    state.diffError = "";
  } else {
    state.diffData = null;
    state.diffError = res.data?.error || wbCopy().filesOutsideRoots || "Access denied";
  }
  patchRightPane();
}

async function loadShellList({ autoSelect = true } = {}) {
  const res = await apiFetch("/api/ui/shell/list");
  if (!res.ok) return;
  state.shells = Array.isArray(res.data?.shells) ? res.data.shells : [];
  if (autoSelect && (!state.activeShellId || !state.shells.some((s) => s.id === state.activeShellId))) {
    state.activeShellId = state.shells[0]?.id || "";
  }
  if (state.activeShellId) {
    await fetchShellOutput(state.activeShellId);
  } else {
    patchRightPane();
  }
}

async function fetchShellOutput(shellId, { full = false } = {}) {
  if (!shellId) return;
  const since = full ? 0 : state.shellSeqById.get(shellId) || 0;
  const res = await apiFetch(`/api/ui/shell/output?id=${encodeURIComponent(shellId)}&since=${since}`);
  if (!res.ok) return;
  if (res.data?.shell) {
    const idx = state.shells.findIndex((s) => s.id === shellId);
    if (idx >= 0) state.shells[idx] = res.data.shell;
    else state.shells.push(res.data.shell);
  }
  const incoming = Array.isArray(res.data?.chunks) ? res.data.chunks : [];
  const prev = full || res.data?.truncated ? [] : state.shellChunksById.get(shellId) || [];
  if (incoming.length > 0 || full || res.data?.truncated) {
    const merged = [...prev, ...incoming].slice(-800);
    state.shellChunksById.set(shellId, merged);
  }
  if (Number.isFinite(Number(res.data?.latestSeq))) {
    state.shellSeqById.set(shellId, Number(res.data.latestSeq));
  }
  patchShellViewportOnly();
}

async function openNewShell() {
  if (state.shellLoading) return;
  state.shellLoading = true;
  patchRightPane();
  const cwd = getActiveWorkspaceCwd();
  const res = await apiFetch("/api/ui/shell/open", {
    method: "POST",
    body: JSON.stringify({ cwd }),
  });
  state.shellLoading = false;
  if (res.ok && res.data?.shell) {
    state.shells = [...state.shells.filter((s) => s.id !== res.data.shell.id), res.data.shell];
    state.activeShellId = res.data.shell.id;
    state.shellChunksById.set(res.data.shell.id, []);
    state.shellSeqById.set(res.data.shell.id, 0);
    state.shellCmdDraft = "";
    state.shellCursorPos = 0;
    state.shellComposingText = "";
    state.shellCompletions = null;
    await fetchShellOutput(res.data.shell.id, { full: true });
    patchRightPane();
    focusShellTerminalInput();
  } else {
    pushToast(res.data?.error || wbCopy().shellDisabled || "Failed to open shell", true);
    patchRightPane();
  }
}

function getActiveShell() {
  return state.shells.find((s) => s.id === state.activeShellId) || null;
}

function focusShellTerminalInput({ preventScroll = true } = {}) {
  const inp = document.getElementById("shell-cmd-input");
  if (!inp || inp.disabled) return;
  try {
    inp.focus({ preventScroll });
  } catch {
    inp.focus();
  }
  const len = inp.value.length;
  const pos = Math.max(0, Math.min(len, Number(state.shellCursorPos) || 0));
  if (document.activeElement === inp && typeof inp.setSelectionRange === "function") {
    try {
      inp.setSelectionRange(pos, pos);
    } catch {}
  }
}

function syncShellDraftFromElement(el, { keepCompletions = false } = {}) {
  if (!el) return;
  const nextVal = String(el.value ?? "");
  const nextPos = Math.max(0, Math.min(nextVal.length, Number(el.selectionStart ?? nextVal.length)));
  const textChanged = nextVal !== state.shellCmdDraft;
  state.shellCmdDraft = nextVal;
  state.shellCursorPos = nextPos;
  if (textChanged && !keepCompletions) {
    state.shellCompletions = null;
  }
  patchShellLiveLineOnly();
}

function setShellDraftAndCaret(nextText, nextPos, { keepCompletions = false } = {}) {
  const val = String(nextText ?? "");
  const pos = Math.max(0, Math.min(val.length, Number(nextPos ?? val.length)));
  state.shellCmdDraft = val;
  state.shellCursorPos = pos;
  if (!keepCompletions) {
    state.shellCompletions = null;
  }
  const inp = document.getElementById("shell-cmd-input");
  if (inp) {
    inp.value = val;
    if (typeof inp.setSelectionRange === "function") {
      try {
        inp.setSelectionRange(pos, pos);
      } catch {}
    }
  }
  patchShellLiveLineOnly();
}

function applyShellCompletionCandidate(idx) {
  const comp = state.shellCompletions;
  if (!comp || !Array.isArray(comp.items) || !comp.items[idx]) return;
  const item = comp.items[idx];
  const draft = String(state.shellCmdDraft || "");
  const start = Math.max(0, Math.min(draft.length, comp.replaceStart));
  const end = Math.max(start, Math.min(draft.length, comp.replaceEnd));
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const inserted = String(item.text || "");
  const spacer = !item.isDir && !inserted.endsWith("/") && !inserted.endsWith("\\") && (!after || !after.startsWith(" ")) ? " " : "";
  const nextDraft = `${before}${inserted}${spacer}${after}`;
  const nextCaret = before.length + inserted.length + spacer.length;
  state.shellCompletions = null;
  setShellDraftAndCaret(nextDraft, nextCaret);
  focusShellTerminalInput();
}

async function handleActiveShellTabComplete() {
  const active = getActiveShell();
  if (!active || active.status !== "running") return;
  const comp = state.shellCompletions;
  if (comp && Array.isArray(comp.items) && comp.items.length > 1) {
    const nextIdx = (comp.selectedIndex + 1) % comp.items.length;
    comp.selectedIndex = nextIdx;
    const item = comp.items[nextIdx];
    const draft = String(state.shellCmdDraft || "");
    const before = draft.slice(0, comp.replaceStart);
    const after = draft.slice(comp.replaceEnd);
    const inserted = String(item.text || "");
    const nextDraft = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    comp.replaceEnd = nextCaret;
    setShellDraftAndCaret(nextDraft, nextCaret, { keepCompletions: true });
    return;
  }

  const line = String(state.shellCmdDraft || "");
  const cursor = Math.max(0, Math.min(line.length, Number(state.shellCursorPos) || 0));
  const res = await apiFetch("/api/ui/shell/complete", {
    method: "POST",
    body: JSON.stringify({ id: active.id, line, cursor }),
  });
  if (!res.ok || !res.data) return;
  const candidates = Array.isArray(res.data.candidates) ? res.data.candidates : [];
  const replaceStart = Math.max(0, Number(res.data.replaceStart) || 0);
  const replaceEnd = Math.max(replaceStart, Number(res.data.replaceEnd) || replaceStart);
  if (candidates.length === 0) {
    state.shellCompletions = null;
    patchShellLiveLineOnly();
    pushToast(wbCopy().shellCompleteEmpty || "No completions");
    return;
  }
  if (candidates.length === 1) {
    const single = candidates[0];
    const before = line.slice(0, replaceStart);
    const after = line.slice(replaceEnd);
    const inserted = String(single.text || "");
    const spacer = !single.isDir && !inserted.endsWith("/") && !inserted.endsWith("\\") && (!after || !after.startsWith(" ")) ? " " : "";
    const nextDraft = `${before}${inserted}${spacer}${after}`;
    const nextCaret = before.length + inserted.length + spacer.length;
    state.shellCompletions = null;
    setShellDraftAndCaret(nextDraft, nextCaret);
    return;
  }
  const commonPrefix = String(res.data.commonPrefix || "");
  const currentSlice = line.slice(replaceStart, replaceEnd);
  let nextDraft = line;
  let nextCaret = cursor;
  let nextEnd = replaceEnd;
  if (commonPrefix.length > currentSlice.length) {
    nextDraft = `${line.slice(0, replaceStart)}${commonPrefix}${line.slice(replaceEnd)}`;
    nextCaret = replaceStart + commonPrefix.length;
    nextEnd = nextCaret;
  }
  state.shellCompletions = {
    items: candidates,
    selectedIndex: -1,
    replaceStart,
    replaceEnd: nextEnd,
  };
  setShellDraftAndCaret(nextDraft, nextCaret, { keepCompletions: true });
}

function navigateShellHistory(direction) {
  if (state.shellCompletions?.items?.length) {
    const items = state.shellCompletions.items;
    const cur = state.shellCompletions.selectedIndex;
    const next = direction < 0
      ? (cur <= 0 ? items.length - 1 : cur - 1)
      : (cur >= items.length - 1 ? 0 : cur + 1);
    state.shellCompletions.selectedIndex = next;
    patchShellLiveLineOnly();
    return;
  }
  if (direction < 0 && state.shellHistory.length > 0) {
    state.shellHistoryIdx = Math.min(state.shellHistory.length - 1, state.shellHistoryIdx + 1);
    const val = state.shellHistory[state.shellHistory.length - 1 - state.shellHistoryIdx] || "";
    setShellDraftAndCaret(val, val.length);
    return;
  }
  if (direction > 0) {
    if (state.shellHistoryIdx <= 0) {
      state.shellHistoryIdx = -1;
      setShellDraftAndCaret("", 0);
    } else {
      state.shellHistoryIdx -= 1;
      const val = state.shellHistory[state.shellHistory.length - 1 - state.shellHistoryIdx] || "";
      setShellDraftAndCaret(val, val.length);
    }
  }
}

async function submitActiveShellCommand() {
  const active = getActiveShell();
  if (!active || active.status !== "running") return;
  const comp = state.shellCompletions;
  if (comp && comp.selectedIndex >= 0 && comp.items?.[comp.selectedIndex]) {
    applyShellCompletionCandidate(comp.selectedIndex);
    return;
  }
  const raw = String(state.shellCmdDraft || "");
  const trimmed = raw.trim();
  if (trimmed && state.shellHistory[state.shellHistory.length - 1] !== raw.replace(/\r?\n$/, "")) {
    state.shellHistory.push(raw.replace(/\r?\n$/, ""));
    if (state.shellHistory.length > 80) state.shellHistory.shift();
  }
  state.shellHistoryIdx = -1;
  state.shellCompletions = null;
  state.shellComposingText = "";
  setShellDraftAndCaret("", 0);
  state.shellScrollById.set(active.id, { top: 0, stickyBottom: true });

  if (/^(?:clear|cls|clear-host)$/i.test(trimmed)) {
    await clearActiveShell();
    focusShellTerminalInput();
    return;
  }

  const payload = trimmed
    ? { id: active.id, data: raw.replace(/\r?\n$/, ""), echo: true }
    : { id: active.id, data: "\n", echo: false };
  const res = await apiFetch("/api/ui/shell/input", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    pushToast(res.data?.error || "Shell error", true);
  }
  await fetchShellOutput(active.id);
  patchShellViewportOnly({ forceBottom: true });
}

async function interruptActiveShell() {
  if (!state.activeShellId) return;
  state.shellCompletions = null;
  state.shellComposingText = "";
  setShellDraftAndCaret("", 0);
  await apiFetch("/api/ui/shell/interrupt", {
    method: "POST",
    body: JSON.stringify({ id: state.activeShellId }),
  });
  await fetchShellOutput(state.activeShellId);
}

async function sendActiveShellEof() {
  const active = getActiveShell();
  if (!active || active.status !== "running") return;
  state.shellCompletions = null;
  state.shellComposingText = "";
  await apiFetch("/api/ui/shell/input", {
    method: "POST",
    body: JSON.stringify({ id: active.id, data: "", echo: false, signal: "eof" }),
  });
  await fetchShellOutput(active.id);
}

async function clearActiveShell() {
  if (!state.activeShellId) return;
  await apiFetch("/api/ui/shell/clear", {
    method: "POST",
    body: JSON.stringify({ id: state.activeShellId }),
  });
  state.shellChunksById.set(state.activeShellId, []);
  patchShellViewportOnly();
}

async function pasteIntoActiveShell() {
  const active = getActiveShell();
  if (!active || active.status !== "running") return;
  try {
    if (!navigator.clipboard?.readText) throw new Error("Clipboard unavailable");
    const clip = await navigator.clipboard.readText();
    if (!clip) return;
    insertTextAtShellCursor(String(clip));
    focusShellTerminalInput();
  } catch {
    pushToast(wbCopy().shellPasteDenied || "Clipboard unavailable");
    focusShellTerminalInput();
  }
}

function insertTextAtShellCursor(rawInsert) {
  const text = String(rawInsert || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!text) return;
  const draft = String(state.shellCmdDraft || "");
  const pos = Math.max(0, Math.min(draft.length, Number(state.shellCursorPos) || 0));
  if (text.includes("\n")) {
    const firstPart = draft.slice(0, pos) + text;
    const lines = firstPart.split("\n");
    const head = lines.slice(0, -1).join("\n");
    const tail = lines[lines.length - 1] + draft.slice(pos);
    void apiFetch("/api/ui/shell/input", {
      method: "POST",
      body: JSON.stringify({ id: state.activeShellId, data: head, echo: true }),
    }).then(() => fetchShellOutput(state.activeShellId));
    setShellDraftAndCaret(tail, lines[lines.length - 1].length);
    return;
  }
  const nextDraft = draft.slice(0, pos) + text + draft.slice(pos);
  setShellDraftAndCaret(nextDraft, pos + text.length);
}

async function syncRightPanelForSession({ force = false, reloadFiles = false } = {}) {
  if (!state.rightPanelOpen) return;
  void ensureWorkspaceKit()
    .then(() => {
      if (state.rightPanelOpen) patchRightPane();
    })
    .catch(() => {});
  const cwd = getActiveWorkspaceCwd();
  const projKey = getActiveWorkspaceProjectContextKey();
  if (state.rightTab === "files") {
    const sameProject = Boolean(projKey && state.filesProjectKey === projKey);
    const hasLoadedContext = Boolean(state.openFile || state.filesEntries.length > 0 || state.filesCwd);
    if (!reloadFiles && sameProject && hasLoadedContext) {
      if (!state.openFile) {
        scheduleSilentFilesRefresh({ minAgeMs: 3000, delayMs: 60 });
      }
      return;
    }
    if (state.filesProjectKey && state.filesProjectKey !== projKey) {
      persistActiveRightWorkspaceState({ projectKeyOverride: state.filesProjectKey });
      state.rightTabs = (state.rightTabs || []).filter((t) => t.kind !== "file");
    }
    state.filesProjectKey = projKey;
    state.filesEntries = [];
    state.filesEntriesCwd = "";
    state.filesEntriesSub = "";
    const saved = projKey
      ? getStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey)
      : null;
    if (!reloadFiles && saved?.openFilePath) {
      state.filesCwd = cwd || saved.cwd || "";
      state.filesSub = saved.filesSub || "";
      state.pendingRightScroll = {
        top: Number(saved.previewScrollTop || 0),
        left: Number(saved.previewScrollLeft || 0),
      };
      await openWorkspaceFile(saved.openFilePath, saved.openFileRelPath || "", {
        preferredMode: saved.fileViewMode || "",
        preserveScroll: true,
        silentOnError: true,
      });
      return;
    }
    cancelPendingWorkspaceFileLoad();
    wkDisposeMedia(state.openFile);
    state.openFile = null;
    state.openFileHighlight = null;
    state.fileEditing = false;
    state.pendingRightScroll = saved
      ? { top: Number(saved.previewScrollTop || 0), left: Number(saved.previewScrollLeft || 0) }
      : null;
    await loadWorkspaceFiles(cwd, saved?.filesSub || "", { preserveScroll: Boolean(saved) });
  } else if (state.rightTab === "diff") {
    if (force || state.diffCwd !== cwd) {
      await loadWorkspaceDiff(cwd);
    }
  } else if (state.rightTab === "shell") {
    await loadShellList({ autoSelect: true });
    patchRightPane();
  } else if (state.rightTab === "subagents") {
    const subs = resolveActiveDetailSubagents(state.activeDetail);
    const chosenId =
      subs.some((c) => c.id === state.subagentSelectedId)
        ? state.subagentSelectedId
        : subs[0]?.id || "";
    if (chosenId) {
      await loadSubagentDrawerDetail(chosenId, { silent: Boolean(state.subagentDetail?.id === chosenId) });
    } else {
      state.subagentSelectedId = "";
      state.subagentDetail = null;
      state.subagentLoading = false;
      state.subagentError = "";
      patchRightPane();
    }
  }
}

let syncInflight = null;
let backupPollTimer = null;
let lastListSyncAt = 0;

function hasAnyActiveSession() {
  if (state.activeDetail?.status === "running" || state.activeDetail?.status === "waiting") return true;
  return state.sessions.some((s) => s.status === "running" || s.status === "waiting");
}

function scheduleAdaptiveBackupPoll() {
  clearTimeout(backupPollTimer);
  if (!state.authenticated || document.hidden) return;
  const liveHealthy = isLiveTransportOpen();
  const intervalMs = !liveHealthy ? 3_500 : hasAnyActiveSession() ? 5_000 : 20_000;
  backupPollTimer = setTimeout(() => {
    if (!state.authenticated || document.hidden) return;
    void syncVisibleCockpitState({ reason: isLiveTransportOpen() ? "pulse" : "poll" });
  }, intervalMs);
}

async function syncVisibleCockpitState({ reason = "pulse" } = {}) {
  if (!state.authenticated || document.hidden) return;
  const now = Date.now();
  const liveHealthy = isLiveTransportOpen();
  const hasSelectedTimeline = Boolean(
    !state.selectedId ||
      (state.activeDetail?.id === state.selectedId &&
        Array.isArray(state.activeDetail.timeline) &&
        state.activeDetail.timeline.length > 0)
  );
  if (reason === "pulse" && liveHealthy && !hasAnyActiveSession() && hasSelectedTimeline && now - lastListSyncAt < 18_000) {
    scheduleAdaptiveBackupPoll();
    return;
  }
  if (syncInflight) return syncInflight;

  syncInflight = (async () => {
    lastListSyncAt = Date.now();
    const prevListSig = state.sessions.map((s) => `${s.id}:${s.status}:${s.updatedAt}`).join("|");
    const prevTurnsSig = document.getElementById("timeline-region")?.dataset.turnsSig || "";
    const prevDetailStatus = state.activeDetail?.status || "";

    const forceDetail =
      reason === "resume" ||
      reason === "app_resume" ||
      reason === "poll" ||
      reason === "sse_reconnect" ||
      reason === "sse_watchdog" ||
      reason === "ws_watchdog" ||
      reason === "endpoint_switch" ||
      reason === "delta_init";
    const listPromise = refreshSessionsSlice({ skipPatch: true, background: true });
    let detailChanged = false;
    if (state.selectedId) {
      const detailRes = await fetchSessionDetail(state.selectedId, { silent: true, forceFresh: forceDetail });
      detailChanged = Boolean(detailRes && !detailRes.unchanged && !detailRes.aborted);
    }
    await listPromise;

    const nextListSig = state.sessions.map((s) => `${s.id}:${s.status}:${s.updatedAt}`).join("|");
    const nextTurnsSig = state.activeDetail ? computeTurnsSignature(state.activeDetail) : "";
    const nextRenderedSig = state.activeDetail ? computeTimelineSignature(state.activeDetail) : "";
    const prevRenderedSig = document.getElementById("timeline-region")?.dataset.renderedSig || "";
    const nextDetailStatus = state.activeDetail?.status || "";
    if (
      detailChanged ||
      nextListSig !== prevListSig ||
      nextDetailStatus !== prevDetailStatus ||
      nextTurnsSig !== prevTurnsSig ||
      nextRenderedSig !== prevRenderedSig
    ) {
      patchLiveRegions({ timelineChanged: detailChanged || nextTurnsSig !== prevTurnsSig });
    }
    const turnJustFinished = prevDetailStatus === "running" && nextDetailStatus !== "running";
    if (reason === "resume" || detailChanged || turnJustFinished) {
      scheduleSilentFilesRefresh({
        force: turnJustFinished,
        minAgeMs: reason === "resume" ? 4000 : 3500,
        delayMs: turnJustFinished ? 500 : 300,
      });
    }
    scheduleAdaptiveBackupPoll();
  })().finally(() => {
    syncInflight = null;
  });

  return syncInflight;
}

const UI_VERSION_POLL_MS = 30_000;
const UI_VERSION_RELOAD_DELAY_MS = 1800;
const UI_VERSION_BUSY_RETRY_MS = 2000;

let uiVersionCheckInflight = false;
let uiVersionReloadTimer = null;
let uiVersionReloading = false;

function resolveClientUiVersion() {
  try {
    const meta = document.querySelector('meta[name="lmcp-ui-version"]')?.getAttribute("content");
    if (meta && /^[0-9a-f]{8,16}$/i.test(meta.trim())) return meta.trim();
  } catch {}
  try {
    const v = new URL(import.meta.url).searchParams.get("v");
    if (v && /^[0-9a-f]{8,16}$/i.test(v.trim())) return v.trim();
  } catch {}
  return "";
}

const CLIENT_UI_VERSION = resolveClientUiVersion();

function isUiBusyForReload() {
  if (
    state.sending ||
    state.creating ||
    state.creatingProject ||
    state.authSubmitting ||
    state.fileSaving ||
    state.stopping
  ) {
    return true;
  }
  if (state.fileEditing && state.fileDraft !== String(state.openFile?.content || "")) return true;
  if (String(state.createPrompt || "").trim()) return true;
  if (String(state.projectNameInput || "").trim()) return true;
  for (const draft of state.draftBySession.values()) {
    if (String(draft || "").trim()) return true;
  }
  const active = document.activeElement;
  if (
    active &&
    (active.tagName === "TEXTAREA" || active.tagName === "INPUT") &&
    active.id !== "session-search-input" &&
    String(active.value || "").trim()
  ) {
    return true;
  }
  return false;
}

async function fetchLatestUiVersion() {
  if (isMobileContainerEnv()) return null;
  const res = await fetch("/assets/version.json", {
    cache: "no-cache",
    credentials: "same-origin",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const v = typeof data?.version === "string" ? data.version.trim() : "";
  return /^[0-9a-f]{8,16}$/i.test(v) ? v : null;
}

function dismissUiUpdateBanner() {
  clearTimeout(uiVersionReloadTimer);
  uiVersionReloadTimer = null;
  if (!state.uiUpdatePending && !state.uiUpdateAutoReloading) return;
  state.uiUpdatePending = false;
  state.uiUpdateAutoReloading = false;
  renderToasts();
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

async function executeScheduledUiReload() {
  uiVersionReloadTimer = null;
  if (uiVersionReloading) return;
  if (isUiBusyForReload()) {
    if (state.uiUpdatePending && state.uiUpdateAutoReloading) {
      state.uiUpdateAutoReloading = false;
      renderToasts();
    }
    uiVersionReloadTimer = setTimeout(() => void executeScheduledUiReload(), UI_VERSION_BUSY_RETRY_MS);
    return;
  }
  try {
    const latest = await fetchLatestUiVersion();
    if (!latest || latest === CLIENT_UI_VERSION) {
      dismissUiUpdateBanner();
      return;
    }
    uiVersionReloading = true;
    window.location.reload();
  } catch {
    if (state.uiUpdatePending) {
      state.uiUpdateAutoReloading = false;
      renderToasts();
    }
  }
}

async function checkUiVersionUpdate(hintVersion = "") {
  if (!CLIENT_UI_VERSION || uiVersionCheckInflight || uiVersionReloading) return;
  if (hintVersion && hintVersion === CLIENT_UI_VERSION) {
    if (state.uiUpdatePending) dismissUiUpdateBanner();
    return;
  }
  uiVersionCheckInflight = true;
  try {
    const latest = await fetchLatestUiVersion();
    if (!latest) return;
    if (latest === CLIENT_UI_VERSION) {
      dismissUiUpdateBanner();
      return;
    }
    const busy = isUiBusyForReload();
    state.uiUpdatePending = true;
    state.uiUpdateAutoReloading = !busy;
    renderToasts();
    if (!uiVersionReloadTimer) {
      uiVersionReloadTimer = setTimeout(
        () => void executeScheduledUiReload(),
        busy ? UI_VERSION_BUSY_RETRY_MS : UI_VERSION_RELOAD_DELAY_MS
      );
    }
  } catch {
    // Transient offline/restart gaps must not trigger a disruptive reload.
  } finally {
    uiVersionCheckInflight = false;
  }
}

function installUiVersionWatcher() {
  if (!CLIENT_UI_VERSION || document.documentElement.dataset.uiVersionBound === "1") return;
  document.documentElement.dataset.uiVersionBound = "1";
  setInterval(() => {
    if (!document.hidden) void checkUiVersionUpdate();
  }, UI_VERSION_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void checkUiVersionUpdate();
  });
}

function bindVisibilitySyncEngine() {
  if (document.documentElement.dataset.visBound === "1") return;
  document.documentElement.dataset.visBound = "1";
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      captureAndPersistActiveTimelineAnchor();
      persistActiveRightWorkspaceState();
      scheduleLiveHeartbeat();
      return;
    }
    if (!state.authenticated) return;
    liveReconnectAttempts = 0;
    clearTimeout(liveReconnectTimer);
    liveReconnectTimer = null;
    scheduleLiveHeartbeat();
    if (isEmbeddedAndroidShell()) {
      void probeAndSwitchMobileEndpoint({ reason: "visibility_resume" });
    }
    if (!isLiveTransportOpen()) {
      startLiveTransport();
    } else {
      scheduleInitialBaselinePing(250);
      if (!liveP2p.isActive() && liveMode === "ws") {
        scheduleWebRtcUpgrade(350);
      }
    }
    void syncVisibleCockpitState({ reason: "resume" });
  });
  window.addEventListener("focus", () => {
    if (!state.authenticated || document.hidden) return;
    const now = Date.now();
    if (now - lastFocusSyncAt < 2000) return;
    lastFocusSyncAt = now;
    if (!isLiveTransportOpen()) {
      liveReconnectAttempts = 0;
      clearTimeout(liveReconnectTimer);
      liveReconnectTimer = null;
      startLiveTransport();
    }
    void syncVisibleCockpitState({ reason: "resume" });
  });
  window.addEventListener("online", () => {
    state.netStats.online = true;
    state.netStats.consecutiveFailures = 0;
    if (!state.authenticated) return;
    liveReconnectAttempts = 0;
    wsConsecutiveOpenFailures = 0;
    wsSupported = true;
    clearTimeout(liveReconnectTimer);
    liveReconnectTimer = null;
    liveP2p.resetRetries();
    if (isEmbeddedAndroidShell()) {
      void probeAndSwitchMobileEndpoint({ reason: "online", force: true });
    }
    if (!isLiveTransportOpen()) {
      state.netStats.showOfflineAlert = false;
      patchNetworkStatusPill();
      startLiveTransport();
    } else {
      clearNetworkGraceAlert({ patch: true });
      scheduleInitialBaselinePing(250);
      if (liveP2p.isActive()) {
        void liveP2p.measurePing(1500);
      } else if (liveMode === "ws") {
        scheduleWebRtcUpgrade(600);
      }
    }
    if (!document.hidden) {
      void syncVisibleCockpitState({ reason: "resume" });
    }
  });
  window.addEventListener("offline", () => {
    state.netStats.online = false;
    state.netStats.showOfflineAlert = true;
    if (liveP2p.isActive()) {
      liveP2p.downgrade("browser_offline", { notifyServer: false, scheduleRetry: false });
    }
    patchNetworkStatusPill();
  });
  window.addEventListener("localmcp:network-changed", (ev) => {
    const detail = ev?.detail && typeof ev.detail === "object" ? ev.detail : {};
    if (detail.online === false) {
      state.netStats.online = false;
      state.netStats.showOfflineAlert = true;
      if (liveP2p.isActive()) {
        liveP2p.downgrade("network_lost", { notifyServer: false, scheduleRetry: false });
      }
      patchNetworkStatusPill();
      return;
    }
    state.netStats.online = true;
    state.netStats.consecutiveFailures = 0;
    if (!state.authenticated || state.booting) return;
    liveReconnectAttempts = 0;
    wsConsecutiveOpenFailures = 0;
    wsSupported = true;
    clearTimeout(liveReconnectTimer);
    liveReconnectTimer = null;
    liveP2p.resetRetries();
    if (detail.reason === "transport_changed") {
      if (liveP2p.isActive()) {
        liveP2p.downgrade("transport_changed", { notifyServer: false, scheduleRetry: true });
      }
      closeActiveSocketsOnly();
      state.netStats.showOfflineAlert = false;
      patchNetworkStatusPill();
      startLiveTransport();
    }
    if (isEmbeddedAndroidShell()) {
      void probeAndSwitchMobileEndpoint({ reason: detail.reason || "network_changed", force: true });
    } else if (!isLiveTransportOpen()) {
      state.netStats.showOfflineAlert = false;
      patchNetworkStatusPill();
      startLiveTransport();
    }
    if (!document.hidden) {
      void syncVisibleCockpitState({ reason: "app_resume" });
    }
  });
  window.addEventListener("localmcp:app-resume", () => {
    if (!state.authenticated || state.booting) return;
    state.netStats.online = true;
    state.netStats.consecutiveFailures = 0;
    liveReconnectAttempts = 0;
    wsConsecutiveOpenFailures = 0;
    wsSupported = true;
    clearTimeout(liveReconnectTimer);
    liveReconnectTimer = null;
    liveP2p.resetRetries();
    scheduleLiveHeartbeat();
    if (isEmbeddedAndroidShell()) {
      void probeAndSwitchMobileEndpoint({ reason: "app_resume", force: true });
    }
    if (!isLiveTransportOpen()) {
      state.netStats.showOfflineAlert = false;
      patchNetworkStatusPill();
      startLiveTransport();
    } else {
      void measurePreferredLinkPing(2000, { record: false }).then((rtt) => {
        if (rtt === null && state.authenticated) {
          closeActiveSocketsOnly();
          startLiveTransport();
        } else if (!liveP2p.isActive() && liveMode === "ws") {
          scheduleWebRtcUpgrade(250);
        }
      });
    }
    if (!document.hidden) {
      void syncVisibleCockpitState({ reason: "app_resume" });
    }
  });
  try {
    const netConn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    netConn?.addEventListener?.("change", () => {
      if (!state.authenticated || state.netStats.online === false) return;
      liveReconnectAttempts = 0;
      wsConsecutiveOpenFailures = 0;
      wsSupported = true;
      clearTimeout(liveReconnectTimer);
      liveReconnectTimer = null;
      liveP2p.resetRetries();
      if (isEmbeddedAndroidShell()) {
        void probeAndSwitchMobileEndpoint({ reason: "connection_change", force: true });
      }
      if (!isLiveTransportOpen()) {
        startLiveTransport();
      } else if (liveP2p.isActive()) {
        void liveP2p.measurePing(1500);
      } else if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
        scheduleWebRtcUpgrade(700);
      }
    });
  } catch {}
}

function buildCurrentSubscriptionPayload({ forceCatchup = false } = {}) {
  const sessionId = state.selectedId || "";
  const sinceVersion =
    sessionId && state.activeDetail?.id === sessionId ? String(state.activeDetail.version || "") : "";
  const terminalId = state.activeShellId || "";
  const workspaceCwd = getActiveWorkspaceCwd() || "";
  const sinceShellSeq = terminalId ? Number(state.shellSeqById.get(terminalId) || 0) : undefined;
  return {
    sessionId,
    sinceVersion,
    terminalId,
    workspaceCwd,
    ...(sinceShellSeq !== undefined ? { sinceShellSeq } : {}),
    ...(forceCatchup ? { forceCatchup: true } : {}),
  };
}

function buildWsStreamUrl() {
  let wsOrigin = "";
  const apiBase = getMobileApiBaseUrl();
  if (apiBase) {
    try {
      const parsed = new URL(apiBase);
      const proto = parsed.protocol === "https:" ? "wss:" : "ws:";
      wsOrigin = `${proto}//${parsed.host}`;
    } catch {}
  }
  if (!wsOrigin) {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    wsOrigin = `${proto}//${window.location.host}`;
  }
  const qs = new URLSearchParams();
  const sub = buildCurrentSubscriptionPayload();
  if (sub.sessionId) qs.set("sessionId", sub.sessionId);
  if (sub.sinceVersion) qs.set("version", sub.sinceVersion);
  if (sub.terminalId) qs.set("terminalId", sub.terminalId);
  if (sub.workspaceCwd) qs.set("workspaceCwd", sub.workspaceCwd);
  const suffix = qs.toString();
  return toActiveDeviceUiUrl(`${wsOrigin}/api/ui/ws${suffix ? `?${suffix}` : ""}`);
}

function buildWsProtocols() {
  if (!getMobileBridge()) return undefined;
  const token = getMobileAuthToken();
  if (!token) return undefined;
  return ["lmcp-ui-v1", `lmcp-bearer.${token}`];
}

function buildSseStreamUrl(clientId = "", wsTicket = "") {
  const qs = new URLSearchParams();
  if (clientId) qs.set("clientId", clientId);
  if (wsTicket) qs.set("ticket", wsTicket);
  const sub = buildCurrentSubscriptionPayload();
  if (sub.sessionId) qs.set("sessionId", sub.sessionId);
  if (sub.sinceVersion) qs.set("version", sub.sinceVersion);
  if (sub.terminalId) qs.set("terminalId", sub.terminalId);
  if (sub.workspaceCwd) qs.set("workspaceCwd", sub.workspaceCwd);
  const suffix = qs.toString();
  return resolveApiUrl(toActiveDeviceUiUrl(suffix ? `/api/ui/stream?${suffix}` : "/api/ui/stream"));
}

if (typeof window !== "undefined") {
  window.__lmcpMobileClient = {
    resolveApiUrl,
    resolveApiOrigin,
    getMobileApiBaseUrl,
    buildUnifiedRequestHeaders,
    buildWsStreamUrl,
    buildWsProtocols,
    buildSseStreamUrl,
    unifiedFetch,
    apiFetch,
    sendWebRtcSignalHttp,
    getMobileAuthToken,
    notifyMobileTokenRenewed,
    probeAndSwitchMobileEndpoint,
  };
}

function normalizeOptimisticCompareText(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function getSessionOptimisticMessages(sid) {
  if (!sid) return [];
  const list = state.optimisticMessagesBySession.get(sid);
  return Array.isArray(list) ? list : [];
}

function setSessionOptimisticMessages(sid, list) {
  if (!sid) return;
  const clean = Array.isArray(list) ? list.filter(Boolean) : [];
  if (clean.length === 0) {
    state.optimisticMessagesBySession.delete(sid);
  } else {
    state.optimisticMessagesBySession.set(sid, clean);
  }
}

function removeOptimisticMessage(sid, optId) {
  if (!sid || !optId) return null;
  const list = getSessionOptimisticMessages(sid);
  const idx = list.findIndex((it) => it.id === optId);
  if (idx < 0) return null;
  const [removed] = list.splice(idx, 1);
  setSessionOptimisticMessages(sid, list);
  return removed;
}

function isOptimisticConfirmedByServer(opt, serverTimeline, serverStatus) {
  if (!opt || !Array.isArray(serverTimeline) || serverTimeline.length === 0) return false;
  const baseSeq = Number(opt.baseLastSeq || 0);
  const normOpt = opt.normText || normalizeOptimisticCompareText(opt.text);
  const recentWindow = serverTimeline.slice(-10);
  for (const turn of recentWindow) {
    if (!turn || turn._optimistic) continue;
    const seqNum = Number(turn.seq || 0);
    const isAfterBase = baseSeq > 0 ? seqNum > baseSeq : true;
    if (!isAfterBase) continue;
    if (turn.kind === "user") {
      const normTurn = normalizeOptimisticCompareText(turn.text);
      if (
        normOpt &&
        normTurn &&
        (normTurn === normOpt ||
          normTurn.includes(normOpt) ||
          (normOpt.length >= 16 && normOpt.includes(normTurn)))
      ) {
        return true;
      }
      const turnTs = Date.parse(turn.time || "") || 0;
      if (turnTs > 0 && opt.createdAtMs > 0 && turnTs >= opt.createdAtMs - 15_000) {
        return true;
      }
    } else if (turn.kind === "assistant" && serverStatus !== "error" && baseSeq > 0 && seqNum > baseSeq) {
      return true;
    }
  }
  return false;
}

function reconcileOptimisticWithServer(sid, detail) {
  if (!detail || !sid) return detail;
  const rawServerTimeline = (Array.isArray(detail.timeline) ? detail.timeline : []).filter((t) => !t?._optimistic);
  const list = getSessionOptimisticMessages(sid);
  if (list.length === 0) {
    return rawServerTimeline.length === (detail.timeline || []).length
      ? detail
      : { ...detail, timeline: rawServerTimeline };
  }
  const serverStatus = String(detail.status || "ready");
  const serverErr = String(detail.lastError || "").trim();
  const serverErrTaskId = String(detail.lastErrorTaskId || detail.activeTaskId || "").trim();
  const now = Date.now();
  const remaining = [];
  for (const opt of list) {
    if (isOptimisticConfirmedByServer(opt, rawServerTimeline, serverStatus)) {
      continue;
    }
    if (opt.status === "sending" && serverStatus === "error") {
      const taskMatches = !opt.taskId || !serverErrTaskId || opt.taskId === serverErrTaskId;
      if (taskMatches) {
        remaining.push({
          ...opt,
          status: "failed",
          errorMessage: serverErr || wbCopy().taskInterruptedFallback || "Task interrupted before delivery",
        });
        continue;
      }
    }
    if (opt.status === "failed") {
      remaining.push(
        serverErr && !opt.errorMessage
          ? { ...opt, errorMessage: serverErr }
          : opt
      );
      continue;
    }
    if (serverStatus === "running" || serverStatus === "waiting") {
      remaining.push(opt);
      continue;
    }
    // Keep optimistic bubble during a 20s grace window on ready polls so lagging polls never erase it
    if (now - Number(opt.createdAtMs || 0) < 20_000) {
      remaining.push(opt);
    }
  }
  setSessionOptimisticMessages(sid, remaining);
  if (remaining.length === 0) {
    return { ...detail, timeline: rawServerTimeline };
  }
  const optTurns = remaining.map((opt) => ({
    kind: "user",
    text: opt.text,
    seq: `opt:${opt.id}`,
    time: opt.createdAtIso,
    _optimistic: true,
    _optimisticId: opt.id,
    _optimisticStatus: opt.status,
    _optimisticError: opt.errorMessage || "",
  }));
  return {
    ...detail,
    timeline: [...rawServerTimeline, ...optTurns],
    totalTurns: Math.max(Number(detail.totalTurns || 0), rawServerTimeline.length + optTurns.length),
  };
}

function applyOptimisticSendState(sid, promptText = "", sendData = null, rawPayload = null) {
  const cur = state.activeDetail;
  if (!cur || cur.id !== sid) return "";
  const eng = String(cur.engine || "").toLowerCase();
  const engMeta = (state.engines || []).find((e) => e.engine === eng);
  const stopMode =
    sendData?.stopMode ||
    (sendData?.remoteStopSupported === true
      ? "hard"
      : sendData?.remoteStopSupported === false
      ? "unsupported"
      : cur.stopMode || engMeta?.stopMode || "unsupported");
  const remoteStopSupported =
    typeof sendData?.remoteStopSupported === "boolean"
      ? sendData.remoteStopSupported
      : stopMode === "hard";
  const canStop =
    typeof sendData?.canStop === "boolean"
      ? sendData.canStop
      : stopMode === "hard" || Number(cur.queuedCount || 0) > 0;
  const prevRealTimeline = (Array.isArray(cur.timeline) ? cur.timeline : []).filter((t) => !t?._optimistic);
  const lastRealSeq = prevRealTimeline.reduce((acc, it) => (Number(it?.seq) > acc ? Number(it.seq) : acc), 0);
  const cleanPrompt = String(promptText || "").trim();
  const normPrompt = normalizeOptimisticCompareText(cleanPrompt);
  const existingOpts = [...getSessionOptimisticMessages(sid)];
  let optId = "";
    if (cleanPrompt) {
      const tailOpt = existingOpts[existingOpts.length - 1];
      if (tailOpt && tailOpt.status === "sending" && tailOpt.normText === normPrompt) {
        optId = tailOpt.id;
        if (sendData?.taskId) tailOpt.taskId = sendData.taskId;
        if (rawPayload) tailOpt.rawPayload = rawPayload;
      } else {
      optId = `opt_${Date.now().toString(36)}_${nextOptimisticMsgSeq++}`;
      existingOpts.push({
        id: optId,
        text: cleanPrompt,
        normText: normPrompt,
        baseLastSeq: lastRealSeq,
        createdAtMs: Date.now(),
        createdAtIso: new Date().toISOString(),
        taskId: sendData?.taskId || "",
        status: "sending",
        errorMessage: "",
        rawPayload: rawPayload || { prompt: cleanPrompt },
      });
    }
    setSessionOptimisticMessages(sid, existingOpts);
  }

  const baseUpdated = {
    ...cur,
    status: "running",
    lastError: "",
    lastErrorTaskId: "",
    canStop,
    stopMode,
    remoteStopSupported,
    pendingQuestion: null,
    ...(sendData?.taskId ? { activeTaskId: sendData.taskId } : {}),
    ...(sendData?.transport ? { transport: sendData.transport } : {}),
    timeline: prevRealTimeline,
  };
  const updated = reconcileOptimisticWithServer(sid, baseUpdated);
  state.selectedAskOptionsBySession.delete(sid);
  state.activeDetail = updated;
  state.stopping = false;
  putDetailCache(sid, { session: updated });

  const listIdx = state.sessions.findIndex((s) => s.id === sid);
  if (listIdx >= 0) {
    state.sessions[listIdx] = {
      ...state.sessions[listIdx],
      status: "running",
      lastError: "",
      canStop,
      stopMode,
      remoteStopSupported,
      updatedAt: new Date().toISOString(),
    };
  }
  scheduleAdaptiveBackupPoll();
  return optId;
}

function applySessionDelta(delta) {
  if (!delta || !delta.sessionId || delta.sessionId !== state.selectedId) return;
  clearTimeout(postSendFallbackTimer);
  postSendFallbackTimer = null;
  const cur = state.activeDetail;
  if (!cur || cur.id !== delta.sessionId) {
    void syncVisibleCockpitState({ reason: "delta_init" });
    return;
  }

  const tailItems = Array.isArray(delta.tailItems) ? delta.tailItems : [];
  const prevTimeline = (Array.isArray(cur.timeline) ? cur.timeline : []).filter((t) => !t?._optimistic);
  let nextTimeline = prevTimeline;

  if (tailItems.length > 0) {
    const firstTailSeq = Number(tailItems[0]?.seq || 0);
    const prevLastSeq = Number(prevTimeline[prevTimeline.length - 1]?.seq || 0);
    if (firstTailSeq > 0 && prevLastSeq > 0 && firstTailSeq > prevLastSeq + 1) {
      void fetchSessionDetail(delta.sessionId, { silent: true }).then((res) => {
        if (res && !res.unchanged && !res.aborted && state.selectedId === delta.sessionId) {
          patchLiveRegions({ timelineChanged: true });
        }
      });
      return;
    }
    if (firstTailSeq > 0) {
      const prefix = prevTimeline.filter((t) => Number(t?.seq || 0) < firstTailSeq);
      nextTimeline = [...prefix, ...tailItems];
    } else {
      nextTimeline = tailItems;
    }
  } else if (Number(delta.totalTurns || 0) === 0) {
    nextTimeline = [];
  }

  const prevStatus = cur.status;
  const nextStatus = delta.status || cur.status;
  const nextStopMode = delta.stopMode || cur.stopMode || "";
  const nextRemoteStopSupported =
    typeof delta.remoteStopSupported === "boolean"
      ? delta.remoteStopSupported
      : cur.remoteStopSupported;
  const nextCanStop =
    delta.canStop !== undefined
      ? Boolean(delta.canStop)
      : nextStatus === "running" || (nextStatus === "waiting" && cur.engine === "antigravity")
      ? Boolean(cur.canStop)
      : false;
  if (nextStatus !== "running" && nextStatus !== "waiting") {
    state.stopping = false;
  }
  const nextPendingQuestion =
    nextStatus === "waiting"
      ? delta.pendingQuestion !== undefined
        ? delta.pendingQuestion
        : cur.pendingQuestion ?? null
      : null;
  if (!nextPendingQuestion || (cur.pendingQuestion?.stepId || "") !== (nextPendingQuestion?.stepId || "")) {
    state.selectedAskOptionsBySession.delete(delta.sessionId);
  }
  const wasColdDeepLinkPending = Boolean(cur._coldDeepLinkPending);
  const effectiveOldest = Number(nextTimeline[0]?.seq || cur.oldestSeq || delta.oldestSeq || 0);
  const nextLastError =
    nextStatus === "error"
      ? String(delta.lastError !== undefined ? delta.lastError : cur.lastError || "")
      : "";
  const nextLastErrorTaskId =
    nextStatus === "error"
      ? String(delta.lastErrorTaskId !== undefined ? delta.lastErrorTaskId : cur.lastErrorTaskId || "")
      : "";
  const rawUpdated = {
    ...cur,
    _coldDeepLinkPending: false,
    status: nextStatus,
    version: delta.version || cur.version,
    lastError: nextLastError,
    lastErrorTaskId: nextLastErrorTaskId,
    ...(delta.activeTaskId ? { activeTaskId: delta.activeTaskId } : {}),
    canReply: delta.canReply !== undefined ? Boolean(delta.canReply) : cur.canReply,
    canStop: nextCanStop,
    ...(nextStopMode ? { stopMode: nextStopMode } : {}),
    ...(typeof nextRemoteStopSupported === "boolean" ? { remoteStopSupported: nextRemoteStopSupported } : {}),
    pendingPermission: delta.pendingPermission ?? null,
    pendingQuestion: nextPendingQuestion,
    queuedCount: Number(delta.queuedCount ?? cur.queuedCount ?? 0),
    queuedItems: Array.isArray(delta.queuedItems) ? delta.queuedItems : cur.queuedItems || [],
    totalTurns: Number(delta.totalTurns ?? nextTimeline.length),
    oldestSeq: effectiveOldest,
    newestSeq: Number(delta.newestSeq || nextTimeline[nextTimeline.length - 1]?.seq || 0),
    hasOlder: effectiveOldest > 1,
    olderCount: effectiveOldest > 1 ? Math.max(0, effectiveOldest - 1) : 0,
    timeline: nextTimeline,
  };
  const updated = reconcileOptimisticWithServer(delta.sessionId, rawUpdated);
  state.activeDetail = updated;
  putDetailCache(delta.sessionId, { session: updated });
  if (wasColdDeepLinkPending) {
    clearColdDeepLinkRetry();
    void fetchSessionDetail(delta.sessionId, { silent: true, forceFresh: true }).then((res) => {
      if (res?.session && state.selectedId === delta.sessionId) {
        patchLiveRegions({ timelineChanged: true });
      }
    });
  }

  const listIdx = state.sessions.findIndex((s) => s.id === delta.sessionId);
  if (listIdx >= 0) {
    const existingListSess = state.sessions[listIdx];
    if (
      existingListSess.status !== updated.status ||
      Boolean(existingListSess.canStop) !== Boolean(updated.canStop) ||
      String(existingListSess.stopMode || "") !== String(updated.stopMode || "") ||
      Number(existingListSess.queuedCount || 0) !== Number(updated.queuedCount || 0)
    ) {
      if (state.listRefreshPaused) {
        state.pendingListPatch = true;
      } else {
        state.sessions[listIdx] = {
          ...existingListSess,
          status: updated.status,
          canStop: updated.canStop,
          ...(updated.stopMode ? { stopMode: updated.stopMode } : {}),
          ...(typeof updated.remoteStopSupported === "boolean"
            ? { remoteStopSupported: updated.remoteStopSupported }
            : {}),
          queuedCount: updated.queuedCount,
          pendingPermission: updated.pendingPermission,
        };
        patchSessionListOnly();
      }
    }
  }

  patchLiveRegions({ timelineChanged: true, incremental: true });
  if (prevStatus !== updated.status) {
    scheduleAdaptiveBackupPoll();
    if (isAndroidMobileShell()) {
      const sessTitle = updated.title || state.serverName || "LocalMCP";
      const hadApproval = Boolean(cur.pendingPermission || cur.pendingQuestion);
      const hasApproval = Boolean(updated.pendingPermission || updated.pendingQuestion);
      if (hasApproval && !hadApproval) {
        const approvalText =
          updated.pendingPermission?.title ||
          updated.pendingPermission?.command ||
          updated.pendingQuestion?.question ||
          "Agent task waiting for approval";
        notifyMobileSystem({
          title: sessTitle,
          body: String(approvalText).slice(0, 140),
          sessionId: updated.id,
          kind: "approval",
        });
      } else if (prevStatus === "running" && updated.status !== "running" && updated.status !== "waiting") {
        notifyMobileSystem({
          title: sessTitle,
          body: updated.status === "error" ? "Task ended with error" : "Task completed",
          sessionId: updated.id,
          kind: updated.status === "error" ? "error" : "done",
        });
      }
    }
  }
}

function clearPendingWsPings() {
  for (const [, entry] of pendingWsPings.entries()) {
    clearTimeout(entry.timer);
    try {
      entry.resolve(null);
    } catch {}
  }
  pendingWsPings.clear();
}

function scheduleLiveHeartbeat() {
  clearTimeout(livePingTimer);
  livePingTimer = null;
  if (!state.authenticated || !isLiveTransportOpen()) return;
  const p2pUp = liveP2p.isActive();
  const intervalMs = p2pUp
    ? (document.hidden ? P2P_HEARTBEAT_HIDDEN_MS : P2P_HEARTBEAT_VISIBLE_MS)
    : (document.hidden ? WS_HEARTBEAT_HIDDEN_MS : WS_HEARTBEAT_VISIBLE_MS);
  livePingTimer = setTimeout(async () => {
    livePingTimer = null;
    if (!state.authenticated || !isLiveTransportOpen()) return;
    if (liveP2p.isActive()) {
      await measurePreferredLinkPing(3000, { record: true });
    } else if (liveMode === "ws") {
      await measureWsPing(5000);
    } else {
      await measureHttpPing();
    }
    scheduleLiveHeartbeat();
  }, intervalMs);
}

function scheduleLiveReconnect() {
  clearTimeout(liveReconnectTimer);
  if (!state.authenticated) return;
  const stepIdx = Math.min(liveReconnectAttempts, RECONNECT_BACKOFF_STEPS_MS.length - 1);
  const baseDelay = RECONNECT_BACKOFF_STEPS_MS[stepIdx];
  const jitterRatio = 0.75 + Math.random() * 0.5;
  const delay = Math.max(200, Math.round(baseDelay * jitterRatio));
  liveReconnectAttempts += 1;
  liveReconnectTimer = setTimeout(() => {
    liveReconnectTimer = null;
    if (!state.authenticated) return;
    startLiveTransport();
  }, delay);
}

function severZombieTransportAndRecover(reason = "ws_watchdog") {
  closeActiveSocketsOnly();
  state.transportState = "reconnecting";
  armNetworkGraceAlertTimer();
  patchNetworkStatusPill();
  liveReconnectAttempts = 0;
  clearTimeout(liveReconnectTimer);
  liveReconnectTimer = null;
  if (isEmbeddedAndroidShell()) {
    void probeAndSwitchMobileEndpoint({ reason });
  }
  startLiveTransport();
  void syncVisibleCockpitState({ reason });
}

function startLiveWatchdog() {
  clearInterval(liveWatchdogTimer);
  watchdogProbeInflight = false;
  liveWatchdogTimer = setInterval(() => {
    if (!state.authenticated || document.hidden || watchdogProbeInflight) return;
    const silentMs = Date.now() - liveLastMessageAt;
    const hasActive = hasAnyActiveSession();
    const pingTimeoutMs = hasActive ? ACTIVE_WATCHDOG_PING_MS : 3500;

    if (hasActive && silentMs > ACTIVE_STREAM_SILENCE_MS) {
      watchdogProbeInflight = true;
      void (async () => {
        try {
          if (liveP2p.isActive()) {
            const p2pPing = await liveP2p.measurePing(pingTimeoutMs);
            if (p2pPing) {
              liveLastMessageAt = Date.now();
              return;
            }
            if (!isLiveTransportOpen()) {
              severZombieTransportAndRecover("ws_watchdog");
              return;
            }
          }
          if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
            const rtt = await measureWsPing(pingTimeoutMs, { record: true, severOnTimeout: true });
            if (rtt !== null) {
              liveLastMessageAt = Date.now();
              return;
            }
            if (state.authenticated) {
              severZombieTransportAndRecover("ws_watchdog");
            }
            return;
          }
          if (liveMode === "sse" && liveSse && liveSse.readyState === 1) {
            const rtt = await measureHttpPing({ timeoutMs: pingTimeoutMs, record: true });
            if (rtt !== null) {
              liveLastMessageAt = Date.now();
              return;
            }
            if (liveMode === "sse" && state.authenticated) {
              closeActiveSocketsOnly();
              startSseFallback();
              void syncVisibleCockpitState({ reason: "sse_watchdog" });
            }
            return;
          }
          if (!isLiveTransportOpen()) {
            void syncVisibleCockpitState({ reason: "poll" });
            if (!liveReconnectTimer) {
              startLiveTransport();
            }
          }
        } finally {
          watchdogProbeInflight = false;
        }
      })();
      return;
    }

    if (liveP2p.isActive() && silentMs > 25_000) {
      watchdogProbeInflight = true;
      void liveP2p.measurePing(3500).finally(() => {
        watchdogProbeInflight = false;
      });
    } else if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN && silentMs > 30_000) {
      watchdogProbeInflight = true;
      void measureWsPing(3500, { severOnTimeout: true })
        .then((rtt) => {
          if (rtt === null && state.authenticated) {
            severZombieTransportAndRecover("ws_watchdog");
          }
        })
        .finally(() => {
          watchdogProbeInflight = false;
        });
    } else if (liveMode === "sse" && liveSse && liveSse.readyState === 1 && silentMs > 32_000) {
      watchdogProbeInflight = true;
      void measureHttpPing({ timeoutMs: 3500, record: true })
        .then((rtt) => {
          if (rtt === null && liveMode === "sse" && state.authenticated) {
            closeActiveSocketsOnly();
            startSseFallback();
            void syncVisibleCockpitState({ reason: "sse_watchdog" });
          }
        })
        .finally(() => {
          watchdogProbeInflight = false;
        });
    }
  }, WATCHDOG_INTERVAL_MS);
}

function syncLiveSubscription({ forceCatchup = false } = {}) {
  if (!state.authenticated) return;
  const payload = buildCurrentSubscriptionPayload({ forceCatchup });
  const changed =
    forceCatchup ||
    payload.sessionId !== liveSubscribed.sessionId ||
    payload.terminalId !== liveSubscribed.terminalId ||
    payload.workspaceCwd !== liveSubscribed.workspaceCwd;
  if (!changed) return;

  if (liveP2p.isActive()) {
    liveSubscribed = {
      sessionId: payload.sessionId,
      terminalId: payload.terminalId,
      workspaceCwd: payload.workspaceCwd,
    };
    state.netStats.subscribeCount += 1;
    syncNetMetricsSnapshot();
    if (liveP2p.sendJson({ type: "subscribe", ...payload })) {
      return;
    }
  }

  if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
    liveSubscribed = {
      sessionId: payload.sessionId,
      terminalId: payload.terminalId,
      workspaceCwd: payload.workspaceCwd,
    };
    state.netStats.subscribeCount += 1;
    syncNetMetricsSnapshot();
    try {
      liveWs.send(JSON.stringify({ type: "subscribe", ...payload }));
    } catch {}
    return;
  }

  if (liveMode === "sse" && liveSse && liveSse.readyState === 1 && state.transportClientId) {
    liveSubscribed = {
      sessionId: payload.sessionId,
      terminalId: payload.terminalId,
      workspaceCwd: payload.workspaceCwd,
    };
    state.netStats.subscribeCount += 1;
    syncNetMetricsSnapshot();
    void unifiedFetch(toActiveDeviceUiUrl("/api/ui/stream/subscribe"), {
      method: "POST",
      body: JSON.stringify({ clientId: state.transportClientId, ...payload }),
    })
      .then((res) => {
        if (res.status === 404 && liveMode === "sse") {
          startSseFallback();
        }
      })
      .catch(() => {});
    return;
  }

  if (!liveWs && !liveSse && !liveReconnectTimer) {
    startLiveTransport();
  }
}

async function handleLiveServerMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  liveLastMessageAt = Date.now();

  if (
    msg.type === "webrtc_answer" ||
    msg.type === "webrtc_ice" ||
    msg.type === "webrtc_error" ||
    msg.type === "p2p_downgraded"
  ) {
    void liveP2p.handleSignalMessage(msg);
    return;
  }

  if (msg.type === "pong") {
    const entry = msg.ts !== undefined && msg.ts !== null ? pendingWsPings.get(msg.ts) : null;
    if (entry) {
      clearTimeout(entry.timer);
      pendingWsPings.delete(msg.ts);
      const rtt = Math.max(1, Math.round(nowPerfMs() - entry.t0));
      if (entry.record !== false) {
        recordNetworkRtt(rtt);
      }
      entry.resolve(rtt);
    }
    return;
  }

  if (msg.type === "subscribed") {
    liveSubscribed = {
      sessionId: String(msg.sessionId || ""),
      terminalId: String(msg.terminalId || ""),
      workspaceCwd: String(msg.workspaceCwd || ""),
    };
    syncNetMetricsSnapshot();
    return;
  }

  if (document.hidden && msg.type !== "auth_revoked") return;

  if (msg.uiVersion && CLIENT_UI_VERSION && msg.uiVersion !== CLIENT_UI_VERSION) {
    void checkUiVersionUpdate(msg.uiVersion);
  }
  if (msg.type === "connected") {
    if (msg.renewedToken) {
      notifyMobileTokenRenewed(msg.renewedToken, msg.expiresAt);
    }
    if (msg.clientId) state.transportClientId = String(msg.clientId);
    if (msg.transport === "ws" || msg.transport === "sse") {
      liveMode = msg.transport;
      state.transportMode = msg.transport;
      state.netStats.transportMode = msg.transport;
    }
    if (msg.webrtc && typeof msg.webrtc === "object") {
      liveWebRtcEnabled = msg.webrtc.enabled !== false;
      liveWebRtcIceServers = Array.isArray(msg.webrtc.iceServers) ? msg.webrtc.iceServers : [];
    }
    liveSubscribed = {
      sessionId: String(msg.sessionId || ""),
      terminalId: String(msg.terminalId || ""),
      workspaceCwd: String(msg.workspaceCwd || ""),
    };
    liveReconnectAttempts = 0;
    clearNetworkGraceAlert({ patch: true });
    scheduleAdaptiveBackupPoll();
    syncLiveSubscription();
    if (msg.transport === "ws" && liveWebRtcEnabled) {
      liveP2p.resetRetries();
      scheduleWebRtcUpgrade(150);
    }
    if (
      state.selectedId &&
      (!state.activeDetail ||
        state.activeDetail.id !== state.selectedId ||
        state.activeDetail._coldDeepLinkPending)
    ) {
      void syncVisibleCockpitState({ reason: "sse_reconnect" });
    }
    return;
  }
  if (msg.type === "auth_revoked") {
    if (!isRemoteDeviceSelected()) {
      handleAuthExpired("auth_revoked");
    }
    return;
  }
  if (
    (msg.type === "peer_paired" || msg.type === "peer_updated" || msg.type === "peer_revoked" || msg.type === "peer_link_state") &&
    !isRemoteDeviceSelected()
  ) {
    void refreshWebPeers({ silent: true, renderAfter: true });
    return;
  }
  if (msg.type === "session_delta") {
    applySessionDelta(msg);
    return;
  }
  if (msg.type === "shell_output" || msg.type === "shell_exit" || msg.type === "shell_state") {
    if (msg.type === "shell_output" && Array.isArray(msg.chunks) && msg.shellId === state.activeShellId) {
      if (msg.shell) {
        const idx = state.shells.findIndex((s) => s.id === msg.shellId);
        if (idx >= 0) state.shells[idx] = msg.shell;
        else state.shells.push(msg.shell);
      }
      const prev = msg.truncated ? [] : state.shellChunksById.get(msg.shellId) || [];
      const prevSeq = Number(state.shellSeqById.get(msg.shellId) || 0);
      const fresh = msg.chunks.filter((c) => Number(c?.seq || 0) > prevSeq || msg.truncated);
      if (fresh.length > 0 || msg.truncated) {
        state.shellChunksById.set(msg.shellId, [...prev, ...fresh].slice(-800));
      }
      if (Number.isFinite(Number(msg.seq))) {
        state.shellSeqById.set(msg.shellId, Number(msg.seq));
      }
      if (state.rightPanelOpen && state.rightTab === "shell") {
        patchShellViewportOnly();
      }
      return;
    }
    if (state.rightPanelOpen && state.rightTab === "shell") {
      if (msg.type === "shell_state") {
        await loadShellList({ autoSelect: true });
        patchRightPane();
      } else if (msg.shellId && msg.shellId === state.activeShellId) {
        await fetchShellOutput(msg.shellId);
      }
    }
    return;
  }
  if (typeof msg.type === "string" && msg.type.startsWith("peer_")) {
    void refreshWebPeers({ silent: true, renderAfter: true });
    if (state.showPeersModal) {
      void loadWebPeersMgmtState({ renderAfter: true });
    }
    return;
  }
  if (
    typeof msg.type === "string" &&
    (msg.type.startsWith("room_") || msg.type === "bot_templates_updated")
  ) {
    if (msg.type === "room_deleted" || (msg.type === "room_updated" && msg.action === "deleted")) {
      const delId = String(msg.roomId || "").trim();
      if (delId) {
        state.rooms = (state.rooms || []).filter((r) => r.id !== delId);
        if (state.activeRoomId === delId) {
          state.activeRoomId = "";
          state.activeRoomDetail = null;
          state.roomRenamingId = "";
          state.roomDeleteConfirmId = "";
          state.rightPanelOpen = false;
          state.mobileDetailOpen = false;
          render();
          return;
        }
      }
      void refreshRoomsList({ silent: true });
      return;
    }
    void refreshRoomsList({ silent: true });
    if (state.activeRoomId && (!msg.roomId || msg.roomId === state.activeRoomId)) {
      void loadRoomDetailById(state.activeRoomId, { silent: true });
    }
    return;
  }
  if (msg.type === "question_created" || msg.type === "question_answered") {
    if (msg.type === "question_created" && msg.question) {
      const bridge = getMobileBridge();
      if (bridge && typeof bridge.notify === "function") {
        try {
          bridge.notify(
            String(msg.question.title || "Action Required"),
            String(msg.question.contextSummary || msg.question.callerAgent || "Tap to answer"),
            String(msg.question.sessionKey || msg.question.roomId || ""),
            "ask_user"
          );
        } catch {}
      }
    }
    void refreshPendingQuestions({ silent: true });
    if (state.activeRoomId && (!msg.roomId || msg.roomId === state.activeRoomId)) {
      void loadRoomDetailById(state.activeRoomId, { silent: true });
    }
    return;
  }
  if (msg.type === "global_policy_updated" && msg.policy) {
    state.globalPolicy = msg.policy;
    if (state.mobileTab === "me") {
      patchSessionListOnly({ force: true });
    }
    return;
  }
  if (msg.type === "session_chain_updated") {
    void refreshSessionsSlice({ background: true });
    if (
      state.selectedId &&
      (state.selectedId === msg.prevSessionKey || state.selectedId === msg.nextSessionKey)
    ) {
      const targetId = msg.nextSessionKey || state.selectedId;
      state.selectedId = targetId;
      void fetchSessionDetail(targetId, { silent: true, forceFresh: true }).then((dRes) => {
        if (dRes && !dRes.unchanged && !dRes.aborted && state.selectedId === targetId) {
          patchLiveRegions({ timelineChanged: true });
        }
      });
    }
    return;
  }
  const reason = msg.type === "pulse" ? "pulse" : "event";
  await syncVisibleCockpitState({ reason });
}

async function refreshPendingQuestions({ silent = false } = {}) {
  const res = await apiFetch("/api/ui/questions?limit=50");
  if (!res.ok) return;
  state.pendingQuestions = Array.isArray(res.data?.questions) ? res.data.questions : [];
  state.pendingQuestionCount = Number(
    res.data?.pendingCount ?? state.pendingQuestions.filter((q) => q.status === "pending").length
  );
  patchMobileBottomNavOnly();
  if (state.mobileTab === "me" && state.meSubView === "automation") {
    patchSessionListOnly({ force: true });
  }
  if (state.activeRoomId && state.activeRoomDetail) {
    patchDetailPaneOnly();
  } else if (state.activeDetail) {
    const permEl = document.getElementById("permission-region");
    if (permEl) permEl.innerHTML = renderPermissionAndAskBannerMarkup(state.activeDetail);
  }
}

async function loadAllRoomTriggersForAutomation() {
  const rooms = Array.isArray(state.rooms) ? state.rooms : [];
  for (const r of rooms.slice(0, 12)) {
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(r.id)}/triggers`);
    if (res.ok && Array.isArray(res.data?.triggers)) {
      state.allRoomsTriggers.set(r.id, res.data.triggers);
    }
  }
  if (state.mobileTab === "me" && state.meSubView === "automation") {
    patchSessionListOnly({ force: true });
  }
}

function hasAnyUpdateAvailable() {
  const upd = state.updateStatus;
  if (upd && upd.policy !== "disabled" && (upd.state === "available" || upd.state === "ready_to_restart")) {
    return true;
  }
  return Boolean(isEmbeddedAndroidShell() && hasNativeAppUpdateAvailable());
}

function patchMobileBottomNavOnly() {
  const nav = document.getElementById("mobile-bottom-nav");
  if (nav) {
    const html = renderMobileBottomNavMarkup({
      activeTab: state.mobileTab,
      pendingQuestionCount: state.pendingQuestionCount,
      hasUpdateAvailable: hasAnyUpdateAvailable(),
      copy: roomCopy(),
      icons: ICONS,
    });
    const tmp = document.createElement("div");
    tmp.innerHTML = html.trim();
    if (tmp.firstElementChild) {
      nav.replaceWith(tmp.firstElementChild);
    }
  }
  const rail = document.getElementById("desktop-left-rail");
  if (rail) {
    const html = renderDesktopLeftRailMarkup({
      activeTab: state.mobileTab,
      pendingQuestionCount: state.pendingQuestionCount,
      hasUpdateAvailable: hasAnyUpdateAvailable(),
      copy: roomCopy(),
      icons: ICONS,
    });
    const tmp = document.createElement("div");
    tmp.innerHTML = html.trim();
    if (tmp.firstElementChild) {
      rail.replaceWith(tmp.firstElementChild);
    }
  }
}

function handleBrandHomeTap() {
  state.mobileTopMenuOpen = false;
  state.mobileQuickAddOpen = false;
  state.openCombo = "";
  if (state.mobileDetailOpen) {
    enterBackToListState({ useRender: false });
    state.mobileTab = "messages";
    render();
    return;
  }
  if (isPhoneViewport() && state.mobileTab !== "messages") {
    state.mobileTab = "messages";
    render();
    return;
  }
  state.deviceSelectorOpen = !state.deviceSelectorOpen;
  patchDeviceSwitcherOnly();
}

window.__lmcpOnBrandHomeTap = handleBrandHomeTap;

function roomCopy() {
  return wbCopy().rooms || {};
}

async function refreshRoomsList({ silent = false } = {}) {
  try {
    const res = await apiFetch("/api/ui/rooms");
    if (!res.ok) return;
    if (Array.isArray(res.data?.rooms)) state.rooms = res.data.rooms;
    if (Array.isArray(res.data?.templates)) state.botTemplates = res.data.templates;
    const scopeSlot = document.getElementById("room-scope-slot");
    if (scopeSlot) {
      scopeSlot.innerHTML = renderRoomScopeBarMarkup({
        scope: state.listScope,
        roomCount: state.rooms.length,
        copy: roomCopy(),
        icons: ICONS,
      });
    }
    patchSessionListOnly({ force: true });
    schedulePersistBootSnapshot();
    if (!silent && state.roomModal === "templates") {
      render();
    }
  } catch {}
}

async function loadRoomDetailById(roomId, { silent = false } = {}) {
  const cleanId = String(roomId || "").trim();
  if (!cleanId) return null;
  let res = null;
  try {
    res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(cleanId)}`);
  } catch {
    if (!silent) pushToast("Room load failed", true);
    return null;
  }
  if (!res.ok) {
    if (!silent) pushToast(res.data?.error || "Room load failed", true);
    return null;
  }
  const detailObj = {
    room: res.data.room,
    members: res.data.members || [],
    messages: res.data.messages || [],
    triggers: res.data.triggers || [],
    activeChains: res.data.activeChains || [],
  };
  putRoomDetailCache(cleanId, detailObj);
  if (state.activeRoomId === cleanId) {
    state.activeRoomDetail = detailObj;
    const idx = state.rooms.findIndex((r) => r.id === cleanId);
    if (idx >= 0 && res.data.room) state.rooms[idx] = res.data.room;
    else if (res.data.room) state.rooms.unshift(res.data.room);
    patchDetailPaneOnly();
    if (state.rightPanelOpen) patchRightPane();
    patchSessionListOnly({ force: true });
  }
  schedulePersistBootSnapshot();
  return res.data;
}

async function selectRoomById(roomId) {
  const cleanId = String(roomId || "").trim();
  if (!cleanId) return;
  if (state.roomSending && state.roomSendingId && state.roomSendingId !== cleanId) {
    state.roomSending = false;
    state.roomSendingId = "";
  }
  state.activeRoomId = cleanId;
  state.selectedId = "";
  state.activeDetail = null;
  state.returnToRoomId = "";
  state.roomMasterMenuOpen = false;
  state.roomMentionOpen = false;
  state.roomRenamingId = "";
  state.roomDeleteConfirmId = "";
  state.tabletDrawerOpen = false;
  state.mobileDetailOpen = true;
  const cachedRoom = getRoomDetailCache(cleanId);
  if (cachedRoom) {
    state.activeRoomDetail = cachedRoom;
    render();
    await loadRoomDetailById(cleanId, { silent: true });
    return;
  }
  if (!state.activeRoomDetail || state.activeRoomDetail.room?.id !== cleanId) {
    const summary = state.rooms.find((r) => r.id === cleanId);
    state.activeRoomDetail = {
      room: summary || { id: cleanId, title: cleanId },
      members: [],
      messages: [],
      triggers: [],
      activeChains: [],
    };
  }
  render();
  await loadRoomDetailById(cleanId);
}

function insertRoomMentionToken(token) {
  const roomId = state.activeRoomId;
  if (!roomId || !token) return;
  const inp = document.getElementById("room-composer-input");
  const cur = String(inp ? inp.value : state.roomDraftById.get(roomId) || "");
  let next = "";
  if (/(?:^|\s)@[^\s]*$/.test(cur)) {
    next = cur.replace(/@[^\s]*$/, `${token} `);
  } else {
    next = `${cur}${cur && !/\s$/.test(cur) ? " " : ""}${token} `;
  }
  state.roomDraftById.set(roomId, next);
  state.roomMentionOpen = false;
  state.roomMentionQuery = "";
  patchDetailPaneOnly();
  const nextInp = document.getElementById("room-composer-input");
  if (nextInp) {
    nextInp.value = next;
    nextInp.focus();
    nextInp.setSelectionRange(next.length, next.length);
  }
}

function closeActiveSocketsOnly() {
  clearTimeout(wsHandshakeTimer);
  wsHandshakeTimer = null;
  clearPendingWsPings();
  clearTimeout(liveWebRtcUpgradeTimer);
  liveWebRtcUpgradeTimer = null;
  liveP2p.destroy();
  clearTimeout(liveInitialPingTimer);
  liveInitialPingTimer = null;
  clearTimeout(livePingTimer);
  livePingTimer = null;
  if (liveWs) {
    const oldWs = liveWs;
    liveWs = null;
    try {
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onerror = null;
      oldWs.onclose = null;
      oldWs.close(1000);
    } catch {}
  }
  if (liveSse) {
    const oldSse = liveSse;
    liveSse = null;
    try {
      oldSse.onopen = null;
      oldSse.onmessage = null;
      oldSse.onerror = null;
      oldSse.close();
    } catch {}
  }
}

function connectWebSocket() {
  closeActiveSocketsOnly();
  if (!state.authenticated || !wsSupported) {
    startSseFallback();
    return;
  }
  liveMode = "ws";
  state.transportMode = "ws";
  state.netStats.transportMode = "ws";
  state.transportState = liveHadConnectedOnce ? "reconnecting" : "connecting";
  liveLastMessageAt = Date.now();
  let openedThisAttempt = false;

  try {
    const sub = buildCurrentSubscriptionPayload();
    liveSubscribed = {
      sessionId: sub.sessionId,
      terminalId: sub.terminalId,
      workspaceCwd: sub.workspaceCwd,
    };
    const wsProtocols = buildWsProtocols();
    const ws = wsProtocols
      ? new WebSocket(buildWsStreamUrl(), wsProtocols)
      : new WebSocket(buildWsStreamUrl());
    liveWs = ws;

    const handleWsDown = () => {
      if (liveWs !== ws) return;
      clearTimeout(wsHandshakeTimer);
      wsHandshakeTimer = null;
      liveWs = null;
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch {}
      clearTimeout(liveWebRtcUpgradeTimer);
      liveWebRtcUpgradeTimer = null;
      liveP2p.downgrade("ws_down", { notifyServer: false, scheduleRetry: false });
      clearPendingWsPings();
      clearTimeout(livePingTimer);
      livePingTimer = null;

      if (!openedThisAttempt && !wsEverOpened && !isRemoteDeviceSelected()) {
        wsSupported = false;
        startSseFallback();
        return;
      }

      if (!openedThisAttempt) {
        wsConsecutiveOpenFailures += 1;
        if (wsConsecutiveOpenFailures >= 2) {
          startSseFallback();
          return;
        }
      }

      state.transportState = "reconnecting";
      armNetworkGraceAlertTimer();
      patchNetworkStatusPill();
      scheduleAdaptiveBackupPoll();
      scheduleLiveReconnect();
    };

    clearTimeout(wsHandshakeTimer);
    wsHandshakeTimer = setTimeout(() => {
      wsHandshakeTimer = null;
      if (liveWs !== ws || openedThisAttempt) return;
      handleWsDown();
    }, WS_HANDSHAKE_TIMEOUT_MS);

    ws.onopen = () => {
      if (liveWs !== ws) return;
      clearTimeout(wsHandshakeTimer);
      wsHandshakeTimer = null;
      openedThisAttempt = true;
      wsEverOpened = true;
      wsConsecutiveOpenFailures = 0;
      liveLastMessageAt = Date.now();
      state.transportState = "open";
      state.transportMode = "ws";
      state.netStats.transportMode = "ws";
      state.netStats.wsOpenCount += 1;
      const wasReconnect = liveHadConnectedOnce;
      liveHadConnectedOnce = true;
      if (wasReconnect) state.netStats.reconnectCount += 1;
      liveReconnectAttempts = 0;
      clearTimeout(liveReconnectTimer);
      liveReconnectTimer = null;
      clearNetworkGraceAlert({ patch: false });
      patchNetworkStatusPill();
      scheduleAdaptiveBackupPoll();
      scheduleInitialBaselinePing(450);
      scheduleLiveHeartbeat();
      syncLiveSubscription();
      if (wasReconnect && !document.hidden) {
        void syncVisibleCockpitState({ reason: "sse_reconnect" });
      }
    };

    ws.onmessage = (ev) => {
      if (liveWs !== ws) return;
      try {
        const msg = JSON.parse(ev.data || "{}");
        void handleLiveServerMessage(msg);
      } catch {}
    };

    ws.onerror = () => {
      // Wait for onclose or handshake timeout when CONNECTING hangs; handleWsDown manages fallback/retry.
    };
    ws.onclose = handleWsDown;
    startLiveWatchdog();
  } catch {
    clearTimeout(wsHandshakeTimer);
    wsHandshakeTimer = null;
    if (!wsEverOpened) {
      wsSupported = false;
      startSseFallback();
      return;
    }
    armNetworkGraceAlertTimer();
    scheduleLiveReconnect();
  }
  scheduleAdaptiveBackupPoll();
}

function startSseFallback() {
  closeActiveSocketsOnly();
  if (!state.authenticated) return;
  try {
    liveMode = "sse";
    state.transportMode = "sse";
    state.netStats.transportMode = "sse";
    sseClientId = `sse_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    state.transportClientId = sseClientId;
    const sub = buildCurrentSubscriptionPayload();
    liveSubscribed = {
      sessionId: sub.sessionId,
      terminalId: sub.terminalId,
      workspaceCwd: sub.workspaceCwd,
    };
    liveLastMessageAt = Date.now();
    state.transportState = liveHadConnectedOnce ? "reconnecting" : "connecting";
    let sseOpenedThisAttempt = false;
    const openSseSource = (streamUrl, withCredentials) => {
      const src = withCredentials
        ? new EventSource(streamUrl, { withCredentials: true })
        : new EventSource(streamUrl);
      liveSse = src;

      src.onopen = () => {
        if (liveSse !== src) return;
        sseOpenedThisAttempt = true;
        liveLastMessageAt = Date.now();
        state.transportState = "open";
        state.transportMode = "sse";
        state.netStats.transportMode = "sse";
        state.netStats.sseOpenCount += 1;
        const wasReconnect = liveHadConnectedOnce;
        liveHadConnectedOnce = true;
        if (wasReconnect) state.netStats.reconnectCount += 1;
        liveReconnectAttempts = 0;
        wsConsecutiveOpenFailures = 0;
        clearTimeout(liveReconnectTimer);
        liveReconnectTimer = null;
        clearNetworkGraceAlert({ patch: false });
        patchNetworkStatusPill();
        scheduleAdaptiveBackupPoll();
        scheduleInitialBaselinePing(450);
        scheduleLiveHeartbeat();
        if (wasReconnect && !document.hidden) {
          void syncVisibleCockpitState({ reason: "sse_reconnect" });
        }
      };

      src.onerror = () => {
        if (liveSse !== src) return;
        try {
          src.close();
        } catch {}
        liveSse = null;
        clearTimeout(livePingTimer);
        livePingTimer = null;
        if (!sseOpenedThisAttempt && wsEverOpened && wsSupported && wsConsecutiveOpenFailures < 2) {
          liveMode = "ws";
          state.transportMode = "ws";
          state.netStats.transportMode = "ws";
        }
        state.transportState = "reconnecting";
        armNetworkGraceAlertTimer();
        patchNetworkStatusPill();
        scheduleAdaptiveBackupPoll();
        scheduleLiveReconnect();
      };

      src.onmessage = (ev) => {
        if (liveSse !== src) return;
        try {
          const msg = JSON.parse(ev.data || "{}");
          void handleLiveServerMessage(msg);
        } catch {}
      };

      startLiveWatchdog();
    };

    const crossOriginMobile = isMobileContainerEnv() && Boolean(getMobileAuthToken());
    if (crossOriginMobile) {
      void apiFetch("/api/ui/ws-ticket", { method: "POST", bypassP2p: true })
        .then((ticketRes) => {
          if (liveMode !== "sse" || !state.authenticated) return;
          const ticket = String(ticketRes?.data?.ticket || "").trim();
          if (!ticket) {
            armNetworkGraceAlertTimer();
            scheduleLiveReconnect();
            return;
          }
          openSseSource(buildSseStreamUrl(sseClientId, ticket), false);
        })
        .catch(() => {
          if (liveMode === "sse" && state.authenticated) {
            armNetworkGraceAlertTimer();
            scheduleLiveReconnect();
          }
        });
    } else {
      openSseSource(buildSseStreamUrl(sseClientId), true);
    }
  } catch {
    armNetworkGraceAlertTimer();
    scheduleLiveReconnect();
  }
  scheduleAdaptiveBackupPoll();
}

function startLiveTransport() {
  if (!state.authenticated) return;
  if (isLiveTransportOpen()) {
    syncLiveSubscription();
    return;
  }
  if (wsSupported && liveMode !== "sse") {
    connectWebSocket();
  } else {
    startSseFallback();
  }
}

function stopLiveTransport() {
  clearTimeout(backupPollTimer);
  backupPollTimer = null;
  clearTimeout(liveReconnectTimer);
  liveReconnectTimer = null;
  clearInterval(liveWatchdogTimer);
  liveWatchdogTimer = null;
  clearTimeout(livePingTimer);
  livePingTimer = null;
  clearTimeout(graceAlertTimer);
  graceAlertTimer = null;
  liveSubscribed = { sessionId: "", terminalId: "", workspaceCwd: "" };
  state.transportClientId = "";
  state.transportState = "idle";
  closeActiveSocketsOnly();
  syncNetMetricsSnapshot();
}

function matchSessionProjectFilter(s, pf) {
  if (pf === "__ungrouped__") return !s.projectKey;
  const pfNorm = String(pf || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const sKey = String(s.projectKey || "").toLowerCase();
  const sPath = String(s.projectPath || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const sCwd = String(s.cwd || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const sProj = String(s.projectName || "").toLowerCase();
  return sKey === pfNorm || sPath === pfNorm || sCwd === pfNorm || sProj === pfNorm;
}

function getArchivedSessionsCount() {
  let count = 0;
  for (const s of state.sessions) {
    if (s && s.archived) count += 1;
  }
  return count;
}

function getFilteredSessions({ includeHidden = false, archivedMode = "" } = {}) {
  const qRaw = state.searchQuery.trim().toLowerCase();
  const qTokens = qRaw ? qRaw.split(/\s+/).filter(Boolean) : [];
  const engSet = isAllEnginesSelected() ? null : new Set(state.engineFilters);
  const projList = isAllProjectsSelected() ? null : state.projectFilters;
  const wantArchived = archivedMode ? archivedMode === "archived" : Boolean(state.showArchived);

  const matched = state.sessions.filter((s) => {
    if (!includeHidden && state.hiddenSessionIds.has(s.id)) return false;
    if (Boolean(s.archived) !== wantArchived) return false;
    if (!wantArchived && state.runningOnly && s.status !== "running") return false;
    if (engSet && !engSet.has(s.engine)) return false;
    if (projList && !projList.some((pf) => matchSessionProjectFilter(s, pf))) return false;
    if (qTokens.length === 0) return true;
    if (s.matchSource === "content" || s.matchSource === "both") return true;
    const hay = `${s.title || ""}\n${s.cwd || ""}\n${s.projectName || ""}\n${s.worktreeName || ""}\n${s.preview || ""}\n${s.engine || ""}\n${s.matchSnippet || ""}`.toLowerCase();
    return qTokens.every((t) => hay.includes(t));
  });

  if (wantArchived) {
    matched.sort((a, b) => (Number(b.archivedAt) || Number(b.updatedAt) || 0) - (Number(a.archivedAt) || Number(a.updatedAt) || 0));
  } else if (matched.some((s) => s.pinned)) {
    matched.sort((a, b) => {
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (pa && pb) {
        const diff = (Number(b.pinnedAt) || 0) - (Number(a.pinnedAt) || 0);
        if (diff !== 0) return diff;
      }
      return 0;
    });
  }
  return matched;
}

function getEngineCounts() {
  if (state.stats?.engineCounts) {
    return state.stats.engineCounts;
  }
  const counts = { all: state.sessions.length };
  for (const s of state.sessions) {
    counts[s.engine] = (counts[s.engine] || 0) + 1;
  }
  return counts;
}

function getSessionCountLabel() {
  const visibleCount = getFilteredSessions().length;
  const hasLocalOnlyFilter = state.hiddenSessionIds.size > 0;
  const filteredTotal =
    !hasLocalOnlyFilter && state.stats?.filteredTotal !== undefined
      ? state.stats.filteredTotal
      : visibleCount;
  const totalCount = state.stats?.totalCount !== undefined ? state.stats.totalCount : state.sessions.length;
  return filteredTotal === totalCount ? String(totalCount) : `${filteredTotal}/${totalCount}`;
}

function getCreateProjectOptions() {
  const opts = [];
  const seen = new Set();
  for (const p of state.projects || []) {
    if (!p?.path) continue;
    const norm = String(p.path).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    opts.push({
      path: p.path,
      name: p.name || shortPath(p.path),
      sub: shortPath(p.path),
      sessionCount: p.sessionCount || 0,
      branch: p.branch || "",
    });
  }
  for (const r of state.allowedRoots || []) {
    const clean = String(r || "").replace(/[\\/]+$/, "");
    if (!clean || /^[a-zA-Z]:$/.test(clean) || clean === "/") continue;
    const norm = clean.replaceAll("\\", "/").toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    opts.push({
      path: r,
      name: shortPath(r),
      sub: r,
      sessionCount: 0,
      branch: "",
    });
  }
  if (opts.length === 0 && state.allowedRoots?.[0]) {
    opts.push({ path: state.allowedRoots[0], name: state.allowedRoots[0], sub: "", sessionCount: 0, branch: "" });
  }
  return opts;
}

function getEngineFilterItems() {
  const counts = getEngineCounts();
  const preferredOrder = [
    "all",
    "antigravity",
    "codex",
    "claude",
    "dsh",
    "zcode",
    "opencode",
    "workbuddy",
    "gemini",
    "cursor",
    "kimi",
    "qwen-code",
    "accio",
    "factory-droid",
    "openclaw",
    "hermes",
    "moonclaw",
    "qoder",
    "copaw",
  ];
  const selectedSet = new Set(state.engineFilters);
  const dynamicExtra = Object.keys(counts).filter(
    (eng) => !preferredOrder.includes(eng) && ((counts[eng] || 0) > 0 || selectedSet.has(eng))
  );
  const candidates = [...preferredOrder, ...dynamicExtra];
  const shown = candidates.filter((eng) => eng === "all" || (counts[eng] || 0) > 0 || selectedSet.has(eng));
  const finalList = shown.length > 1 ? shown : ["all", "dsh", "codex", "claude", "antigravity"];
  return finalList.map((eng) => ({
    id: eng,
    label: engineLabel(eng),
    count: counts[eng] || 0,
  }));
}

function renderComboListMarkup(kind) {
  const q = state.comboQuery.trim().toLowerCase();
  if (kind === "engine") {
    const items = getEngineFilterItems().filter(
      (it) => !q || it.label.toLowerCase().includes(q) || it.id.toLowerCase().includes(q)
    );
    if (items.length === 0) {
      return `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    const allSel = isAllEnginesSelected();
    const engSet = new Set(state.engineFilters);
    return items
      .map((it) => {
        const checked = it.id === "all" ? allSel : engSet.has(it.id);
        return `
          <button type="button" class="combo-item${checked ? " is-active" : ""}" data-action="filter-engine" data-engine="${esc(it.id)}">
            <div class="combo-item-top">
              <span class="combo-item-left">
                <span class="combo-check">${checked ? ICONS.check : ""}</span>
                <span class="combo-item-name">${esc(it.label)}</span>
              </span>
              <span class="combo-item-meta">${it.count}</span>
            </div>
          </button>
        `;
      })
      .join("");
  }

  if (kind === "project") {
    const totalAll = state.stats?.totalCount ?? state.sessions.length;
    const allItem = {
      path: "all",
      name: UI_COPY.session.allProjects || "All Projects",
      sessionCount: totalAll,
      sub: "",
    };
    const items = [
      allItem,
      ...(state.projects || []).map((p) => ({
        path: p.path,
        name: p.name || shortPath(p.path),
        sessionCount: p.sessionCount || 0,
        sub: shortPath(p.path),
      })),
    ].filter(
      (it) =>
        !q ||
        it.name.toLowerCase().includes(q) ||
        String(it.path || "").toLowerCase().includes(q)
    );
    if (items.length === 0) {
      return `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    const allSel = isAllProjectsSelected();
    const projSet = new Set(state.projectFilters);
    return items
      .map((it) => {
        const checked = it.path === "all" ? allSel : projSet.has(it.path);
        return `
          <button type="button" class="combo-item${checked ? " is-active" : ""}" data-action="filter-project" data-project="${esc(it.path)}">
            <div class="combo-item-top">
              <span class="combo-item-left">
                <span class="combo-check">${checked ? ICONS.check : ""}</span>
                <span class="combo-item-name">${esc(it.name)}</span>
              </span>
              ${it.sessionCount > 0 ? `<span class="combo-item-meta">${it.sessionCount}</span>` : ""}
            </div>
            ${it.sub ? `<div class="combo-item-sub" title="${esc(it.path)}">${esc(it.sub)}</div>` : ""}
          </button>
        `;
      })
      .join("");
  }

  if (kind === "create-engine") {
    const launchable = (state.engines || []).filter((e) => e.available);
    const items = launchable.filter(
      (e) => !q || engineLabel(e.engine).toLowerCase().includes(q) || e.engine.toLowerCase().includes(q)
    );
    if (items.length === 0) {
      return `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    return items
      .map(
        (e) => `
          <button type="button" class="combo-item${state.createEngine === e.engine ? " is-active" : ""}" data-action="pick-create-engine" data-engine="${esc(e.engine)}">
            <div class="combo-item-top">
              <span class="combo-item-name">${esc(engineLabel(e.engine))}</span>
              ${e.transport ? `<span class="combo-item-meta">${esc(e.transport)}</span>` : ""}
            </div>
          </button>
        `
      )
      .join("");
  }

  if (kind === "create-project") {
    const items = getCreateProjectOptions().filter(
      (it) =>
        !q ||
        it.name.toLowerCase().includes(q) ||
        String(it.path || "").toLowerCase().includes(q) ||
        String(it.branch || "").toLowerCase().includes(q)
    );
    if (items.length === 0) {
      return `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    return items
      .map(
        (it) => `
          <button type="button" class="combo-item${state.createCwd === it.path ? " is-active" : ""}" data-action="pick-create-cwd" data-path="${esc(it.path)}">
            <div class="combo-item-top">
              <span class="combo-item-name">${esc(it.name)}</span>
              <span class="combo-item-meta">${it.branch ? esc(it.branch) : it.sessionCount > 0 ? String(it.sessionCount) : ""}</span>
            </div>
            ${it.sub ? `<div class="combo-item-sub" title="${esc(it.path)}">${esc(it.sub)}</div>` : ""}
          </button>
        `
      )
      .join("");
  }

  if (kind === "create-model" || kind === "composer-model") {
    const isCreate = kind === "create-model";
    const engine = isCreate ? state.createEngine : state.activeDetail?.engine || "";
    const curVal = isCreate ? state.createModel : getSavedModelPref(engine);
    const cat = resolveEngineCatalog(engine);
    const models = resolveModelOptionsForEngine(engine);
    const defaultRaw = isCreate
      ? cat?.defaultModel || ""
      : state.activeDetail?.usage?.model || cat?.defaultModel || "";
    const normalizedDefaultId = defaultRaw ? normalizeModelIdForCatalog(engine, defaultRaw) : "";
    const normalizedDefaultLow = normalizedDefaultId.toLowerCase();
    const defaultSub = defaultRaw ? modelDisplayLabel(engine, defaultRaw) : "";
    const baseDefaultLabel = UI_COPY.session.modelDefault || "Default";
    const defaultLabel =
      defaultSub && defaultSub !== baseDefaultLabel ? `${baseDefaultLabel} · ${defaultSub}` : baseDefaultLabel;
    const defaultTag = UI_COPY.session.quotaDefaultTag || "默认";
    const rawQuery = String(state.comboQuery || "").trim();
    const stripAgTierId = (rawId) => String(rawId || "").trim().replace(/-tiered-/gi, "-").replace(/-(max|xhigh|high|medium|low|none)$/i, "");
    const stripAgTierLabel = (rawLbl) => String(rawLbl || "").trim().replace(/\s*\((max|xhigh|high|medium|low|none)\)\s*$/i, "").trim();
    const curValFamilyLow = engine === "antigravity" && curVal ? stripAgTierId(normalizeModelIdForCatalog(engine, curVal)).toLowerCase() : "";
    const defaultFamilyLow = engine === "antigravity" && normalizedDefaultId ? stripAgTierId(normalizedDefaultId).toLowerCase() : "";

    let mappedModels;
    if (engine === "antigravity") {
      const familyGroups = new Map();
      for (const m of models) {
        const normId = normalizeModelIdForCatalog(engine, m.id);
        const famId = stripAgTierId(normId);
        const famKey = famId.toLowerCase();
        const pretty = modelDisplayLabel(engine, m.id);
        const normItemLow = normId.toLowerCase();
        const isEngineDefault = Boolean(
          defaultRaw &&
            (m.id === defaultRaw ||
              (normalizedDefaultId && (m.id === normalizedDefaultId || normItemLow === normalizedDefaultLow)))
        );
        const isCurExact = Boolean(curVal && (curVal === m.id || normalizeModelIdForCatalog(engine, curVal).toLowerCase() === normItemLow));
        const hasTierSuffix = normId.toLowerCase() !== famKey;
        const existing = familyGroups.get(famKey);
        if (!existing) {
          familyGroups.set(famKey, {
            id: m.id,
            familyKey: famKey,
            label: hasTierSuffix ? stripAgTierLabel(pretty) || pretty : pretty,
            sub: hasTierSuffix ? (famId !== stripAgTierLabel(pretty) ? famId : "") : m.id !== pretty ? m.id : "",
            badge: isEngineDefault ? defaultTag : "",
            isDefaultMatch: isEngineDefault,
            isActive: isCurExact || Boolean(curValFamilyLow && curValFamilyLow === famKey),
            hasTierSuffix,
            _priority: isCurExact ? 3 : isEngineDefault ? 2 : /-medium$/i.test(normId) ? 1 : 0,
          });
        } else {
          const prio = isCurExact ? 3 : isEngineDefault ? 2 : /-medium$/i.test(normId) ? 1 : 0;
          if (prio > existing._priority) {
            existing.id = m.id;
            existing._priority = prio;
          }
          if (isEngineDefault) {
            existing.isDefaultMatch = true;
            existing.badge = defaultTag;
          }
          if (isCurExact || (curValFamilyLow && curValFamilyLow === famKey)) {
            existing.isActive = true;
          }
        }
      }
      if (defaultFamilyLow) {
        const defGroup = familyGroups.get(defaultFamilyLow);
        if (defGroup) {
          defGroup.isDefaultMatch = true;
          defGroup.badge = defaultTag;
        }
      }
      mappedModels = Array.from(familyGroups.values());
    } else {
      mappedModels = models.map((m) => {
        const pretty = modelDisplayLabel(engine, m.id);
        const normItemLow = normalizeModelIdForCatalog(engine, m.id).toLowerCase();
        const isEngineDefault = Boolean(
          defaultRaw &&
            (m.id === defaultRaw ||
              (normalizedDefaultId && (m.id === normalizedDefaultId || normItemLow === normalizedDefaultLow)))
        );
        return {
          id: m.id,
          label: pretty,
          sub: m.id !== pretty ? m.id : "",
          badge: isEngineDefault ? defaultTag : "",
          isDefaultMatch: isEngineDefault,
          isActive: curVal === m.id,
        };
      });
    }

    const allItems = [
      {
        id: "",
        label: defaultLabel,
        sub: defaultRaw && defaultRaw !== defaultSub ? defaultRaw : "",
        badge: "",
        isDefaultMatch: false,
        isActive: curVal === "",
      },
      ...mappedModels,
    ].filter(
      (it) =>
        !q ||
        it.label.toLowerCase().includes(q) ||
        String(it.id || "").toLowerCase().includes(q) ||
        String(it.sub || "").toLowerCase().includes(q)
    );
    const hasExactMatch = Boolean(
      rawQuery &&
        (models.some((m) => String(m.id || "").toLowerCase() === rawQuery.toLowerCase()) ||
          String(defaultRaw || "").toLowerCase() === rawQuery.toLowerCase())
    );
    if (rawQuery && !/\s/.test(rawQuery) && !hasExactMatch) {
      allItems.push({
        id: rawQuery,
        label: String(UI_COPY.session.modelCustomUse || "Use custom model: {model}").replace("{model}", rawQuery),
        sub: rawQuery,
        badge: "",
        isDefaultMatch: false,
        isActive: curVal === rawQuery,
      });
    }
    const loadingRow =
      state.modelsLoading && models.length === 0
        ? `<div class="combo-empty">${esc(UI_COPY.session.modelLoading || "Loading models...")}</div>`
        : "";
    const pendingHandoff = !isCreate ? getPendingHandoffTarget(state.activeDetail) : null;
    const crossCandidates = !isCreate
      ? getCrossEngineHandoffCandidates(engine).filter(
          (c) =>
            !q ||
            c.label.toLowerCase().includes(q) ||
            c.engine.toLowerCase().includes(q) ||
            c.defaultModel.toLowerCase().includes(q) ||
            c.defaultModelLabel.toLowerCase().includes(q)
        )
      : [];
    const rc = typeof roomCopy === "function" ? roomCopy() : {};
    const crossSectionHtml =
      crossCandidates.length > 0
        ? `
          <div class="composer-cross-engine-section">
            <div class="composer-cross-engine-head">
              <span>${esc(rc.handoffSectionTag || "Switch Engine & Continue")}</span>
              ${
                pendingHandoff
                  ? `<button type="button" class="btn btn-compact btn-ghost" data-action="clear-handoff-target">${esc(rc.handoffClearBtn || "Cancel")}</button>`
                  : ""
              }
            </div>
            ${crossCandidates
              .map((c) => {
                const isPicked = Boolean(pendingHandoff && pendingHandoff.engine === c.engine);
                return `
                  <button type="button" class="combo-item composer-cross-engine-item${isPicked ? " is-active" : ""}" data-action="pick-handoff-engine" data-engine="${esc(c.engine)}" data-model="${esc(c.defaultModel)}">
                    <div class="combo-item-top">
                      <span class="combo-item-name">↪ ${esc(c.label)}</span>
                      <span class="combo-item-meta">${c.quotaPct ? `<span class="combo-item-badge">${esc(c.quotaPct)}</span>` : ""}${isPicked ? ICONS.check : ""}</span>
                    </div>
                    ${c.defaultModelLabel ? `<div class="combo-item-sub">${esc(c.defaultModelLabel)}</div>` : ""}
                  </button>
                `;
              })
              .join("")}
          </div>
        `
        : "";
    if (allItems.length === 0 && !crossSectionHtml) {
      return loadingRow || `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    const actionName = isCreate ? "pick-create-model" : "pick-composer-model";
    return (
      allItems
        .map(
          (it) => `
          <button type="button" class="combo-item${!pendingHandoff && it.isActive ? " is-active" : ""}${!pendingHandoff && !curVal && it.isDefaultMatch ? " is-default-match" : ""}" data-action="${actionName}" data-model="${esc(it.id)}"${it.isDefaultMatch ? ' data-default-model="true"' : ""}>
            <div class="combo-item-top">
              <span class="combo-item-name">${esc(it.label)}</span>
              ${
                it.badge || (!pendingHandoff && it.isActive)
                  ? `<span class="combo-item-meta">${it.badge ? `<span class="combo-item-badge">${esc(it.badge)}</span>` : ""}${!pendingHandoff && it.isActive ? ICONS.check : ""}</span>`
                  : ""
              }
            </div>
            ${it.sub ? `<div class="combo-item-sub">${esc(it.sub)}</div>` : ""}
          </button>
        `
        )
        .join("") +
      loadingRow +
      crossSectionHtml
    );
  }

  if (kind === "create-effort") {
    const cs = resolveCreateModelState(state.createEngine);
    const curVal = cs.curEffort;
    const defaultTag = UI_COPY.session.quotaDefaultTag || "默认";
    const baseDefaultLabel = effortDisplayLabel("");
    const defaultEffLabel = cs.catalogDefaultEff
      ? `${baseDefaultLabel} · ${effortDisplayLabel(cs.catalogDefaultEff)}`
      : baseDefaultLabel;
    const items = [
      {
        id: "",
        label: defaultEffLabel,
        sub: cs.catalogDefaultEff || "",
        badge: "",
        isDefaultMatch: false,
      },
      ...cs.efforts.map((eff) => ({
        id: eff,
        label: effortDisplayLabel(eff),
        sub: eff,
        badge: cs.catalogDefaultEff && eff === cs.catalogDefaultEff ? defaultTag : "",
        isDefaultMatch: Boolean(cs.catalogDefaultEff && eff === cs.catalogDefaultEff),
      })),
    ];
    return items
      .map(
        (it) => `
          <button type="button" class="combo-item${curVal === it.id ? " is-active" : ""}${!curVal && it.isDefaultMatch ? " is-default-match" : ""}" data-action="pick-create-effort" data-effort="${esc(it.id)}"${it.isDefaultMatch ? ' data-default-effort="true"' : ""}>
            <div class="combo-item-top">
              <span class="combo-item-name">${esc(it.label)}</span>
              ${
                it.badge || curVal === it.id || (it.sub && it.sub !== it.label)
                  ? `<span class="combo-item-meta">${it.badge ? `<span class="combo-item-badge">${esc(it.badge)}</span>` : ""}${it.sub && it.sub !== it.label ? esc(it.sub) : ""}${curVal === it.id ? ICONS.check : ""}</span>`
                  : ""
              }
            </div>
          </button>
        `
      )
      .join("");
  }

  if (kind === "skills") {
    const sid = state.activeDetail?.id || "";
    const eng = state.activeDetail?.engine || "";
    const pickedSkills = new Set(state.selectedSkillsBySession.get(sid) || []);
    const pickedCaps = new Set(state.selectedCapabilitiesBySession.get(sid) || []);
    const pickedPresets = new Set(state.selectedPresetsBySession.get(sid) || []);
    const presets = getWorkflowPresets().filter(
      (p) =>
        !q ||
        p.label.toLowerCase().includes(q) ||
        p.desc.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        p.slash.toLowerCase().includes(q)
    );
    const caps = getEngineQuickCapabilities(eng).filter(
      (c) =>
        !q ||
        c.label.toLowerCase().includes(q) ||
        c.desc.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q)
    );
    const skills = (state.skills || [])
      .map((s) => {
        const meta = localizeCommandOrSkillMeta(s.name, s.description || "", UI_COPY);
        return {
          ...s,
          localizedLabel: meta.localized && meta.label && meta.label.toLowerCase() !== String(s.name || "").toLowerCase() ? meta.label : "",
          localizedDescription: meta.description || s.description || "",
        };
      })
      .filter(
        (s) =>
          !q ||
          String(s.name || "").toLowerCase().includes(q) ||
          String(s.description || "").toLowerCase().includes(q) ||
          String(s.localizedLabel || "").toLowerCase().includes(q) ||
          String(s.localizedDescription || "").toLowerCase().includes(q)
      );
    const w = wbCopy();
    const parts = [];
    if (presets.length > 0) {
      parts.push(`
        <div class="composer-popover-section">
          <div class="composer-section-head">
            <span class="composer-section-label">${esc(w.presetsTitle || "Workflow Presets")}</span>
          </div>
          <div class="composer-preset-list">
            ${presets
              .map(
                (p) => `
                  <button
                    type="button"
                    class="combo-item composer-preset-item${pickedPresets.has(p.id) ? " is-active" : ""}"
                    data-action="toggle-preset-item"
                    data-preset="${esc(p.id)}"
                    title="${esc(p.desc || p.label)}"
                  >
                    <div class="combo-item-top">
                      <span class="combo-item-name composer-preset-name">${p.icon}<span>${esc(p.label)}</span></span>
                      ${pickedPresets.has(p.id) ? `<span class="combo-item-meta">${ICONS.check}</span>` : ""}
                    </div>
                    ${p.desc ? `<div class="combo-item-sub">${esc(p.desc)}</div>` : ""}
                  </button>
                `
              )
              .join("")}
          </div>
        </div>
      `);
    }
    if (caps.length > 0) {
      parts.push(`
        <div class="composer-popover-section">
          <div class="composer-section-head">
            <span class="composer-section-label">${esc(w.capabilitiesTitle || "Quick Capabilities")}</span>
            <span class="composer-section-badge">${esc(engineLabel(eng))}</span>
          </div>
          <div class="composer-cap-grid">
            ${caps
              .map(
                (c) => `
                  <button
                    type="button"
                    class="composer-cap-btn${pickedCaps.has(c.id) ? " is-active" : ""}"
                    data-action="toggle-capability-item"
                    data-cap="${esc(c.id)}"
                    title="${esc(c.desc || c.label)}"
                  >
                    <span class="composer-cap-head">${c.icon}<span>${esc(c.label)}</span></span>
                    ${c.desc ? `<span class="composer-cap-desc">${esc(c.desc)}</span>` : ""}
                  </button>
                `
              )
              .join("")}
          </div>
        </div>
      `);
    }
    const skillOverflowHtml =
      skills.length > 80
        ? `<div class="combo-empty" style="padding:6px 10px;font-size:13px;">${esc((w.skillOverflowHint || "+{n} more (type to filter)").replace("{n}", String(skills.length - 80)))}</div>`
        : "";
    const skillRows =
      skills.length > 0
        ? skills
            .slice(0, 80)
            .map(
              (s) => `
                <button type="button" class="combo-item${pickedSkills.has(s.name) ? " is-active" : ""}" data-action="toggle-skill-item" data-skill="${esc(s.name)}" title="${esc(s.localizedDescription || s.name)}">
                  <div class="combo-item-top">
                    <span class="combo-item-name">${s.pinned ? "★ " : ""}/${esc(s.name)}</span>
                    ${
                      s.localizedLabel || pickedSkills.has(s.name)
                        ? `<span class="combo-item-meta">${s.localizedLabel ? `<span class="combo-item-tag">${esc(s.localizedLabel)}</span>` : ""}${pickedSkills.has(s.name) ? ICONS.check : ""}</span>`
                        : ""
                    }
                  </div>
                  ${s.localizedDescription ? `<div class="combo-item-sub">${esc(s.localizedDescription)}</div>` : ""}
                </button>
              `
            )
            .join("") + skillOverflowHtml
        : `<div class="combo-empty">${esc(w.skillEmpty || "No local skills")}</div>`;
    parts.push(`
      <div class="composer-popover-section">
        <div class="composer-section-head">
          <span class="composer-section-label">${esc(w.skillsSectionTitle || "Local Skills")}</span>
          ${skills.length > 0 ? `<span class="composer-section-badge">${skills.length}</span>` : ""}
        </div>
        <div class="composer-skills-items">${skillRows}</div>
      </div>
    `);
    return parts.join("");
  }

  if (kind === "mention") {
    const w = wbCopy();
    if (state.mentionLoading) {
      return renderRightListSkeletonMarkup(4);
    }
    if (state.mentionError) {
      return `<div class="combo-empty">${esc(state.mentionError)}</div>`;
    }
    const entries = (state.mentionEntries || []).filter(
      (ent) => !q || String(ent.name || "").toLowerCase().includes(q) || String(ent.relPath || "").toLowerCase().includes(q)
    );
    const upHtml = state.mentionSub
      ? `<button type="button" class="combo-item mention-item" data-action="mention-go-up">
          <div class="combo-item-top">
            <span class="combo-item-name">${ICONS.arrowUp} <span>..</span></span>
            <span class="combo-item-meta">${esc(state.mentionSub)}</span>
          </div>
        </button>`
      : "";
    if (entries.length === 0 && !upHtml) {
      return `<div class="combo-empty">${esc(w.mentionEmpty || "No workspace files found")}</div>`;
    }
    const rowsHtml = entries
      .slice(0, 120)
      .map(
        (ent) => `
          <button
            type="button"
            class="combo-item mention-item"
            data-action="${ent.kind === "dir" ? "mention-open-dir" : "pick-mention-file"}"
            data-rel="${esc(ent.relPath)}"
          >
            <div class="combo-item-top">
              <span class="combo-item-name" style="display:inline-flex;align-items:center;gap:6px;">
                <span style="color:${ent.kind === "dir" ? "var(--gold)" : "var(--muted)"};display:inline-flex;">${wkEntryIcon(ent)}</span>
                <span>${esc(ent.name)}</span>
              </span>
              <span class="combo-item-meta">${ent.kind === "dir" ? "/" : esc(formatBytes(ent.size))}</span>
            </div>
          </button>
        `
      )
      .join("");
    const mentionOverflowHtml =
      entries.length > 120
        ? `<div class="combo-empty" style="padding:6px 10px;font-size:13px;">+${entries.length - 120} more (type to filter)</div>`
        : "";
    return `${upHtml}${rowsHtml}${mentionOverflowHtml}`;
  }
  return "";
}

function getEngineTriggerSummary() {
  const counts = getEngineCounts();
  if (isAllEnginesSelected()) {
    return {
      label: engineLabel("all"),
      count: String(counts.all || 0),
    };
  }
  if (state.engineFilters.length === 1) {
    const eng = state.engineFilters[0];
    return {
      label: engineLabel(eng),
      count: String(counts[eng] || 0),
    };
  }
  const sum = state.engineFilters.reduce((acc, e) => acc + (counts[e] || 0), 0);
  return {
    label: (UI_COPY.session.selectedCount || "{count} selected").replace("{count}", String(state.engineFilters.length)),
    count: String(sum || state.engineFilters.length),
  };
}

function getProjectTriggerSummary() {
  if (isAllProjectsSelected()) {
    return {
      label: UI_COPY.session.allProjects || "All Projects",
      count: String(state.stats?.totalCount ?? state.sessions.length),
    };
  }
  if (state.projectFilters.length === 1) {
    const pf = state.projectFilters[0];
    const obj = (state.projects || []).find((p) => p.path === pf);
    return {
      label: obj?.name || shortPath(pf),
      count: String(obj?.sessionCount || 0),
    };
  }
  return {
    label: (UI_COPY.session.selectedCount || "{count} selected").replace("{count}", String(state.projectFilters.length)),
    count: String(state.projectFilters.length),
  };
}

function renderFilterCombosMarkup() {
  const engTrig = getEngineTriggerSummary();
  const projTrig = getProjectTriggerSummary();
  const engFoot =
    state.engineFilters.length > 0
      ? `<div class="combo-foot"><span class="combo-foot-meta">${esc(engTrig.label)}</span><button type="button" class="btn btn-ghost btn-compact" data-action="clear-combo-filter" data-combo="engine">${esc(UI_COPY.session.clearFilter || "Clear")}</button></div>`
      : "";
  const projFoot =
    state.projectFilters.length > 0
      ? `<div class="combo-foot"><span class="combo-foot-meta">${esc(projTrig.label)}</span><button type="button" class="btn btn-ghost btn-compact" data-action="clear-combo-filter" data-combo="project">${esc(UI_COPY.session.clearFilter || "Clear")}</button></div>`
      : "";

  return `
    <div class="filter-combo-row">
      <div class="combo-wrap" data-combo-root="engine">
        <button
          type="button"
          class="combo-trigger${state.openCombo === "engine" ? " is-open" : ""}"
          data-action="toggle-combo"
          data-combo="engine"
          aria-label="${esc(wbCopy().engineFilterLabel || "Engine")}"
        >
          <span class="combo-trigger-text">
            <span>${esc(engTrig.label)}</span>
            ${state.engineFilters.length > 0 ? `<span class="combo-trigger-count">${esc(engTrig.count)}</span>` : ""}
          </span>
          <span class="combo-caret">${ICONS.chevronDown}</span>
        </button>
        ${
          state.openCombo === "engine"
            ? `<div class="combo-popover" data-combo-popover="engine">
                <div class="combo-search-wrap">
                  <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().engineSearchPlaceholder || "Search engine...")}" autocomplete="off" />
                </div>
                <div class="combo-list" id="combo-list-region">${renderComboListMarkup("engine")}</div>
                ${engFoot}
              </div>`
            : ""
        }
      </div>

      <div class="combo-wrap" data-combo-root="project">
        <button
          type="button"
          class="combo-trigger${state.openCombo === "project" ? " is-open" : ""}"
          data-action="toggle-combo"
          data-combo="project"
          aria-label="${esc(UI_COPY.session.projectFilterLabel || "Project")}"
        >
          <span class="combo-trigger-text">
            <span>${esc(projTrig.label)}</span>
            ${state.projectFilters.length > 0 && Number(projTrig.count) > 0 ? `<span class="combo-trigger-count">${esc(projTrig.count)}</span>` : ""}
          </span>
          <span class="combo-caret">${ICONS.chevronDown}</span>
        </button>
        ${
          state.openCombo === "project"
            ? `<div class="combo-popover combo-popover-right" data-combo-popover="project">
                <div class="combo-search-wrap">
                  <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().projectSearchPlaceholder || "Search project...")}" autocomplete="off" />
                </div>
                <div class="combo-list" id="combo-list-region">${renderComboListMarkup("project")}</div>
                ${projFoot}
              </div>`
            : ""
        }
      </div>
    </div>
  `;
}

function renderSessionItemMarkup(s, { inProjectGroup = false } = {}) {
  const selected = s.id === state.selectedId;
  const checked = state.batchMode && state.selectedBatchIds.has(s.id);
  const stClass = `status-${esc(s.status || "ready")}`;
  const queueBadge = s.queuedCount > 0 ? ` · ${UI_COPY.session.queuedBadge} ${s.queuedCount}` : "";
  const hostBadge = s.hostLabel ? `<span class="worktree-pill" title="${esc(s.hostLabel)}">${esc(s.hostLabel)}</span>` : "";
  const wtBadge = s.worktreeName ? `<span class="worktree-pill" title="${esc(s.cwd || "")}">${esc(s.worktreeName)}</span>` : "";
  const metaLeft = inProjectGroup
    ? s.worktreeName
      ? shortPath(s.cwd)
      : ""
    : s.projectName
    ? s.projectName
    : shortPath(s.cwd);
  const rawPreview = state.searchQuery.trim() && s.matchSnippet ? s.matchSnippet : s.preview;
  const previewText = localizeRuntimeStatusText(rawPreview, {
    copy: UI_COPY,
    engine: s.engine,
    engineLabel: engineLabel(s.engine),
  });
  const fullTitle = s.title || UI_COPY.session.untitled;
  const isEditing = state.editingSessionId === s.id && state.editingSessionScope === "sidebar";
  const engineShort = String(engineLabel(s.engine) || s.engine || "AI").slice(0, 2).toUpperCase();
  const collabTarget = Array.isArray(s.collabNodes) && s.collabNodes.length > 0 ? s.collabNodes[0]?.target || s.collabNodes[0]?.label || "" : "";
  const effectivePreview =
    collabTarget && s.status === "running"
      ? `${roomCopy().dispatchedPrefix || "▽ Dispatched to"} ${collabTarget}`
      : previewText;
  const menuOpen = state.sessionMenuId === s.id;
  const isPinned = Boolean(s.pinned);
  return `
    <div role="button" tabindex="0" class="session-item${selected ? " is-selected" : ""}${checked ? " is-batch-checked" : ""}${inProjectGroup ? " is-in-group" : ""}${isEditing ? " is-editing" : ""}${isPinned ? " is-pinned" : ""}${menuOpen ? " is-menu-open" : ""}" data-action="select-session" data-id="${esc(s.id)}" data-session-key="${esc(s.id)}">
      <div class="list-card-shell">
        <span class="session-avatar" aria-hidden="true">${esc(engineShort)}</span>
        <div class="list-card-main">
          <div class="session-item-top">
            <span class="session-engine-wrap">
              ${state.batchMode ? `<span class="session-batch-box">${checked ? ICONS.check : ""}</span>` : ""}
              ${isPinned ? `<span class="session-pin-badge" title="${esc(UI_COPY.session.pinnedSection || "Pinned")}" aria-hidden="true">${ICONS.pin}</span>` : ""}
              <span class="session-engine">${esc(engineLabel(s.engine))}</span>
              ${hostBadge}
              ${wtBadge}
            </span>
            <span class="session-item-top-right">
              ${
                !state.batchMode && !isEditing
                  ? `<button type="button" class="session-inline-action-btn${menuOpen ? " is-open" : ""}" data-action="toggle-session-menu" data-id="${esc(s.id)}" title="${esc(UI_COPY.session.moreActions || "More actions")}" aria-label="${esc(UI_COPY.session.moreActions || "More actions")}" aria-haspopup="menu" aria-expanded="${menuOpen ? "true" : "false"}">${ICONS.moreHorizontal}</button>`
                  : ""
              }
              <span class="status-pill ${stClass}">
                <span class="status-dot"></span>
                <span>${esc(statusLabel(s.status))}${esc(queueBadge)}</span>
              </span>
            </span>
          </div>
          ${
            isEditing
              ? `
                <div class="session-rename-box" data-action="noop-rename-box">
                  <input type="text" class="session-rename-input" id="session-rename-input" value="${esc(state.editingSessionDraft)}" placeholder="${esc(UI_COPY.session.renamePlaceholder)}" maxlength="200" ${state.renamingSession ? "disabled" : ""} />
                  <button type="button" class="session-rename-ok" data-action="commit-rename-session" title="${esc(UI_COPY.session.renameSave)}" aria-label="${esc(UI_COPY.session.renameSave)}" ${state.renamingSession ? "disabled" : ""}>${ICONS.check}</button>
                  <button type="button" class="session-rename-cancel" data-action="cancel-rename-session" title="${esc(UI_COPY.session.renameCancel)}" aria-label="${esc(UI_COPY.session.renameCancel)}" ${state.renamingSession ? "disabled" : ""}>${ICONS.close}</button>
                </div>
              `
              : `<div class="session-title" data-full-title="${esc(fullTitle)}" data-original-title="${esc(s.originalTitle || "")}">${esc(fullTitle)}</div>`
          }
          ${effectivePreview ? `<div class="session-preview">${esc(effectivePreview)}</div>` : ""}
          <div class="session-meta-row">
            <span class="session-meta-left">
              ${metaLeft ? `<span class="session-cwd">${esc(metaLeft)}</span>` : ""}
              ${renderSessionCollabBadge(s, { UI_COPY })}
            </span>
            <span class="session-time">${esc(formatRelativeTime(s.updatedAt))}</span>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderSessionListSkeletonMarkup(count = 6) {
  return `
    <div class="skel-session-list">
      ${Array.from({ length: count })
        .map(
          () => `
            <div class="skel-session-card">
              <div style="display:flex;justify-content:space-between;gap:8px;">
                <span class="lmcp-skel" style="width:74px;height:14px;"></span>
                <span class="lmcp-skel" style="width:52px;height:14px;"></span>
              </div>
              <span class="lmcp-skel" style="width:82%;height:16px;"></span>
              <span class="lmcp-skel" style="width:64%;height:13px;"></span>
            </div>
          `
        )
        .join("")}
    </div>
  `;
}

function renderSessionListMarkup() {
  if (state.mobileTab !== "messages") {
    if (state.mobileTab === "contacts") {
      return renderMobileContactsTabMarkup({
        devices: state.peersDevices || [],
        engines: state.engines || [],
        templates: state.botTemplates || [],
        rooms: state.rooms || [],
        activeDeviceId: state.activeDeviceId || state.deviceId || "",
        serverName: state.serverName || "LocalMCP",
        engineLabel,
        copy: roomCopy(),
        icons: ICONS,
      });
    }
    if (state.mobileTab === "me") {
      const netView = resolveNetworkTelemetryView();
      const automationHtml =
        state.meSubView === "automation"
          ? renderMobileAutomationTabMarkup({
              questions: state.pendingQuestions || [],
              questionDrafts: state.questionDrafts,
              rooms: state.rooms || [],
              triggersByRoom: state.allRoomsTriggers,
              highlightedQuestionId: state.highlightedQuestionId || "",
              copy: roomCopy(),
              icons: ICONS,
              formatRelativeTime,
            })
          : "";
      return renderMobileMeTabMarkup({
        serverName: state.serverName || "LocalMCP",
        deviceId: state.deviceId || "",
        policy: state.globalPolicy,
        policyDraft: state.policyDraft,
        isAndroid: isEmbeddedAndroidShell(),
        appUpdateSlotHtml: isEmbeddedAndroidShell() ? renderMobileMoreUpdateItemsMarkup() : "",
        themeMode: state.themeMode || "auto",
        langPref: localStorage.getItem("lmcp_ui_lang") || "auto",
        meSubView: state.meSubView || "",
        devicesCount: Math.max(1, (state.peersDevices || []).length),
        pendingQuestionCount: state.pendingQuestionCount || 0,
        updateStatus: state.updateStatus || null,
        currentVersion: state.serverVersion || state.version || "",
        connectionMode: state.connectionMode || "",
        netTelemetryText: netView?.badgeText ? `${netView.protoLabel || ""} · ${netView.lastText || ""}`.replace(/^\s*·\s*|\s*·\s*$/g, "") : "",
        routePref: state.routePref || "auto",
        netDiag: {
          routeLabel: netView?.protoLabel || "",
          tone: netView?.tone || "muted",
          lastText: netView?.lastText || "",
          avgText: netView?.avgText || "",
          downgradeText: formatDowngradeSummary(),
          probing: Boolean(state.netStats.probing),
        },
        automationHtml,
        permsLabel: UI_COPY.nav?.permissions || "",
        quotaLabel: UI_COPY.session?.quotaBtn || "",
        logoutLabel: UI_COPY.auth?.logout || "",
        copy: roomCopy(),
        wbCopy: wbCopy(),
        icons: ICONS,
      });
    }
  }
  const roomsHtml = renderRoomsListSectionMarkup({
    rooms: state.rooms,
    activeRoomId: state.activeRoomId,
    scope: state.listScope,
    searchQuery: state.searchQuery,
    formatRelativeTime,
    copy: roomCopy(),
    icons: ICONS,
  });
  if (state.listScope === "groups") {
    return roomsHtml;
  }
  if (state.listLoading && state.sessions.length === 0) {
    return roomsHtml + renderSessionListSkeletonMarkup(6);
  }
  const totalCount = state.stats?.totalCount ?? state.sessions.length;
  if (totalCount === 0 && state.sessions.length === 0) {
    if (roomsHtml) return roomsHtml;
    if (isRemoteDeviceSelected() && state.activeDeviceError) {
      const dev = getActiveDeviceRecord();
      const devName = dev?.alias || dev?.name || dev?.hostname || state.activeDeviceId || "";
      const pCopy = wbCopy().peers || {};
      const errMsg =
        state.activeDeviceError.code === "PEER_AUTH_FAILED"
          ? (pCopy.peerAuthFailedBanner || "\"{name}\" rejected hub forwarding credentials.").replace("{name}", devName)
          : (pCopy.peerOfflineBanner || pCopy.reconnectingBanner || "\"{name}\" is currently offline.").replace("{name}", devName);
      return `
        <div class="empty-state">
          <div class="empty-title">${esc(errMsg)}</div>
        </div>
      `;
    }
    return `
      <div class="empty-state">
        <div class="empty-title">${esc(UI_COPY.session.emptyTitle)}</div>
      </div>
    `;
  }

  const archivedCount = getArchivedSessionsCount();
  if (state.showArchived) {
    const archivedItems = getFilteredSessions({ archivedMode: "archived" });
    const headerLabel = (UI_COPY.session.archivedHeader || "Archived ({n})").replace("{n}", String(archivedItems.length));
    const headerBar = `
      <div class="session-archived-bar">
        <span class="session-archived-bar-title">${ICONS.archive}<span>${esc(headerLabel)}</span></span>
        <button type="button" class="btn btn-ghost btn-compact session-archived-back-btn" data-action="toggle-archived-view">${esc(UI_COPY.session.archivedBack || "Back")}</button>
      </div>
    `;
    if (archivedItems.length === 0) {
      return `${headerBar}<div class="empty-state"><div class="empty-title">${esc(UI_COPY.session.archivedEmpty || "No archived sessions")}</div></div>`;
    }
    return headerBar + archivedItems.map((s) => renderSessionItemMarkup(s, { inProjectGroup: false })).join("");
  }

  const archivedToggleHtml =
    archivedCount > 0
      ? `<button type="button" class="session-archived-toggle-btn" data-action="toggle-archived-view">${ICONS.archive}<span>${esc(
          (UI_COPY.session.archivedToggle || "Archived ({n})").replace("{n}", String(archivedCount))
        )}</span></button>`
      : "";

  const useProjectSections =
    state.sessionView === "projects" &&
    isAllProjectsSelected() &&
    !state.searchQuery.trim() &&
    Array.isArray(state.stats?.projectGroups) &&
    state.stats.projectGroups.length > 0;

  if (useProjectSections) {
    const filtered = getFilteredSessions();
    const pinnedItems = filtered.filter((s) => s.pinned);
    const pinnedIdSet = new Set(pinnedItems.map((s) => s.id));
    const byGroup = new Map();
    for (const s of filtered) {
      if (pinnedIdSet.has(s.id)) continue;
      const k = s.projectKey || "__ungrouped__";
      if (!byGroup.has(k)) byGroup.set(k, []);
      byGroup.get(k).push(s);
    }

    const hasSubFilter =
      !isAllEnginesSelected() || state.runningOnly || state.hiddenSessionIds.size > 0 || archivedCount > 0 || pinnedItems.length > 0;
    const filteredGroups = state.stats.projectGroups.filter((g) => {
      if (g.totalCount <= 0) return false;
      if (hasSubFilter) return (byGroup.get(g.key) || []).length > 0;
      return true;
    });
    if (filteredGroups.length === 0 && pinnedItems.length === 0) {
      return `
        <div class="empty-state">
          <div class="empty-title">${esc(UI_COPY.session.noMatchTitle)}</div>
        </div>
        ${archivedToggleHtml}
      `;
    }
    const pinnedSectionHtml =
      pinnedItems.length > 0
        ? `
          <section class="project-section is-open is-pinned-section" data-project-section-key="__pinned__">
            <div class="project-section-head">
              <div class="project-section-toggle is-static">
                <span class="project-section-pin">${ICONS.pin}</span>
                <span class="project-section-name">${esc(UI_COPY.session.pinnedSection || "Pinned")}</span>
                <span class="project-section-count">${pinnedItems.length}</span>
              </div>
            </div>
            <div class="project-section-body">
              ${pinnedItems.map((s) => renderSessionItemMarkup(s, { inProjectGroup: false })).join("")}
            </div>
          </section>
        `
        : "";
    const allGroups = anchorOrderedProjectGroups(filteredGroups);
    const groupLimit = Math.max(20, Number(state.visibleProjectGroupLimit || 20));
    const groups = allGroups.slice(0, groupLimit);
    const sentinelNeeded = allGroups.length > groups.length;

    const groupHtml = groups
      .map((g) => {
        const items = byGroup.get(g.key) || [];
        const defaultCap = g.isUngrouped ? 20 : 12;
        const projCap = Math.max(defaultCap, Number(state.projectItemWindow?.get(g.key) || defaultCap));
        const visibleItems = items.slice(0, projCap);
        const defaultOpen = visibleItems.length > 0 || g.runningCount > 0;
        const isOpen = state.expandedProjects.has(g.key) ? Boolean(state.expandedProjects.get(g.key)) : defaultOpen;
        const label = g.isUngrouped ? wbCopy().ungroupedProject || "Other Sessions" : g.name || shortPath(g.path);
        const remaining = hasSubFilter
          ? Math.max(0, items.length - visibleItems.length)
          : Math.max(0, Math.max(g.totalCount || 0, items.length) - visibleItems.length);
        const isLoading = state.loadingProjectKey === g.key;
        const remTpl = (wbCopy().remainingCount || "{n} more").replace("{n}", String(remaining));

        return `
          <section class="project-section${isOpen ? " is-open" : ""}" data-project-section-key="${esc(g.key)}">
            <div class="project-section-head">
              <button
                type="button"
                class="project-section-toggle"
                data-action="toggle-project-section"
                data-project-key="${esc(g.key)}"
                title="${esc(g.path || label)}"
              >
                <span class="project-section-chevron">${ICONS.chevronRight}</span>
                <span class="project-section-name">${esc(label)}</span>
                ${g.runningCount > 0 ? `<span class="project-running-dot" title="${esc(UI_COPY.status.running)}"></span>` : ""}
                <span class="project-section-count">${hasSubFilter ? items.length : g.totalCount}</span>
              </button>
              ${
                !g.isUngrouped && state.capabilities?.agents && g.path
                  ? `<button
                      type="button"
                      class="project-section-add"
                      data-action="open-create"
                      data-project-path="${esc(g.path)}"
                      title="${esc(wbCopy().newInProject || "New session in project")}"
                      aria-label="${esc(wbCopy().newInProject || "New session in project")}"
                    >${ICONS.plus}</button>`
                  : ""
              }
            </div>
            ${
              isOpen
                ? `<div class="project-section-body">
                    ${visibleItems.map((s) => renderSessionItemMarkup(s, { inProjectGroup: !g.isUngrouped })).join("")}
                    ${
                      remaining > 0 || isLoading
                        ? `<button
                            type="button"
                            class="session-more-btn"
                            data-action="load-more-project"
                            data-project-key="${esc(g.key)}"
                            ${isLoading ? "disabled" : ""}
                          >${esc(isLoading ? wbCopy().loadingMore || "Loading..." : `${wbCopy().loadMore || "Show more"} · ${remTpl}`)}</button>`
                        : ""
                    }
                  </div>`
                : ""
            }
          </section>
        `;
      })
      .join("");
    const finalProjHtml = sentinelNeeded
      ? `${pinnedSectionHtml}${groupHtml}<div id="session-list-sentinel" class="session-list-sentinel" aria-hidden="true"></div>${archivedToggleHtml}`
      : `${pinnedSectionHtml}${groupHtml}${archivedToggleHtml}`;
    return roomsHtml + finalProjHtml;
  }

  const filtered = getFilteredSessions();
  if (filtered.length === 0) {
    if (roomsHtml) return roomsHtml + archivedToggleHtml;
    return `
      <div class="empty-state">
        <div class="empty-title">${esc(UI_COPY.session.noMatchTitle)}</div>
      </div>
      ${archivedToggleHtml}
    `;
  }

  const recentLimit = Math.max(40, Number(state.visibleRecentLimit || 40));
  const visibleSlice = filtered.slice(0, recentLimit);
  const windowTruncated = filtered.length > visibleSlice.length;
  const filteredTotal = state.stats?.filteredTotal ?? filtered.length;
  const remaining = Math.max(0, filteredTotal - visibleSlice.length);
  const remTpl = (wbCopy().remainingCount || "{n} more").replace("{n}", String(remaining));
  const moreBtn =
    !windowTruncated && (state.hasMore || state.loadingMore)
      ? `<button type="button" class="session-more-btn" data-action="load-more-recent" ${state.loadingMore ? "disabled" : ""}>${esc(
          state.loadingMore
            ? wbCopy().loadingMore || "Loading..."
            : remaining > 0
            ? `${wbCopy().loadMore || "Show more"} · ${remTpl}`
            : wbCopy().loadMore || "Show more"
        )}</button>`
      : "";
  const sentinel =
    windowTruncated || state.hasMore
      ? `<div id="session-list-sentinel" class="session-list-sentinel" aria-hidden="true"></div>`
      : "";

  return roomsHtml + visibleSlice.map((s) => renderSessionItemMarkup(s, { inProjectGroup: false })).join("") + sentinel + moreBtn + archivedToggleHtml;
}

function renderProcessGroupMarkup(detailId, group, idx) {
  return renderProcessGroupTurnMarkup(detailId, group, idx, {
    UI_COPY,
    ICONS,
    toolVariantIcon,
    toolVerbLabel,
    localizeToolMeta,
    formatDurationMs,
    engineLabel,
    userToggledGroups: state.userToggledGroups,
    expandedStepDetails: state.expandedStepDetails,
    stepDetailCache: state.stepDetailCache,
    expandedCodeBlocks: state.expandedCodeBlocks,
    renderAnsiHtml,
  });
}

function renderSingleTimelineItemMarkup(detailId, item, idx = 0) {
  if (!item) return "";
  if (item.kind === "handoff_divider") {
    const nextEng = String(item.toEngine || item.nextEngine || "").trim();
    const nextEngLabel = engineLabel(nextEng);
    const nextModel = String(item.toModel || item.nextModel || "").trim();
    const nextModelLabel = nextModel ? modelDisplayLabel(nextEng, nextModel) : "";
    const targetStr = nextModelLabel ? `${nextEngLabel} · ${nextModelLabel}` : nextEngLabel;
    const label = String(roomCopy().handoffDividerTpl || "Switched to {target}").replace(
      "{target}",
      targetStr || "Next Agent"
    );
    const segKey = String(item.toSessionKey || item.nextSessionKey || "").trim();
    return `
      <div class="handoff-divider-row" data-turn-seq="${esc(item.seq ?? "")}" data-handoff-id="${esc(item.handoffId || "")}">
        <span class="handoff-divider-line" aria-hidden="true"></span>
        <button
          type="button"
          class="handoff-divider-btn"
          data-action="inspect-handoff-segment"
          data-segment-key="${esc(segKey)}"
          data-handoff-id="${esc(item.handoffId || "")}"
          title="${esc(roomCopy().handoffInspectSegment || "Inspect Segment")}"
        >
          <span class="handoff-divider-tag">↪</span>
          <span>${esc(label)}</span>
        </button>
        <span class="handoff-divider-line" aria-hidden="true"></span>
      </div>
    `;
  }
  if (item.kind === "process_group" || item.kind === "tool_group") {
    return renderProcessGroupMarkup(detailId, item, idx);
  }
  if (item.kind === "user") {
    const rel = formatRelativeTime(item.time);
    const inboundHtml = renderInboundCollabMarkup(item.inboundCollab, { UI_COPY, ICONS, engineLabel });
    const stripped = stripLeadingHandoffShortcutUi(item.text);
    const displayText = stripped.text || String(item.text || "");
    const handoffShort = String(item.handoffShortId || stripped.shortId || "").trim();
    const handoffTagHtml = handoffShort
      ? `<div class="turn-handoff-tag"><span>↪ @handoff/${esc(handoffShort)}</span><span>·</span><span>${esc(roomCopy().handoffContextBadge || "Prior context")}</span></div>`
      : "";
    const isOpt = Boolean(item._optimistic);
    const isOptFailed = Boolean(isOpt && item._optimisticStatus === "failed");
    const optId = String(item._optimisticId || "");
    const optErr = String(item._optimisticError || "").trim();
    const canQuotaRescue = Boolean(
      isOptFailed &&
        isQuotaOrRateLimitError(optErr) &&
        getCrossEngineHandoffCandidates(state.activeDetail?.engine || "").length > 0
    );
    const sendStatusHtml = isOptFailed
      ? `<span class="turn-optimistic-badge is-failed">${esc(wbCopy().sendFailedStatus || UI_COPY.session.sendFailed || "Failed")}</span>`
      : isOpt
      ? `<span class="turn-optimistic-badge">${esc(wbCopy().sendingStatus || "Sending…")}</span>`
      : "";
    const failedCardHtml = isOptFailed
      ? `
        <div class="turn-failed-card" role="alert" data-opt-id="${esc(optId)}">
          <div class="turn-failed-reason">${esc(optErr || wbCopy().taskInterruptedFallback || "Task interrupted before delivery")}</div>
          <div class="turn-failed-actions">
            ${
              canQuotaRescue
                ? `<button type="button" class="btn btn-compact btn-gold turn-quota-rescue-btn" data-action="open-quota-handoff-picker" data-restore-prompt="${esc(displayText)}">${ICONS.cpu}<span>${esc(roomCopy().handoffQuotaRescueBtn || "Continue on another agent")}</span></button>`
                : ""
            }
            <button type="button" class="btn btn-compact ${canQuotaRescue ? "btn-ghost" : "btn-gold"}" data-action="retry-optimistic-msg" data-opt-id="${esc(optId)}">${ICONS.refresh}<span>${esc(wbCopy().retrySendBtn || "Retry")}</span></button>
            <button type="button" class="btn btn-compact btn-ghost" data-action="restore-optimistic-draft" data-opt-id="${esc(optId)}">${ICONS.fileEdit}<span>${esc(wbCopy().restoreToInputBtn || "Back to input")}</span></button>
            <button type="button" class="btn btn-compact btn-icon btn-ghost" data-action="dismiss-optimistic-msg" data-opt-id="${esc(optId)}" title="${esc(wbCopy().dismissFailedBtn || "Dismiss")}" aria-label="${esc(wbCopy().dismissFailedBtn || "Dismiss")}">${ICONS.close}</button>
          </div>
        </div>
      `
      : "";
    const rawText = displayText;
    const attachments = Array.isArray(item.attachments) ? item.attachments : [];
    const quotes = Array.isArray(item.quotes) ? item.quotes : [];
    const attachmentsHtml = renderUserTurnAttachmentsMarkup(attachments, state.activeDetail?.cwd || "");
    const quotesHtml = renderUserTurnQuotesMarkup(quotes);
    const collapsible = shouldCollapseUserMessage(rawText);
    const userMsgKey = getUserMessageCollapseKey(detailId, item, idx);
    const isExpanded = collapsible && state.expandedUserMessages.has(userMsgKey);
    const isCollapsed = collapsible && !isExpanded;
    const toggleLabel = isExpanded
      ? UI_COPY.session.collapseUserMessage || "Show less"
      : UI_COPY.session.expandUserMessage || "Show more";
    const bubbleHtml = !rawText && (attachments.length > 0 || quotes.length > 0)
      ? ""
      : collapsible
      ? `<div class="turn-user-bubble is-collapsible${isCollapsed ? " is-collapsed" : " is-expanded"}" data-user-msg-key="${esc(userMsgKey)}" data-collapsed="${isCollapsed ? "true" : "false"}"><div class="turn-user-body-wrap"><div class="turn-user-body">${esc(rawText)}</div></div><div class="turn-user-toggle-row"><button type="button" class="turn-user-toggle" data-action="toggle-user-msg" data-user-msg-key="${esc(userMsgKey)}" aria-expanded="${isExpanded ? "true" : "false"}"><span>${esc(toggleLabel)}</span>${isExpanded ? ICONS.chevronUp : ICONS.chevronDown}</button></div></div>`
      : `<div class="turn-user-bubble">${esc(rawText)}</div>`;
    return `
      <article class="turn-user${item.inboundCollab ? " has-inbound-collab" : ""}${isOpt ? " is-optimistic" : ""}${isOptFailed ? " is-optimistic-failed" : ""}" data-turn-seq="${esc(item.seq ?? "")}" data-opt-status="${esc(item._optimisticStatus || "")}">
        ${inboundHtml}
        ${handoffTagHtml}
        ${attachmentsHtml}
        ${quotesHtml}
        ${bubbleHtml}
        ${failedCardHtml}
        <div class="turn-foot">
          ${sendStatusHtml}
          ${rel ? `<span>${esc(rel)}</span>` : ""}
          ${
            rawText
              ? `<button type="button" class="msg-action-btn is-icon-only" data-action="copy-raw" data-copy="${esc(rawText)}" data-tip="${esc(UI_COPY.session.copyText)}" aria-label="${esc(UI_COPY.session.copyText)}">${ICONS.copy}</button>`
              : ""
          }
        </div>
      </article>
    `;
  }
  const rel = formatRelativeTime(item.time);
  const mdHtml = renderTurnMarkdownCached(detailId, item);
  const mdSig = hashTextFnv1a(mdHtml);
  const itemsLen = state.activeDetail?.id === detailId ? (state.activeDetail.timeline || []).length : 0;
  const isStreamingTail = Boolean(
    state.activeDetail?.id === detailId &&
      state.activeDetail.status === "running" &&
      !item.isStageReply &&
      itemsLen > 0 &&
      idx === itemsLen - 1
  );
  const rawAssistantText = String(item.text || "").trim();
  const showAssistantQuotaRescue = Boolean(
    !item.isStageReply &&
      itemsLen > 0 &&
      idx === itemsLen - 1 &&
      rawAssistantText.length > 0 &&
      rawAssistantText.length <= 420 &&
      !rawAssistantText.includes("```") &&
      isQuotaOrRateLimitError(rawAssistantText) &&
      getCrossEngineHandoffCandidates(state.activeDetail?.engine || "").length > 0
  );
  return `
    <article class="turn-assistant${item.isStageReply ? " is-stage" : ""}${isStreamingTail ? " is-streaming" : ""}" data-turn-seq="${esc(item.seq ?? "")}" data-md-sig="${esc(mdSig)}">
      ${mdHtml}
      ${
        showAssistantQuotaRescue
          ? `<div class="turn-quota-rescue-bar">
              <button type="button" class="btn btn-compact btn-gold turn-quota-rescue-btn" data-action="open-quota-handoff-picker">
                ${ICONS.cpu}<span>${esc(roomCopy().handoffQuotaRescueBtn || "Continue on another agent")}</span>
              </button>
            </div>`
          : ""
      }
      ${
        !item.isStageReply
          ? `<div class="turn-foot">
              ${rel ? `<span>${esc(rel)}</span>` : ""}
              <button type="button" class="msg-action-btn is-icon-only" data-action="copy-raw" data-copy="${esc(item.text)}" data-tip="${esc(UI_COPY.session.copyText)}" aria-label="${esc(UI_COPY.session.copyText)}">
                ${ICONS.copy}
              </button>
            </div>`
          : ""
      }
    </article>
  `;
}

function renderTimelineSkeletonMarkup() {
  return `
    <div class="skel-timeline">
      <div class="skel-turn is-user">
        <span class="lmcp-skel" style="width:46%;height:42px;"></span>
      </div>
      <div class="skel-turn">
        <span class="lmcp-skel" style="width:32%;height:26px;"></span>
        <span class="lmcp-skel" style="width:88%;height:16px;"></span>
        <span class="lmcp-skel" style="width:72%;height:16px;"></span>
      </div>
      <div class="skel-turn is-user">
        <span class="lmcp-skel" style="width:38%;height:38px;"></span>
      </div>
      <div class="skel-turn">
        <span class="lmcp-skel" style="width:80%;height:16px;"></span>
        <span class="lmcp-skel" style="width:65%;height:16px;"></span>
      </div>
    </div>
  `;
}

function renderTimelineHistoryBarContent(detail) {
  if (!detail) return "";
  const hasOlder = Boolean(detail.hasOlder && Number(detail.oldestSeq || 1) > 1);
  const isLoading = state.loadingOlderFor === detail.id;
  const isErr = state.olderErrorFor === detail.id;
  if (hasOlder) {
    const rem = Number(detail.olderCount || 0);
    const nextBatch = rem > 0 ? Math.min(DEFAULT_DETAIL_LIMIT, rem) : DEFAULT_DETAIL_LIMIT;
    let label = "";
    if (isLoading) {
      label = UI_COPY.session.loadingOlderTurns || "Loading older history...";
    } else if (isErr) {
      label = UI_COPY.session.retryOlderTurns || "Failed to load older history · Retry";
    } else if (detail.partialTail || rem <= 0) {
      label = UI_COPY.session.loadEarlierHistory || "Load earlier history";
    } else {
      const base = (UI_COPY.session.loadOlderTurns || "Load {count} older turns").replace("{count}", String(nextBatch));
      label = rem > nextBatch ? `${base} (${rem})` : base;
    }
    return `
      <button type="button" class="timeline-history-btn${isErr ? " is-error" : ""}" data-action="load-older-turns" ${isLoading ? "disabled" : ""}>
        <span class="${isLoading ? "spin-glyph" : ""}" style="display:inline-flex;">${isLoading ? ICONS.loader : ICONS.arrowUp}</span>
        <span>${esc(label)}</span>
      </button>
    `;
  }
  const totalTurns = Number(detail.totalTurns || (detail.timeline || []).length || 0);
  if (state.pagedSessions.has(detail.id) || totalTurns > DEFAULT_DETAIL_LIMIT) {
    const label = (UI_COPY.session.reachedHistoryStart || "Beginning of session · {total} turns").replace(
      "{total}",
      String(totalTurns)
    );
    return `<span class="timeline-history-end">${esc(label)}</span>`;
  }
  return "";
}

function patchTimelineHistoryBar() {
  const bar = document.getElementById("timeline-history-bar");
  if (!bar || !state.activeDetail) return;
  const html = renderTimelineHistoryBarContent(state.activeDetail);
  bar.innerHTML = html;
  bar.hidden = !html;
}

function computeTurnsSignature(detail) {
  if (!detail) return "";
  const items = Array.isArray(detail.timeline) ? detail.timeline : [];
  const tailSlice = items.slice(-8);
  const tailParts = tailSlice.map((it) => {
    if (!it) return "";
    const stepsSig = Array.isArray(it.steps)
      ? it.steps
          .map(
            (st) =>
              `${st.stepId || ""}:${st.stepKind || ""}:${st.variant || ""}:${st.name || ""}:${st.status || ""}:${st.hasDetail ? 1 : 0}:${hashTextFnv1a(st.text || st.preview || st.summary || "")}:${hashTextFnv1a(st.outputPreview || "")}`
          )
          .join(",")
      : "";
    return `${it.seq ?? ""}:${it.kind || ""}:${it._optimistic ? 1 : 0}:${it._optimisticStatus || ""}:${hashTextFnv1a(it._optimisticError || "")}:${it.active ? 1 : 0}:${it.settled ? 1 : 0}:${it.hasFinalOutput ? 1 : 0}:${hashTextFnv1a(it.text || "")}:${hashTextFnv1a(it.latestSummary?.text || "")}:${it.count || 0}:${stepsSig}`;
  });
  return `${detail.id}|${detail.oldestSeq || 0}-${detail.newestSeq || 0}|${items.length}|${detail.hasOlder ? 1 : 0}|${hashTextFnv1a(tailParts.join("|"))}`;
}

function computeTimelineSignature(detail) {
  if (!detail) return "";
  const pq = detail.pendingQuestion;
  const askSig =
    detail.status === "waiting" && pq
      ? `${pq.stepId || ""}:${(pq.questions || []).length}:${(pq.questions?.[0]?.question || "").slice(0, 32)}`
      : "";
  const errSig =
    detail.status === "error"
      ? `${detail.lastErrorTaskId || ""}:${hashTextFnv1a(detail.lastError || "")}`
      : "";
  return `${computeTurnsSignature(detail)}|${detail.version || ""}|${detail.status || ""}|${detail.canStop ? 1 : 0}|${askSig}|${errSig}`;
}

function renderTimelineErrorBarMarkup(detail) {
  if (!detail || detail.status !== "error") return "";
  const errMsg = String(detail.lastError || "").trim();
  if (!errMsg) return "";
  const items = Array.isArray(detail.timeline) ? detail.timeline : [];
  if (items.some((it) => it?._optimistic && it?._optimisticStatus === "failed")) {
    return "";
  }
  const canQuotaRescue = Boolean(
    isQuotaOrRateLimitError(errMsg) &&
      getCrossEngineHandoffCandidates(detail.engine || "").length > 0
  );
  const rescueBtnHtml = canQuotaRescue
    ? `<button type="button" class="btn btn-compact btn-gold turn-quota-rescue-btn" data-action="open-quota-handoff-picker">${ICONS.cpu}<span>${esc(roomCopy().handoffQuotaRescueBtn || "Continue on another agent")}</span></button>`
    : "";
  return `<div class="timeline-error-bar${canQuotaRescue ? " has-rescue" : ""}" role="alert" data-err-sig="${esc(hashTextFnv1a(errMsg))}"><span class="timeline-error-dot" aria-hidden="true"></span><span class="timeline-error-text">${esc(errMsg)}</span>${rescueBtnHtml}</div>`;
}

function buildAskCardMarkupForDetail(detail) {
  if (!detail || detail.status !== "waiting" || !detail.pendingQuestion?.questions?.length) return "";
  const agentsAllowed = Boolean(state.capabilities?.agents);
  return renderPendingAskCardMarkup(detail, {
    UI_COPY,
    ICONS,
    selectedAskOptions: state.selectedAskOptionsBySession.get(detail.id) || null,
    canReply: Boolean(detail.canReply && agentsAllowed),
    canStop: Boolean(detail.canStop && agentsAllowed),
    sending: state.sending,
    stopping: state.stopping,
  });
}

function renderTimelineMarkup(detail) {
  const items = Array.isArray(detail.timeline) ? detail.timeline : [];
  const askCardHtml = buildAskCardMarkupForDetail(detail);
  const errorBarHtml = renderTimelineErrorBarMarkup(detail);
  const rawSegBannerHtml = state.rawSegmentViewBySession.has(detail.id)
    ? `<div class="handoff-raw-banner"><span>${esc(roomCopy().handoffRawBanner || "Viewing individual session segment")}</span><button type="button" class="btn btn-compact btn-gold" data-action="return-handoff-chain">${esc(roomCopy().handoffReturnChain || "Back to Merged Thread")}</button></div>`
    : "";
  if (state.showDetailSkeleton === detail.id && items.length === 0) {
    return renderTimelineSkeletonMarkup();
  }
  if (items.length === 0) {
    if (state.loadingDetailFor === detail.id) {
      return "";
    }
    if (askCardHtml || errorBarHtml || rawSegBannerHtml || detail.status === "running") {
      const runningBarHtml = renderTimelineRunningBarMarkup(detail, { UI_COPY, localizeToolMeta });
      return `<div class="timeline-inner" data-session-id="${esc(detail.id)}" data-oldest-seq="${esc(detail.oldestSeq ?? 1)}">${rawSegBannerHtml}${askCardHtml}${errorBarHtml}${runningBarHtml}</div>`;
    }
    const emptyHint = resolveTimelineEmptyHint(detail, {
      copy: UI_COPY,
      engineLabel: engineLabel(detail.engine),
      statusLabel,
    });
    return `
      <div class="empty-state">
        <div class="empty-hint">${esc(emptyHint)}</div>
      </div>
    `;
  }

  const barInner = renderTimelineHistoryBarContent(detail);
  const barHtml = `<div class="timeline-history-bar" id="timeline-history-bar"${barInner ? "" : " hidden"}>${barInner}</div>`;
  const rowsHtml = items.map((item, idx) => renderSingleTimelineItemMarkup(detail.id, item, idx)).join("");
  const runningBarHtml = renderTimelineRunningBarMarkup(detail, { UI_COPY, localizeToolMeta });

  return `<div class="timeline-inner" data-session-id="${esc(detail.id)}" data-oldest-seq="${esc(detail.oldestSeq ?? 1)}">${rawSegBannerHtml}${barHtml}${rowsHtml}${askCardHtml}${errorBarHtml}${runningBarHtml}</div>`;
}

const ENGINE_DEFAULT_PERM_OPTIONS = {
  antigravity: [
    { id: "request_review", labelKey: "agPermRequestReview", label: "Request Review" },
    { id: "default", labelKey: "agPermDefault", label: "Default" },
    { id: "auto", labelKey: "agPermAuto", label: "Auto" },
    { id: "turbo", labelKey: "agPermTurbo", label: "Turbo" },
  ],
  claude: [
    { id: "default", labelKey: "permModeDefault", label: "Default" },
    { id: "acceptEdits", labelKey: "permModeAcceptEdits", label: "Auto Edit" },
    { id: "plan", labelKey: "permModePlan", label: "Plan" },
    { id: "bypassPermissions", labelKey: "permModeBypass", label: "Full Auto" },
  ],
  codex: [
    { id: "untrusted", labelKey: "permModeUntrusted", label: "Suggest" },
    { id: "on-request", labelKey: "permModeOnRequest", label: "On Request" },
    { id: "on-failure", labelKey: "permModeOnFailure", label: "Auto Edit" },
    { id: "never", labelKey: "permModeNever", label: "Full Auto" },
  ],
  gemini: [
    { id: "default", labelKey: "permModeDefault", label: "Default" },
    { id: "auto_edit", labelKey: "permModeAcceptEdits", label: "Auto Edit" },
    { id: "yolo", labelKey: "permModeBypass", label: "YOLO" },
  ],
};

function supportsUniversalPermMode(detail) {
  if (!detail?.engine) return false;
  const eng = String(detail.engine).trim().toLowerCase();
  if (ENGINE_DEFAULT_PERM_OPTIONS[eng]) return true;
  if (detail.transport === "acp") return true;
  const cached = state.permModeByKey.get(detail.id || eng);
  return Boolean(cached && cached.available && Array.isArray(cached.options) && cached.options.length > 0);
}

function resolvePermOptionLabel(opt, fallbackMode = "") {
  const s = UI_COPY.session || {};
  if (opt && typeof opt === "object") {
    if (opt.labelKey && s[opt.labelKey]) return s[opt.labelKey];
    if (opt.label) return opt.label;
    if (opt.id) return opt.id;
  }
  const clean = String(fallbackMode || "").trim();
  const keyMap = {
    request_review: "agPermRequestReview",
    default: "permModeDefault",
    auto: "agPermAuto",
    turbo: "agPermTurbo",
    acceptEdits: "permModeAcceptEdits",
    plan: "permModePlan",
    bypassPermissions: "permModeBypass",
    untrusted: "permModeUntrusted",
    "on-request": "permModeOnRequest",
    "on-failure": "permModeOnFailure",
    never: "permModeNever",
    auto_edit: "permModeAcceptEdits",
    yolo: "permModeBypass",
  };
  return (keyMap[clean] && s[keyMap[clean]]) || clean || s.agPermTitle || "Permissions";
}

function getEffectivePermModeState(detail) {
  if (!detail?.engine) return { available: false, mode: "", options: [] };
  const eng = String(detail.engine).trim().toLowerCase();
  const key = detail.transport === "acp" ? detail.id || eng : eng;
  const cached = state.permModeByKey.get(key);
  if (cached) return cached;
  const fallbackOpts = ENGINE_DEFAULT_PERM_OPTIONS[eng] || [];
  const defaultMode = eng === "codex" ? "on-request" : eng === "antigravity" ? state.agPermPreset || "" : fallbackOpts[0]?.id || "";
  return {
    available: fallbackOpts.length > 0,
    mode: defaultMode,
    options: fallbackOpts,
    loadedAt: 0,
  };
}

async function ensureAntigravityPermissionsLoaded({ force = false, detail = state.activeDetail } = {}) {
  const target = detail || state.activeDetail;
  if (!target?.engine) return;
  const eng = String(target.engine).trim().toLowerCase();
  const key = target.transport === "acp" ? target.id || eng : eng;
  const cached = state.permModeByKey.get(key);
  if (state.agPermLoading) return;
  if (!force && cached?.loadedAt && Date.now() - cached.loadedAt < 15_000) return;
  state.agPermLoading = true;
  try {
    const qs = new URLSearchParams();
    if (target.id) qs.set("id", target.id);
    if (eng) qs.set("engine", eng);
    const res = await apiFetch(`/api/ui/sessions/permission-mode?${qs.toString()}`);
    if (res.ok && res.data) {
      const next = {
        available: Boolean(res.data.available),
        mode: String(res.data.mode || ""),
        options: Array.isArray(res.data.options) && res.data.options.length > 0
          ? res.data.options
          : ENGINE_DEFAULT_PERM_OPTIONS[eng] || [],
        live: Boolean(res.data.live),
        loadedAt: Date.now(),
      };
      state.permModeByKey.set(key, next);
      if (eng === "antigravity") {
        state.agPermAvailable = next.available;
        state.agPermPreset = next.mode;
        state.agPermLoadedAt = next.loadedAt;
      }
      if (state.activeDetail && (state.activeDetail.id === target.id || state.activeDetail.engine === target.engine)) {
        if (state.openCombo === "composer-ag-perm") {
          render();
        } else {
          const btn = document.querySelector('#composer-form [data-combo="composer-ag-perm"]');
          if (btn) {
            const tmp = document.createElement("div");
            tmp.innerHTML = renderComposerAgPermSelectorMarkup(state.activeDetail);
            const nextBtn = tmp.querySelector('[data-combo="composer-ag-perm"]');
            if (nextBtn) btn.outerHTML = nextBtn.outerHTML;
          }
        }
      }
    }
  } finally {
    state.agPermLoading = false;
  }
}

function renderPermissionBannerMarkup(detail) {
  const perm = detail?.pendingPermission;
  if (!perm || !state.capabilities?.agents) return "";
  const opts = Array.isArray(perm.options) ? perm.options : [];
  const isAg = perm.engine === "antigravity";
  const locText =
    perm.command ||
    (Array.isArray(perm.locations) && perm.locations.length > 0 ? perm.locations.join(", ") : "");
  const btnHtml = opts
    .map((opt) => {
      const kind = String(opt.kind || "");
      const isAllow = kind.startsWith("allow");
      const isReject = kind.startsWith("reject");
      const isPrimary = opt.optionId === "allow_once" || (!isAg && isAllow);
      const cls = isPrimary ? "btn btn-gold" : isReject ? "btn btn-danger" : "btn btn-ghost";
      const label = (opt.labelKey && UI_COPY.session?.[opt.labelKey]) || opt.name || opt.optionId;
      const allowAttr = typeof opt.allow === "boolean" ? ` data-allow="${opt.allow ? "1" : "0"}"` : "";
      const scopeAttr = opt.scope ? ` data-scope="${esc(opt.scope)}"` : "";
      return `<button type="button" class="${cls}" data-action="acp-permission" data-session-id="${esc(detail.id)}" data-task-id="${esc(detail.activeTaskId || "")}" data-request-id="${esc(perm.requestId || "")}" data-option-id="${esc(opt.optionId)}" data-interaction-type="${esc(perm.interactionType || "")}" data-trajectory-id="${esc(perm.trajectoryId || "")}" data-step-index="${esc(perm.stepIndex ?? "")}" data-abs-uri="${esc(perm.absolutePathUri || "")}" data-proposed-cmd="${esc(perm.proposedCommandLine || "")}"${allowAttr}${scopeAttr}${state.permissionBusy ? " disabled" : ""}>${esc(label)}</button>`;
    })
    .join("");
  const cancelBtn = isAg
    ? ""
    : `<button type="button" class="btn btn-ghost" data-action="acp-permission" data-session-id="${esc(detail.id)}" data-task-id="${esc(detail.activeTaskId || "")}" data-request-id="${esc(perm.requestId || "")}" data-cancelled="1"${state.permissionBusy ? " disabled" : ""}>${esc(UI_COPY.session.permissionCancel || "Cancel")}</button>`;
  const denyInputHtml = perm.allowDenyInstruction
    ? `<input type="text" id="permission-deny-input" class="permission-deny-input" placeholder="${esc(UI_COPY.session.agDenyPlaceholder || "Optional: tell the agent what to do instead")}" autocomplete="off" />`
    : "";

  return `
    <div class="permission-banner" data-perm-id="${esc(perm.requestId || "")}">
      <div class="permission-head">
        <span class="permission-tag">${esc(UI_COPY.session.permissionTitle || "Permission Request")}</span>
        ${perm.kind ? `<span class="permission-kind">${esc(perm.kind)}</span>` : ""}
      </div>
      <div class="permission-title">${esc(perm.title || "")}</div>
      ${locText ? `<pre class="permission-meta">${esc(locText)}</pre>` : ""}
      ${denyInputHtml}
      <div class="permission-actions">${btnHtml}${cancelBtn}</div>
    </div>
  `;
}

function findSurfacedQuotaProvider(item) {
  if (item?.activeProvider && typeof item.activeProvider === "object") {
    return item.activeProvider;
  }
  const allProviders = Array.isArray(item?.providers) ? item.providers : [];
  const defaultBucket = allProviders.find(
    (p) => p?.isDefault && p?.quotaStatus === "ok" && Array.isArray(p?.buckets) && p.buckets.length > 0
  );
  if (defaultBucket) return defaultBucket;
  const defaultLive = allProviders.find((p) => p?.isDefault && p?.quotaStatus === "ok" && p?.quotaText);
  if (defaultLive) return defaultLive;
  const bucketLive = allProviders.filter(
    (p) => p?.quotaStatus === "ok" && Array.isArray(p?.buckets) && p.buckets.length > 0
  );
  if (bucketLive.length === 1) return bucketLive[0];
  if (allProviders.length === 1 && allProviders[0]?.quotaStatus === "ok" && allProviders[0]?.quotaText) {
    return allProviders[0];
  }
  return null;
}

function resolveEngineQuotaSummary(engine, detail) {
  const wb = wbCopy();
  const s = UI_COPY.session || {};
  const eng = String(engine || "").toLowerCase();
  const item = (state.quotaData?.engines || []).find((e) => String(e?.engine || "").toLowerCase() === eng) || null;
  const items = [];
  let primaryPct = null;
  let statusText = "";

  if (item) {
    if (Array.isArray(item.groups) && item.groups.length > 0) {
      for (const grp of item.groups) {
        const grpTitle = String(grp.name || grp.label || grp.id || "").trim();
        for (const b of Array.isArray(grp.buckets) ? grp.buckets : []) {
          const frac = resolveQuotaBucketFraction(b);
          const pct = frac !== null ? Math.round(frac * 100) : null;
          if (pct !== null && (primaryPct === null || pct < primaryPct)) primaryPct = pct;
          items.push({
            label: localizeQuotaBucketLabel(b, UI_COPY, { includeGroup: true, groupName: grpTitle }),
            pct,
            resetText: formatQuotaResetDisplay(b.resetAt || b.resetTime || b.reset_time),
          });
        }
      }
    } else if (Array.isArray(item.buckets) && item.buckets.length > 0) {
      for (const b of item.buckets) {
        const frac = resolveQuotaBucketFraction(b);
        const pct = frac !== null ? Math.round(frac * 100) : null;
        if (primaryPct === null && pct !== null) primaryPct = pct;
        items.push({
          label: localizeQuotaBucketLabel(b, UI_COPY),
          pct,
          resetText: formatQuotaResetDisplay(b.resetAt || b.resetTime || b.reset_time),
        });
      }
    } else if (Array.isArray(item.tiers) && item.tiers.length > 0) {
      for (const t of item.tiers) {
        const frac = resolveQuotaBucketFraction(t);
        const pct = frac !== null ? Math.round(frac * 100) : null;
        if (pct !== null && (primaryPct === null || pct < primaryPct)) primaryPct = pct;
        items.push({
          label: localizeQuotaBucketLabel(t, UI_COPY),
          pct,
          resetText: formatQuotaResetDisplay(t.resetAt || t.resetTime),
        });
      }
    } else {
      const surfaced = findSurfacedQuotaProvider(item);
      if (surfaced && Array.isArray(surfaced.buckets) && surfaced.buckets.length > 0) {
        for (const b of surfaced.buckets) {
          const frac = resolveQuotaBucketFraction(b);
          const pct = frac !== null ? Math.round(frac * 100) : null;
          if (primaryPct === null && pct !== null) primaryPct = pct;
          items.push({
            label: `${surfaced.name || surfaced.id} · ${localizeQuotaBucketLabel(b, UI_COPY)}`,
            pct,
            resetText: formatQuotaResetDisplay(b.resetAt || b.resetTime || b.reset_time),
          });
        }
      } else if (surfaced?.quotaText) {
        statusText = surfaced.name ? `${surfaced.name} · ${surfaced.quotaText}` : surfaced.quotaText;
      } else if (item.credits?.balance !== undefined && item.credits?.balance !== null && String(item.credits.balance).trim()) {
        statusText = `${s.quotaBalance || "Balance"}: ${item.credits.balance}`;
      }
    }

    if (!statusText && items.length === 0) {
      const qStat = item.quotaStatus || item.status || "";
      if (qStat === "logged_in_unexposed") {
        statusText = s.quotaLoggedInUnexposed || "Signed in · No quota API";
      } else if (qStat === "third_party_only") {
        statusText = (s.quotaThirdPartyBadge || "3rd-Party ({count})").replace(
          "{count}",
          String((item.providers || []).length)
        );
      } else if (qStat === "unauthenticated") {
        statusText = s.quotaUnauthenticated || "Not signed in";
      } else if (qStat === "not_exposed") {
        statusText = s.quotaNotExposed || "Not exposed";
      } else if (state.quotaLoading) {
        statusText = wb.ringQuotaLoading || s.quotaRefreshing || "Loading...";
      } else {
        statusText = wb.ringQuotaNoDataHint || s.quotaUnavailable || "No quota data yet — click All Quotas to refresh";
      }
    }
  }

  if (primaryPct === null && detail?.usage?.quotaPct !== undefined && detail?.usage?.quotaPct !== null) {
    const rawPct = Number(detail.usage.quotaPct);
    if (Number.isFinite(rawPct)) {
      primaryPct = Math.max(0, Math.min(100, Math.round(rawPct)));
    }
  }
  if (!statusText && items.length === 0 && detail?.usage?.quotaLabel) {
    statusText = detail.usage.quotaLabel;
  }

  const fallbackText = state.quotaLoading
    ? wb.ringQuotaLoading || s.quotaRefreshing || "Loading..."
    : wb.ringQuotaNoDataHint || s.quotaUnavailable || "No quota data yet — click All Quotas to refresh";

  return {
    pct: primaryPct,
    statusText: statusText || fallbackText,
    items: items.slice(0, 4),
  };
}

function resolveComposerTelemetryState(detail) {
  const u = detail?.usage || {};
  const ctxTokens = Number(u.contextTokens || 0);
  const ctxWindow = Number(u.contextWindow || 0);
  const ctxPct =
    ctxWindow > 0 && ctxTokens >= 0
      ? Math.min(100, Math.max(0, Math.round((ctxTokens / ctxWindow) * 100)))
      : null;
  const quota = resolveEngineQuotaSummary(detail?.engine, detail);
  const primaryPct = ctxPct !== null ? ctxPct : quota.pct;
  let tone = "is-empty";
  if (primaryPct !== null) {
    if ((ctxPct !== null && ctxPct >= 85) || (quota.pct !== null && quota.pct <= 15)) {
      tone = "is-crit";
    } else if ((ctxPct !== null && ctxPct >= 65) || (quota.pct !== null && quota.pct <= 35)) {
      tone = "is-warn";
    } else {
      tone = "is-active";
    }
  }
  return { ctxTokens, ctxWindow, ctxPct, quota, primaryPct, tone };
}

function renderMiniStatusRingSvg(detail) {
  const { ctxPct, quota, primaryPct, tone } = resolveComposerTelemetryState(detail);
  const outerR = 7.2;
  const outerCirc = 2 * Math.PI * outerR;
  const outerPct = primaryPct !== null ? primaryPct : 0;
  const outerOffset = outerCirc * (1 - outerPct / 100);
  const showInner = ctxPct !== null && quota.pct !== null;
  const innerR = 3.8;
  const innerCirc = 2 * Math.PI * innerR;
  const innerOffset = showInner ? innerCirc * (1 - quota.pct / 100) : innerCirc;

  return `
    <svg class="composer-ring-svg ${tone}" width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
      <circle class="composer-ring-track" cx="10" cy="10" r="${outerR}" fill="none" stroke-width="2.2"></circle>
      ${
        primaryPct !== null
          ? `<circle class="composer-ring-fill" cx="10" cy="10" r="${outerR}" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${outerCirc.toFixed(2)}" stroke-dashoffset="${outerOffset.toFixed(2)}" transform="rotate(-90 10 10)"></circle>`
          : ""
      }
      ${
        showInner
          ? `<circle class="composer-ring-track-inner" cx="10" cy="10" r="${innerR}" fill="none" stroke-width="1.8"></circle>
             <circle class="composer-ring-fill-inner" cx="10" cy="10" r="${innerR}" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="${innerCirc.toFixed(2)}" stroke-dashoffset="${innerOffset.toFixed(2)}" transform="rotate(-90 10 10)"></circle>`
          : ""
      }
    </svg>
  `;
}

function renderRingPopoverMarkup(detail) {
  if (!state.ringPopoverOpen || !detail) return "";
  const wb = wbCopy();
  const s = UI_COPY.session || {};
  const { ctxTokens, ctxWindow, ctxPct, quota } = resolveComposerTelemetryState(detail);
  const ctxText =
    ctxTokens > 0
      ? `${formatTokensCompact(ctxTokens)}${ctxWindow > 0 ? ` / ${formatTokensCompact(ctxWindow)}` : ""}`
      : wb.telemetryEmpty || "—";
  const ctxPctText = ctxPct !== null ? `${ctxPct}%` : "";
  const ctxBarCls = ctxPct === null ? "" : ctxPct >= 85 ? " is-crit" : ctxPct >= 65 ? " is-warn" : "";

  const quotaRowsHtml =
    quota.items.length > 0
      ? quota.items
          .map((it) => {
            const fillCls = it.pct === null ? "" : it.pct <= 15 ? " is-crit" : it.pct <= 35 ? " is-warn" : "";
            return `
              <div class="ring-pop-item">
                <div class="ring-pop-row">
                  <span class="ring-pop-k">${esc(it.label)}${it.resetText ? ` · ${esc(it.resetText)}` : ""}</span>
                  <span class="ring-pop-v">${it.pct !== null ? `${it.pct}% ${esc(s.quotaRemaining || "left")}` : "—"}</span>
                </div>
                ${
                  it.pct !== null
                    ? `<div class="ring-pop-track"><div class="ring-pop-fill${fillCls}" style="width:${it.pct}%"></div></div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")
      : `<div class="ring-pop-status">${esc(quota.statusText)}</div>`;

  return `
    <div class="composer-ring-popover" data-ring-popover="1" role="dialog" aria-label="${esc(wb.ringStatusTitle || "Live Status")}">
      <div class="ring-pop-head">
        <span class="ring-pop-title">${esc(wb.ringStatusTitle || "Live Status")}</span>
        <button type="button" class="btn btn-compact" data-action="open-quota">${esc(wb.ringQuotaClickHint || "All Quotas")}</button>
      </div>
      <div class="ring-pop-section">
        <div class="ring-pop-row">
          <span class="ring-pop-k">${esc(wb.ringContextLabel || "Context")}</span>
          <span class="ring-pop-v">${esc(ctxText)}${ctxPctText ? ` (${esc(ctxPctText)})` : ""}</span>
        </div>
        ${
          ctxPct !== null
            ? `<div class="ring-pop-track"><div class="ring-pop-fill${ctxBarCls}" style="width:${ctxPct}%"></div></div>`
            : ""
        }
      </div>
      <div class="ring-pop-section">
        <div class="ring-pop-row">
          <span class="ring-pop-k">${esc(wb.ringQuotaLabel || "Engine Quota")} · ${esc(engineLabel(detail.engine))}</span>
        </div>
        ${quotaRowsHtml}
      </div>
    </div>
  `;
}

function renderComposerRingWrapMarkup(detail) {
  const wb = wbCopy();
  const { ctxTokens, ctxWindow, ctxPct, quota } = resolveComposerTelemetryState(detail);
  const titleParts = [
    `${wb.ringContextLabel || "Context"}: ${ctxTokens > 0 ? `${formatTokensCompact(ctxTokens)}${ctxWindow > 0 ? `/${formatTokensCompact(ctxWindow)}` : ""}${ctxPct !== null ? ` (${ctxPct}%)` : ""}` : "—"}`,
    `${wb.ringQuotaLabel || "Quota"}: ${quota.pct !== null ? `${quota.pct}%` : quota.statusText}`,
  ];
  return `
    <div class="composer-ring-wrap" id="composer-ring-wrap">
      <button
        type="button"
        class="btn btn-icon composer-ring-btn${state.ringPopoverOpen ? " is-active" : ""}"
        data-action="toggle-ring-popover"
        aria-label="${esc(titleParts.join(" · "))}"
        aria-expanded="${state.ringPopoverOpen ? "true" : "false"}"
      >
        ${renderMiniStatusRingSvg(detail)}
      </button>
      ${renderRingPopoverMarkup(detail)}
    </div>
  `;
}

function patchRingWrapOnly({ skipHistorySync = false } = {}) {
  const wrap = document.getElementById("composer-ring-wrap");
  if (!wrap || !state.activeDetail) return;
  wrap.outerHTML = renderComposerRingWrapMarkup(state.activeDetail);
  if (state.ringPopoverOpen) positionRingPopover();
  if (!skipHistorySync) mobileHistory.scheduleSync();
}

function renderComposerChipsMarkup(detail) {
  const sid = detail?.id || "";
  if (!sid) return "";
  const wb = wbCopy();
  const pickedSkills = state.selectedSkillsBySession.get(sid) || [];
  const pickedCaps = state.selectedCapabilitiesBySession.get(sid) || [];
  const pickedPresets = state.selectedPresetsBySession.get(sid) || [];
  const attachments = getSessionAttachments(sid);
  const snippets = getSessionSnippets(sid);
  const capDefs = new Map(getEngineQuickCapabilities(detail.engine).map((c) => [c.id, c]));
  const presetDefs = new Map(getWorkflowPresets().map((p) => [p.id, p]));
  const totalCount = pickedSkills.length + pickedCaps.length + pickedPresets.length + attachments.length + snippets.length;
  if (totalCount === 0) return "";

  const expandedSnip = snippets.find((sn) => sn.expanded) || null;
  return `
    <div class="composer-chips" id="composer-chips-region">
      ${attachments
        .map((att) => {
          const isImg = att.kind === "image" && att.previewUrl;
          const sizeText = att.uploading ? wb.uploadingFile || "Uploading..." : formatBytes(att.size);
          return `
            <span class="composer-chip composer-att-chip${att.uploading ? " is-uploading" : ""}" title="${esc(att.name)} · ${esc(sizeText)}">
              ${
                isImg
                  ? `<img class="composer-att-thumb" src="${esc(att.previewUrl)}" alt="${esc(att.name)}" />`
                  : `<span class="composer-att-icon">${ICONS.paperclip}</span>`
              }
              <span class="composer-att-name">${esc(att.name)}</span>
              <span class="composer-att-meta">${esc(sizeText)}</span>
              <button type="button" class="composer-chip-remove" data-action="remove-attachment" data-local-id="${esc(att.localId)}" aria-label="Remove attachment">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
      ${snippets
        .map((sn) => {
          const statStr = String(wb.snippetStats || "{chars} chars · {lines} lines")
            .replace("{chars}", String(sn.charCount))
            .replace("{lines}", String(sn.lineCount));
          return `
            <span class="composer-chip composer-snippet-chip${sn.expanded ? " is-active" : ""}">
              <button type="button" class="composer-chip-toggle" data-action="toggle-snippet-preview" data-snippet-id="${esc(sn.id)}" title="${esc(wb.snippetToggle || "Toggle snippet")}">
                ${ICONS.fileText}
                <span>${esc(wb.snippetLabel || "Snippet")} · ${esc(statStr)}</span>
              </button>
              <button type="button" class="composer-chip-remove" data-action="remove-snippet" data-snippet-id="${esc(sn.id)}" aria-label="Remove snippet">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
      ${pickedPresets
        .map((presetId) => {
          const pre = presetDefs.get(presetId) || { id: presetId, slash: `/${presetId}`, label: `/${presetId}`, desc: "", icon: ICONS.layers };
          return `
            <span class="composer-chip is-preset" title="${esc(pre.desc || pre.label || pre.slash)}">
              ${pre.icon}
              <span>${esc(pre.label || pre.slash)}</span>
              <button type="button" class="composer-chip-remove" data-action="remove-preset-chip" data-preset="${esc(presetId)}" aria-label="Remove preset">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
      ${pickedCaps
        .map((capId) => {
          const cap = capDefs.get(capId) || { id: capId, label: capId, desc: "", icon: ICONS.sparkles };
          return `
            <span class="composer-chip is-cap" title="${esc(cap.desc || cap.label)}">
              ${cap.icon}
              <span>${esc(cap.label)}</span>
              <button type="button" class="composer-chip-remove" data-action="remove-capability-chip" data-cap="${esc(capId)}" aria-label="Remove capability">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
      ${pickedSkills
        .map((sk) => {
          const rawSkill = (state.skills || []).find((item) => item.name === sk);
          const meta = localizeCommandOrSkillMeta(sk, rawSkill?.description || "", UI_COPY);
          const tip = meta.description
            ? `${meta.localized && meta.label ? `${meta.label} — ` : ""}${meta.description}`
            : `/${sk}`;
          return `
            <span class="composer-chip" title="${esc(tip)}">
              <span>/${esc(sk)}</span>
              <button type="button" class="composer-chip-remove" data-action="remove-skill-chip" data-skill="${esc(sk)}" aria-label="Remove skill">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
    </div>
    ${
      expandedSnip
        ? `<pre class="composer-snippet-preview" id="composer-snippet-preview">${esc(expandedSnip.content)}</pre>`
        : ""
    }
  `;
}

function patchComposerAttachmentTray() {
  const form = document.getElementById("composer-form");
  if (!form || !state.activeDetail) return;
  const oldTray = document.getElementById("composer-chips-region");
  const oldPreview = document.getElementById("composer-snippet-preview");
  if (oldTray) oldTray.remove();
  if (oldPreview) oldPreview.remove();
  const nextHtml = renderComposerChipsMarkup(state.activeDetail);
  const textarea = document.getElementById("composer-input");
  if (nextHtml && textarea) {
    textarea.insertAdjacentHTML("beforebegin", nextHtml);
  }
  const plusBtn = form.querySelector(".composer-plus-btn");
  if (plusBtn) {
    const sid = state.activeDetail.id;
    const hasTools =
      (state.selectedSkillsBySession.get(sid) || []).length > 0 ||
      (state.selectedCapabilitiesBySession.get(sid) || []).length > 0 ||
      (state.selectedPresetsBySession.get(sid) || []).length > 0 ||
      getSessionAttachments(sid).length > 0 ||
      getSessionSnippets(sid).length > 0;
    plusBtn.classList.toggle("is-active", state.openCombo === "plus" || state.openCombo === "mention" || state.openCombo === "skills" || hasTools);
    let dot = plusBtn.querySelector(".composer-plus-dot");
    if (hasTools && !dot) {
      plusBtn.insertAdjacentHTML("beforeend", '<span class="composer-plus-dot" aria-hidden="true"></span>');
    } else if (!hasTools && dot) {
      dot.remove();
    }
  }
}

function resolveComposerPlaceholder(detail) {
  if (detail?.status === "running") {
    return detail.engine === "antigravity"
      ? UI_COPY.session.steerPlaceholder || UI_COPY.session.inputPlaceholder
      : UI_COPY.session.queuePlaceholder;
  }
  return UI_COPY.session.inputPlaceholder;
}

function renderQueueBannerMarkup(detail) {
  const queuedItems = Array.isArray(detail?.queuedItems) ? detail.queuedItems : [];
  if (queuedItems.length === 0) return "";
  const summaryText = String(UI_COPY.session.queuedSummary || "{count} queued").replace(
    "{count}",
    String(queuedItems.length)
  );
  const previewLines = queuedItems
    .slice(0, 2)
    .map((it, idx) => {
      const raw = String(it?.prompt || "").replace(/\s+/g, " ").trim();
      const clipped = raw.length > 72 ? `${raw.slice(0, 71)}…` : raw;
      return `<span class="queue-banner-item" title="${esc(raw)}">${queuedItems.length > 1 ? `<span class="queue-banner-idx">${idx + 1}.</span>` : ""}${esc(clipped)}</span>`;
    })
    .join("");
  const extraCount = queuedItems.length > 2 ? `<span class="queue-banner-more">+${queuedItems.length - 2}</span>` : "";
  return `
    <div class="queue-banner">
      <div class="queue-banner-main">
        <span class="queue-banner-badge">${esc(UI_COPY.session.queuedBadge)} · ${queuedItems.length}</span>
        <span class="queue-banner-meta">${esc(summaryText)}</span>
        <div class="queue-banner-previews">${previewLines}${extraCount}</div>
      </div>
      <button type="button" class="btn btn-ghost btn-compact queue-banner-clear" data-action="clear-queue">${esc(UI_COPY.session.clearQueue)}</button>
    </div>
  `;
}

function renderComposerModeHintMarkup(detail) {
  if (!detail || detail.status !== "running") return "";
  const isSteer = detail.engine === "antigravity";
  const text = isSteer
    ? UI_COPY.session.runningSteerHint || "运行中 · 发送将实时追加引导"
    : UI_COPY.session.runningQueueHint || "运行中 · 发送将排队等待本轮结束";
  return `
    <div class="composer-mode-hint${isSteer ? " is-steer" : " is-queue"}" role="status" aria-live="polite">
      <span class="composer-mode-dot" aria-hidden="true"></span>
      <span class="composer-mode-text">${esc(text)}</span>
    </div>
  `;
}

function resolveComposerSecretBannerState(detail) {
  if (!detail || !detail.canReply || !state.capabilities?.agents) return null;
  if (!getActiveWorkspaceCwd()) return null;
  const draft = String(state.draftBySession.get(detail.id) || "");
  const sniff = detectPotentialSecret(draft);
  if (!sniff.detected) return null;
  const secretHash = hashTextFnv1a(sniff.extractedValue);
  const dismissed = state.dismissedSecretHashesBySession.get(detail.id);
  if (dismissed && dismissed.has(secretHash)) return null;
  return { sniff, secretHash };
}

function renderComposerSecretBannerMarkup(detail) {
  const matched = resolveComposerSecretBannerState(detail);
  if (!matched) return "";
  const wb = wbCopy();
  return `
    <div class="composer-secret-banner" role="region" aria-label="${esc(wb.envSecretModalTitle || "Save Secret to .env")}">
      <span class="composer-secret-icon" aria-hidden="true">${ICONS.key}</span>
      <span class="composer-secret-text">${esc(wb.secretSniffPrompt || "Potential secret detected · Save to project .env (keep out of chat)?")}</span>
      <div class="composer-secret-actions">
        <button type="button" class="btn btn-gold btn-compact composer-secret-save-btn" data-action="open-env-secret-from-sniff">${esc(wb.secretSniffSaveBtn || "Save to .env")}</button>
        <button type="button" class="btn btn-ghost btn-compact composer-secret-ignore-btn" data-action="dismiss-env-secret-sniff">${esc(wb.secretSniffIgnoreBtn || "Ignore")}</button>
      </div>
    </div>
  `;
}

function patchComposerSecretBanner() {
  const el = document.getElementById("composer-secret-region");
  if (el && state.activeDetail) {
    el.innerHTML = renderComposerSecretBannerMarkup(state.activeDetail);
  }
}

function closeEnvSecretModalState() {
  state.showEnvSecretModal = false;
  state.envSecretKey = "";
  state.envSecretValue = "";
  state.envSecretVisible = false;
  state.envSecretSaving = false;
  state.envSecretDetected = null;
}

function openEnvSecretModal() {
  const sid = state.activeDetail?.id || "";
  const draft = sid ? String(state.draftBySession.get(sid) || "") : "";
  const sniff = detectPotentialSecret(draft);
  state.openCombo = "";
  state.openComboFromPlus = false;
  state.comboQuery = "";
  state.showCreateModal = false;
  state.showProjectModal = false;
  state.showPermsModal = false;
  state.showQuotaModal = false;
  state.envSecretKey = sniff.detected ? sniff.suggestedKey : "";
  state.envSecretValue = sniff.detected ? sniff.extractedValue : "";
  state.envSecretVisible = false;
  state.envSecretSaving = false;
  state.envSecretDetected = sniff.detected ? sniff : null;
  state.showEnvSecretModal = true;
  render();
  const keyInp = document.getElementById("env-secret-key-input");
  const valInp = document.getElementById("env-secret-value-input");
  if (state.envSecretKey && !state.envSecretValue) {
    valInp?.focus();
  } else {
    keyInp?.focus();
    keyInp?.select?.();
  }
}

function resolveClientStopCapability(detail) {
  if (!detail) return { stopMode: "unsupported", canStop: false, remoteStopSupported: false };
  const status = String(detail.status || "ready");
  const isActive = status === "running" || status === "waiting";
  const queuedCount = Math.max(0, Number(detail.queuedCount || 0));
  const rawMode = String(detail.stopMode || "").trim();
  if (rawMode === "hard") {
    return {
      stopMode: "hard",
      remoteStopSupported: true,
      canStop: Boolean(detail.canStop || isActive || queuedCount > 0),
    };
  }
  if (rawMode === "queue_only") {
    return {
      stopMode: queuedCount > 0 ? "queue_only" : "unsupported",
      remoteStopSupported: false,
      canStop: queuedCount > 0,
    };
  }
  if (rawMode === "unsupported") {
    if (queuedCount > 0) {
      return { stopMode: "queue_only", remoteStopSupported: false, canStop: true };
    }
    return { stopMode: "unsupported", remoteStopSupported: false, canStop: false };
  }
  if (detail.canStop || detail.remoteStopSupported) {
    return {
      stopMode: "hard",
      remoteStopSupported: true,
      canStop: Boolean(detail.canStop),
    };
  }
  if (queuedCount > 0) {
    return { stopMode: "queue_only", remoteStopSupported: false, canStop: true };
  }
  return { stopMode: "unsupported", remoteStopSupported: false, canStop: false };
}

function renderComposerStopButtonMarkup(detail) {
  if (!detail) return "";
  const isRunning = detail.status === "running";
  const isStoppable = isRunning || detail.status === "waiting";
  const stopCap = resolveClientStopCapability(detail);
  if (stopCap.stopMode === "hard" && stopCap.canStop && isStoppable) {
    const tip = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stop;
    return `<button type="button" class="btn btn-icon btn-danger composer-stop-btn" data-action="stop-session" data-stop-mode="hard" ${state.stopping ? "disabled" : ""} data-tip="${esc(tip)}" aria-label="${esc(tip)}">${ICONS.stop}</button>`;
  }
  if (stopCap.stopMode === "queue_only" && Number(detail.queuedCount || 0) > 0) {
    const tip = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopQueueOnly || UI_COPY.session.stop;
    return `<button type="button" class="btn btn-icon btn-stop-queue composer-stop-btn" data-action="stop-session" data-stop-mode="queue_only" ${state.stopping ? "disabled" : ""} data-tip="${esc(tip)}" aria-label="${esc(tip)}">${ICONS.stop}</button>`;
  }
  if (isRunning && stopCap.stopMode === "unsupported") {
    const tip = UI_COPY.session.stopUnsupported || "Remote stop is not supported on this engine";
    return `<button type="button" class="btn btn-icon btn-stop-unsupported composer-stop-btn" data-stop-mode="unsupported" disabled data-tip="${esc(tip)}" aria-label="${esc(tip)}">${ICONS.stop}</button>`;
  }
  return "";
}

function renderComposerSendButtonMarkup(detail) {
  const isRunning = detail?.status === "running";
  const isStoppable = isRunning || detail?.status === "waiting";
  const willQueue = isRunning && detail?.engine !== "antigravity";
  const hasPayload = typeof hasComposerPayload === "function" ? hasComposerPayload(detail?.id) : false;
  const stopCap = resolveClientStopCapability(detail);

  if (state.sending) {
    return `<button type="submit" class="btn btn-gold btn-icon composer-send-btn" disabled title="${esc(UI_COPY.session.sending)}" aria-label="${esc(UI_COPY.session.sending)}"><span class="spin-glyph" style="display:inline-flex;">${ICONS.loader}</span></button>`;
  }
  if (isStoppable && detail?.canStop && !hasPayload) {
    if (stopCap.stopMode === "queue_only" && Number(detail?.queuedCount || 0) > 0) {
      const qTitle = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopQueueOnly || UI_COPY.session.stopShort;
      return `<button type="button" class="btn btn-icon composer-send-btn is-stop-queue" data-action="stop-session" data-stop-mode="queue_only" ${state.stopping ? "disabled" : ""} title="${esc(qTitle)}" aria-label="${esc(qTitle)}">${ICONS.stop}</button>`;
    }
    const stopTitle = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopShort || UI_COPY.session.stop;
    return `<button type="button" class="btn btn-icon composer-send-btn is-stop" data-action="stop-session" data-stop-mode="hard" ${state.stopping ? "disabled" : ""} title="${esc(stopTitle)}" aria-label="${esc(stopTitle)}">${ICONS.stop}</button>`;
  }
  if (!hasPayload && stopCap.stopMode === "queue_only" && Number(detail?.queuedCount || 0) > 0) {
    const qTitle = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopQueueOnly || UI_COPY.session.stopShort;
    return `<button type="button" class="btn btn-icon composer-send-btn is-stop-queue" data-action="stop-session" data-stop-mode="queue_only" ${state.stopping ? "disabled" : ""} title="${esc(qTitle)}" aria-label="${esc(qTitle)}">${ICONS.stop}</button>`;
  }
  if (!hasPayload && isRunning && stopCap.stopMode === "unsupported") {
    const unsupTitle = UI_COPY.session.stopUnsupported || "Remote stop is not supported on this engine";
    return `<button type="button" class="btn btn-icon composer-send-btn is-stop-unsupported" data-stop-mode="unsupported" disabled title="${esc(unsupTitle)}" aria-label="${esc(unsupTitle)}">${ICONS.stop}</button>`;
  }
  const sendLabel = willQueue ? UI_COPY.session.queueSend : UI_COPY.session.send;
  return `<button type="submit" class="btn btn-gold btn-icon composer-send-btn${willQueue ? " is-queue" : ""}" title="${esc(sendLabel)}" aria-label="${esc(sendLabel)}">${ICONS.arrowUp}</button>`;
}

function renderComposerActionButtonsMarkup(detail) {
  return renderComposerSendButtonMarkup(detail);
}

function patchComposerSendButton() {
  const modeEl = document.getElementById("composer-mode-region");
  if (modeEl && state.activeDetail) {
    const hasDraft = Boolean(String(state.draftBySession.get(state.activeDetail.id) || "").trim());
    patchRegionHtmlIfChanged(modeEl, hasDraft ? renderComposerModeHintMarkup(state.activeDetail) : "");
  }
  const group = document.getElementById("composer-action-group");
  if (group && state.activeDetail) {
    group.innerHTML = renderComposerActionButtonsMarkup(state.activeDetail);
    return;
  }
  const btn = document.querySelector("#composer-form .composer-send-btn");
  if (!btn || !state.activeDetail) return;
  btn.outerHTML = renderComposerSendButtonMarkup(state.activeDetail);
}

function renderComposerPlusPopoverMarkup(detail) {
  if (state.openCombo !== "plus" || !detail) return "";
  const wb = wbCopy();
  const hasCwd = Boolean(getActiveWorkspaceCwd());
  const sid = detail.id || "";
  const toolsCount =
    (state.selectedSkillsBySession.get(sid) || []).length +
    (state.selectedCapabilitiesBySession.get(sid) || []).length +
    (state.selectedPresetsBySession.get(sid) || []).length;
  return `
    <div class="combo-popover composer-popover plus-popover" data-combo-popover="plus">
      <div class="composer-popover-head">
        <span class="composer-section-label">${esc(wb.plusMenuTitle || "Add Context & Files")}</span>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wb.closePopover || "Close")}">${ICONS.close}</button>
      </div>
      <div class="plus-menu-list">
        <button type="button" class="plus-menu-item" data-action="plus-upload-file">
          <span class="plus-menu-icon">${ICONS.upload}</span>
          <span class="plus-menu-label">${esc(wb.plusUploadFile || "Upload File / Image")}</span>
        </button>
        <button type="button" class="plus-menu-item" data-action="plus-open-mention" ${hasCwd ? "" : "disabled"}>
          <span class="plus-menu-icon">${ICONS.atSign}</span>
          <span class="plus-menu-label">${esc(wb.plusMentionFile || "@ Cite Workspace File")}</span>
        </button>
        <button type="button" class="plus-menu-item" data-action="plus-open-skills">
          <span class="plus-menu-icon">${ICONS.sparkles}</span>
          <span class="plus-menu-label">${esc(wb.plusSkills || "/ Skills & Capabilities")}</span>
          ${toolsCount > 0 ? `<span class="combo-item-meta">${toolsCount}</span>` : ""}
        </button>
        <button type="button" class="plus-menu-item" data-action="plus-open-env-secret" ${hasCwd ? "" : "disabled"}>
          <span class="plus-menu-icon">${ICONS.key}</span>
          <span class="plus-menu-label">${esc(wb.plusSaveEnvSecret || "Save Secret (.env)")}</span>
        </button>
      </div>
    </div>
  `;
}

function renderComposerMentionPopoverMarkup() {
  if (state.openCombo !== "mention") return "";
  const wb = wbCopy();
  return `
    <div class="combo-popover composer-popover mention-popover" data-combo-popover="mention">
      <div class="composer-popover-head">
        ${
          state.openComboFromPlus
            ? `<button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="plus-back-menu" aria-label="${esc(wb.backLabel || "Back")}">${ICONS.back}</button>`
            : ""
        }
        <div class="combo-search-wrap">
          <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wb.mentionSearchPlaceholder || "Search workspace files...")}" autocomplete="off" />
        </div>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wb.closePopover || "Close")}">${ICONS.close}</button>
      </div>
      <div class="combo-list composer-popover-list" id="combo-list-region">${renderComboListMarkup("mention")}</div>
    </div>
  `;
}

function renderComposerEffortSegmentedMarkup(detail) {
  const ms = resolveComposerModelState(detail);
  if (!ms.showEffort) return "";
  const defaultEffLabel = ms.catalogDefaultEff
    ? `${effortDisplayLabel("")} (${effortDisplayLabel(ms.catalogDefaultEff, { short: true })})`
    : effortDisplayLabel("");
  const segItems = [
    { id: "", label: defaultEffLabel },
    ...ms.efforts.map((eff) => ({ id: eff, label: effortDisplayLabel(eff, { short: true }) })),
  ];
  return `
    <div class="composer-effort-section">
      <div class="composer-section-head">
        <span class="composer-section-label">${esc(UI_COPY.session.effortLabel || "Reasoning")}</span>
        ${ms.effectiveEffort ? `<span class="composer-section-badge">${esc(effortDisplayLabel(ms.effectiveEffort))}</span>` : ""}
      </div>
      <div class="composer-effort-seg" role="group" aria-label="${esc(UI_COPY.session.effortLabel || "Reasoning")}">
        ${segItems
          .map(
            (it) => `
              <button
                type="button"
                class="composer-effort-btn${ms.curEffort === it.id ? " is-active" : ""}"
                data-action="pick-composer-effort"
                data-effort="${esc(it.id)}"
              >${esc(it.label)}</button>
            `
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderComposerModelPopoverMarkup(detail) {
  if (state.openCombo !== "composer-model" || !detail?.engine) return "";
  const ms = resolveComposerModelState(detail);
  const hasCross = getCrossEngineHandoffCandidates(detail.engine).length > 0;
  if (!ms.hasModels && !ms.showEffort && !hasCross) return "";
  return `
    <div class="combo-popover composer-popover" data-combo-popover="composer-model">
      <div class="composer-popover-head">
        <div class="combo-search-wrap">
          <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(UI_COPY.session.modelSearchPlaceholder || "Search model...")}" autocomplete="off" />
        </div>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wbCopy().closePopover || "Close")}">${ICONS.close}</button>
      </div>
      <div class="combo-list composer-popover-list" id="combo-list-region">${renderComboListMarkup("composer-model")}</div>
      ${renderComposerEffortSegmentedMarkup(detail)}
    </div>
  `;
}

function renderComposerModelSelectorsMarkup(detail) {
  if (!detail?.engine) return "";
  const ms = resolveComposerModelState(detail);
  const hasCross = getCrossEngineHandoffCandidates(detail.engine).length > 0;
  if (!ms.hasModels && !ms.showEffort && !hasCross) return "";
  const pendingHandoff = getPendingHandoffTarget(detail);
  const isCustom = Boolean(pendingHandoff || ms.savedModel || ms.curEffort);
  const handoffModelLabel = pendingHandoff?.model
    ? modelDisplayLabel(pendingHandoff.engine, pendingHandoff.model)
    : "";
  const displayTrigger = pendingHandoff
    ? `↪ ${engineLabel(pendingHandoff.engine)}${handoffModelLabel ? ` · ${handoffModelLabel}` : ""}`
    : ms.triggerText;
  const titleParts = pendingHandoff
    ? [`${roomCopy().handoffArmedPrefix || "Handoff"}: ${displayTrigger}`]
    : [
        `${UI_COPY.session.modelLabel || "Model"}: ${ms.activeModelLabel}`,
        ms.showEffort && ms.effectiveEffort
          ? `${UI_COPY.session.effortLabel || "Reasoning"}: ${effortDisplayLabel(ms.effectiveEffort)}`
          : "",
      ].filter(Boolean);

  return `
    <button
      type="button"
      class="composer-tool-btn composer-model-btn${state.openCombo === "composer-model" || isCustom ? " is-active" : ""}${pendingHandoff ? " is-handoff-armed" : ""}"
      data-action="toggle-combo"
      data-combo="composer-model"
      title="${esc(titleParts.join(" · "))}"
    >
      ${ICONS.cpu}
      <span class="composer-model-btn-text">${esc(displayTrigger)}</span>
      <span class="composer-btn-caret">${ICONS.chevronDown}</span>
    </button>
  `;
}

function renderComposerAgPermPopoverMarkup(detail) {
  if (state.openCombo !== "composer-ag-perm" || !supportsUniversalPermMode(detail)) return "";
  const pm = getEffectivePermModeState(detail);
  const options = Array.isArray(pm.options) ? pm.options : [];
  if (options.length === 0) return "";
  const itemsHtml = options
    .map((opt) => {
      const id = String(opt.id || "");
      const active = pm.mode === id;
      return `
        <button
          type="button"
          class="ag-perm-item${active ? " is-active" : ""}"
          data-action="pick-ag-perm-preset"
          data-preset="${esc(id)}"
          ${state.agPermSaving ? "disabled" : ""}
        >
          <span class="ag-perm-item-label">${esc(resolvePermOptionLabel(opt, id))}</span>
          ${active ? `<span class="ag-perm-item-check" aria-hidden="true">✓</span>` : ""}
        </button>
      `;
    })
    .join("");
  return `
    <div class="combo-popover composer-popover ag-perm-popover" data-combo-popover="composer-ag-perm">
      <div class="composer-popover-head">
        <span class="composer-section-label">${esc(UI_COPY.session.agPermTitle || "Local Permissions")}</span>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wbCopy().closePopover || "Close")}">${ICONS.close}</button>
      </div>
      <div class="ag-perm-list">${itemsHtml}</div>
    </div>
  `;
}

function renderComposerAgPermSelectorMarkup(detail) {
  if (!supportsUniversalPermMode(detail) || !state.capabilities?.agents) return "";
  const pm = getEffectivePermModeState(detail);
  if (!pm.loadedAt && !state.agPermLoading) {
    const snapDetail = detail;
    setTimeout(() => {
      if (state.activeDetail?.id === snapDetail.id && !state.agPermLoading) {
        void ensureAntigravityPermissionsLoaded({ detail: snapDetail });
      }
    }, 600);
  }
  const activeOpt = (pm.options || []).find((o) => o.id === pm.mode) || null;
  const label = resolvePermOptionLabel(activeOpt, pm.mode);
  const title = `${UI_COPY.session.agPermTitle || "Local Permissions"}: ${label}`;
  const isFullAuto = ["turbo", "bypassPermissions", "never", "yolo"].includes(pm.mode);
  return `
    <button
      type="button"
      class="composer-tool-btn composer-ag-perm-btn${state.openCombo === "composer-ag-perm" || isFullAuto ? " is-active" : ""}"
      data-action="toggle-combo"
      data-combo="composer-ag-perm"
      title="${esc(title)}"
    >
      ${ICONS.shield}
      <span class="composer-ag-perm-btn-text">${esc(label)}</span>
      <span class="composer-btn-caret">${ICONS.chevronDown}</span>
    </button>
  `;
}

function renderRightListSkeletonMarkup(count = 6) {
  return `
    <div class="skel-wb-list">
      ${Array.from({ length: count })
        .map(
          (_, i) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
              <span class="lmcp-skel" style="width:${52 + ((i * 13) % 34)}%;height:15px;"></span>
              <span class="lmcp-skel" style="width:40px;height:13px;"></span>
            </div>
          `
        )
        .join("")}
    </div>
  `;
}

function renderRightFileLoadingSkeletonMarkup(target) {
  const wb = wbCopy();
  const isImage = Boolean(target?.isImage);
  const label = target?.relPath || target?.name || "";
  const fullPath = target?.path || label;
  const bodyHtml = isImage
    ? `
      <div class="wb-image-wrap">
        <div class="skel-wb-media-stage" aria-busy="true">
          <div class="lmcp-skel skel-wb-media-box"></div>
          <div class="skel-wb-media-caption">${esc(wb.filesImageLoading || "Loading preview...")}</div>
        </div>
      </div>
    `
    : `
      <div class="skel-wb-preview" aria-busy="true">
        <div class="skel-wb-code">
          ${Array.from({ length: 12 })
            .map((_, i) => `<span class="lmcp-skel" style="width:${42 + ((i * 19) % 52)}%;height:14px;"></span>`)
            .join("")}
        </div>
      </div>
    `;
  return `
    <div class="wb-toolbar wb-file-header">
      <div class="wb-file-header-left">
        <button type="button" class="btn btn-icon btn-compact" data-action="files-back-list" title="${esc(wb.backLabel || "Back")}" aria-label="${esc(wb.backLabel || "Back")}">${ICONS.back}</button>
        <span class="wb-path-crumb wb-file-crumb" data-tip="${esc(fullPath)}" title="${esc(fullPath)}">${renderFileBreadcrumbHtml(label, target?.name || "", false)}</span>
      </div>
      <div class="wb-toolbar-actions wb-file-header-actions">
        <span class="lmcp-skel" style="width:52px;height:24px;"></span>
      </div>
    </div>
    ${bodyHtml}
  `;
}

function renderDetailHeaderInnerMarkup(detail, { stableTelemetry = false } = {}) {
  const wsTip = state.rightPanelOpen ? wbCopy().toolsClose || "Close" : wbCopy().toolsBtn || "Workspace";
  const rightBtnHtml = `
    <button
      type="button"
      class="btn btn-icon edge-action-btn${state.rightPanelOpen ? " btn-gold" : ""}"
      data-action="toggle-right-panel"
      data-tip="${esc(wsTip)}"
      aria-label="${esc(wsTip)}"
    >
      ${ICONS.panelRight}
    </button>
  `;

  if (!detail) {
    return `
      <div class="detail-header-left">
        <button type="button" class="btn btn-icon tablet-drawer-btn" data-action="toggle-tablet-drawer" data-tip="${esc(UI_COPY.nav.toggleSidebar)}" aria-label="${esc(UI_COPY.nav.toggleSidebar)}">
          ${ICONS.sidebar}
        </button>
        ${
          state.pcSidebarCollapsed
            ? `<button type="button" class="btn btn-icon pc-collapse-btn" data-action="toggle-pc-sidebar" data-tip="${esc(UI_COPY.nav.expandSidebar)}" aria-label="${esc(UI_COPY.nav.expandSidebar)}">${ICONS.sidebar}</button>`
            : ""
        }
      </div>
      <div class="detail-header-actions">${rightBtnHtml}</div>
    `;
  }

  const stClass = `status-${esc(detail.status || "ready")}`;
  const agentsAllowed = Boolean(state.capabilities?.agents);
  const stopBtnHtml = agentsAllowed ? renderComposerStopButtonMarkup(detail) : "";
  const detailSubagents = resolveActiveDetailSubagents(detail);
  const runningSubCount = detailSubagents.filter((c) => c.status === "running" || c.status === "waiting").length;
  const wb = wbCopy();
  const subagentsTip = String(wb.subagentsBtnCount || "Subagents ({n})").replace("{n}", String(detailSubagents.length));
  const subagentsBtnHtml =
    detailSubagents.length > 0
      ? `
        <button
          type="button"
          class="btn btn-compact detail-subagents-btn${state.rightPanelOpen && state.rightTab === "subagents" ? " btn-gold" : ""}${runningSubCount > 0 ? " has-running" : ""}"
          data-action="open-subagents-drawer"
          data-tip="${esc(subagentsTip)}"
          aria-label="${esc(subagentsTip)}"
        >
          ${ICONS.users}
          <span class="detail-subagents-label">${esc(wb.subagentsBtn || "Subagents")}</span>
          <span class="detail-subagents-count">${esc(runningSubCount > 0 ? `${runningSubCount}/${detailSubagents.length}` : String(detailSubagents.length))}</span>
        </button>
      `
      : "";
  const hierarchyBarHtml =
    detail.isSubagent && detail.parentSessionId
      ? `
        <div class="detail-hierarchy-bar">
          <button type="button" class="detail-parent-link" data-action="jump-session" data-session-id="${esc(detail.parentSessionId)}" data-tip="${esc(wb.subagentBackParent || "Back to parent")}">
            ${ICONS.back}
            <span>${esc(detail.parentTitle || wb.subagentParentLabel || "Parent")}</span>
          </button>
          <span class="detail-hierarchy-sep" aria-hidden="true">/</span>
          <span class="detail-hierarchy-cur">${esc(detail.title || detail.sessionId || "")}</span>
        </div>
      `
      : "";

  return `
    <div class="detail-header-left">
      <button type="button" class="btn btn-icon mobile-back-btn" data-action="back-list" aria-label="${esc(UI_COPY.nav.backToList)}">
        ${ICONS.back}
      </button>
      <button type="button" class="btn btn-icon tablet-drawer-btn" data-action="toggle-tablet-drawer" data-tip="${esc(UI_COPY.nav.toggleSidebar)}" aria-label="${esc(UI_COPY.nav.toggleSidebar)}">
        ${ICONS.sidebar}
      </button>
      ${
        state.pcSidebarCollapsed
          ? `<button type="button" class="btn btn-icon pc-collapse-btn" data-action="toggle-pc-sidebar" data-tip="${esc(UI_COPY.nav.expandSidebar)}" aria-label="${esc(UI_COPY.nav.expandSidebar)}">${ICONS.sidebar}</button>`
          : ""
      }
      ${
        state.returnToRoomId
          ? `<button type="button" class="btn btn-compact room-return-btn" data-action="room-return-from-drilldown">${ICONS.back}<span>${esc(roomCopy().returnToRoomBtn || "Back to Room")}</span></button>`
          : ""
      }
      <div class="detail-heading-wrap">
        ${hierarchyBarHtml}
        ${
          state.editingSessionId === detail.id && state.editingSessionScope === "header"
            ? `
              <div class="detail-rename-box" data-action="noop-rename-box">
                <input type="text" class="detail-rename-input" id="detail-rename-input" value="${esc(state.editingSessionDraft)}" placeholder="${esc(UI_COPY.session.renamePlaceholder)}" maxlength="200" ${state.renamingSession ? "disabled" : ""} />
                <button type="button" class="session-rename-ok" data-action="commit-rename-session" data-tip="${esc(UI_COPY.session.renameSave)}" aria-label="${esc(UI_COPY.session.renameSave)}" ${state.renamingSession ? "disabled" : ""}>${ICONS.check}</button>
                <button type="button" class="session-rename-cancel" data-action="cancel-rename-session" data-tip="${esc(UI_COPY.session.renameCancel)}" aria-label="${esc(UI_COPY.session.renameCancel)}" ${state.renamingSession ? "disabled" : ""}>${ICONS.close}</button>
              </div>
            `
            : `
              <div class="detail-title-row">
                <h2 class="detail-title" data-full-title="${esc(detail.title || UI_COPY.session.untitled)}" data-original-title="${esc(detail.originalTitle || "")}" data-rename-id="${esc(detail.id)}">${esc(detail.title || UI_COPY.session.untitled)}</h2>
                <div class="detail-title-actions">
                  <button type="button" class="detail-title-btn" data-action="start-rename-session" data-scope="header" data-id="${esc(detail.id)}" data-tip="${esc(UI_COPY.session.rename)}" aria-label="${esc(UI_COPY.session.rename)}">${ICONS.fileEdit}</button>
                  <button type="button" class="detail-title-btn" data-action="copy-session-title" data-id="${esc(detail.id)}" data-tip="${esc(UI_COPY.session.copyTitle)}" aria-label="${esc(UI_COPY.session.copyTitle)}">${ICONS.copy}</button>
                </div>
              </div>
            `
        }
        <div class="detail-sub">
          <span>${esc(engineLabel(detail.engine))}</span>
          <span class="status-pill ${stClass}">
            <span class="status-dot"></span>
            <span>${esc(state.stopping && detail.id === state.activeDetail?.id ? wbCopy().stoppingShort || UI_COPY.session.stopping : statusLabel(detail.status))}</span>
          </span>
          ${detail.cwd ? `<span class="detail-sub-cwd" data-tip="${esc(detail.cwd)}">${esc(shortPath(detail.cwd))}</span>` : ""}
          ${renderDesktopNetBadgeMarkup({ stableTelemetry })}
        </div>
      </div>
    </div>
    <div class="detail-header-actions">
      ${renderNetAlertPillMarkup("detail-net-alert", "mobile-detail-net-alert", { stableTelemetry })}
      ${renderOpenInAppButtonMarkup("mobile-only-btn detail-open-app-btn")}
      ${subagentsBtnHtml}
      ${
        state.capabilities?.publicShare !== false
          ? `<button type="button" class="btn btn-icon detail-share-btn" data-action="open-share-modal" data-id="${esc(detail.id)}" data-tip="${esc(UI_COPY.share?.btn || "Share")}" aria-label="${esc(UI_COPY.share?.btn || "Share")}">${ICONS.share}</button>`
          : ""
      }
      ${stopBtnHtml}
      ${rightBtnHtml}
      ${
        agentsAllowed
          ? `<button type="button" class="btn btn-icon mobile-only-btn" data-action="open-create" aria-label="${esc(UI_COPY.nav.newSession)}">${ICONS.plus}</button>`
          : ""
      }
    </div>
  `;
}

function computeDetailHeaderSignature(detail) {
  return hashTextFnv1a(renderDetailHeaderInnerMarkup(detail, { stableTelemetry: true }));
}

function renderDetailPaneMarkup() {
  const topProgressHtml = '<div class="lmcp-top-progress" aria-hidden="true"></div>';
  if (state.activeRoomId && state.activeRoomDetail) {
    const rCopy = roomCopy();
    const headerHtml = renderRoomHeaderMarkup({
      detail: state.activeRoomDetail,
      rightPanelOpen: state.rightPanelOpen,
      pcSidebarCollapsed: state.pcSidebarCollapsed,
      masterMenuOpen: state.roomMasterMenuOpen,
      killing: state.roomKilling,
      copy: rCopy,
      navCopy: UI_COPY.nav || {},
      wbCopy: wbCopy(),
      icons: ICONS,
    });
    const timelineHtml = renderRoomTimelineMarkup({
      detail: state.activeRoomDetail,
      pendingQuestions: state.pendingQuestions,
      questionDrafts: state.questionDrafts,
      copy: rCopy,
      icons: ICONS,
      formatRelativeTime,
    });
    const composerHtml = renderRoomComposerMarkup({
      detail: state.activeRoomDetail,
      draft: state.roomDraftById.get(state.activeRoomId) || "",
      sending: state.roomSending,
      mentionOpen: state.roomMentionOpen,
      mentionQuery: state.roomMentionQuery,
      copy: rCopy,
      icons: ICONS,
    });
    return `
      ${topProgressHtml}
      <div class="detail-header room-detail-header" id="detail-header-region" data-header-sig="${esc(hashTextFnv1a(headerHtml))}">
        ${headerHtml}
      </div>
      <div class="timeline-stage">
        <div class="timeline-scroll" id="timeline-region">
          ${timelineHtml}
        </div>
      </div>
      <div class="composer-wrap room-composer-wrap" id="composer-region">
        ${composerHtml}
      </div>
    `;
  }
  const detail = state.activeDetail;
  if (!detail) {
    const emptyHeaderHtml = renderDetailHeaderInnerMarkup(null);
    return `
      ${topProgressHtml}
      <div class="detail-header" id="detail-header-region" data-header-sig="${esc(computeDetailHeaderSignature(null))}">
        ${emptyHeaderHtml}
      </div>
      <div class="empty-state">
        <div class="empty-hint">${esc(UI_COPY.session.selectHint)}</div>
        ${
          state.capabilities?.agents
            ? `<button type="button" class="btn btn-gold" style="margin-top:8px" data-action="open-create">${ICONS.plus}<span>${esc(UI_COPY.nav.newSession)}</span></button>`
            : ""
        }
      </div>
    `;
  }

  const { mode: composerMode, html: composerHtml } = renderSessionComposerState(detail);

  const permissionHtml = renderPermissionAndAskBannerMarkup(detail);
  const headerHtml = renderDetailHeaderInnerMarkup(detail);

  return `
    ${topProgressHtml}
    <div class="detail-header" id="detail-header-region" data-header-sig="${esc(computeDetailHeaderSignature(detail))}">
      ${headerHtml}
    </div>
    <div class="timeline-stage">
      <div class="timeline-scroll" id="timeline-region" data-rendered-sig="${esc(computeTimelineSignature(detail))}" data-turns-sig="${esc(computeTurnsSignature(detail))}">
        ${renderTimelineMarkup(detail)}
      </div>
      <button type="button" id="scroll-bottom-pill" class="scroll-bottom-btn${state.hasUnreadBelow ? " has-unread" : ""}" data-action="scroll-bottom" ${state.stickyBottom ? "hidden" : ""}>
        <span class="scroll-bottom-dot" aria-hidden="true"></span>
        ${ICONS.arrowDown}
        <span>${esc(UI_COPY.nav.scrollToBottom)}</span>
      </button>
    </div>
    <div id="permission-region">${permissionHtml}</div>
    <div class="composer-wrap" id="composer-region" data-composer-mode="${esc(composerMode)}">
      ${composerHtml}
    </div>
  `;
}

function renderSessionComposerState(detail) {
  const draft = state.draftBySession.get(detail.id) || "";
  const agentsAllowed = Boolean(state.capabilities?.agents);
  const pickedSkills = state.selectedSkillsBySession.get(detail.id) || [];
  const pickedCaps = state.selectedCapabilitiesBySession.get(detail.id) || [];
  const totalToolsSelected =
    pickedSkills.length +
    pickedCaps.length +
    (state.selectedPresetsBySession.get(detail.id) || []).length +
    getSessionAttachments(detail.id).length +
    getSessionSnippets(detail.id).length;

  if (!agentsAllowed) {
    return {
      mode: "agents-disabled",
      html: `<div class="readonly-bar">${esc(UI_COPY.session.agentsDisabledHint)}</div>`,
    };
  }
  if (!detail.canReply) {
    return {
      mode: "readonly",
      html: `<div class="readonly-bar"><span>${esc(UI_COPY.session.readOnlyHint)}</span>${renderComposerStopButtonMarkup(detail)}</div>`,
    };
  }
  const placeholder = resolveComposerPlaceholder(detail);
  const chipsHtml = renderComposerChipsMarkup(detail);
  const plusOpen = state.openCombo === "plus" || state.openCombo === "mention" || state.openCombo === "skills";
  const skillsPopoverHtml =
    state.openCombo === "skills"
      ? `<div class="combo-popover composer-popover skill-popover" data-combo-popover="skills">
          <div class="composer-popover-head">
            ${
              state.openComboFromPlus
                ? `<button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="plus-back-menu" aria-label="${esc(wbCopy().backLabel || "Back")}">${ICONS.back}</button>`
                : ""
            }
            <div class="combo-search-wrap">
              <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().skillSearchPlaceholder || "Search capabilities & skills...")}" autocomplete="off" />
            </div>
            <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wbCopy().closePopover || "Close")}">${ICONS.close}</button>
          </div>
          <div class="combo-list composer-popover-list" id="combo-list-region">${renderComboListMarkup("skills")}</div>
        </div>`
      : "";
  return {
    mode: "editable",
    html: `
      <div id="composer-queue-region">${renderQueueBannerMarkup(detail)}</div>
      <div id="composer-mode-region">${draft.trim() ? renderComposerModeHintMarkup(detail) : ""}</div>
      <div id="composer-secret-region">${renderComposerSecretBannerMarkup(detail)}</div>
      <form id="composer-form" class="composer-card">
        <div class="composer-drop-mask" aria-hidden="true">
          ${ICONS.upload}
          <span>${esc(wbCopy().dropHint || "Drop files or images to attach")}</span>
        </div>
        <input type="file" id="composer-file-input" multiple hidden />
        ${renderComposerPlusPopoverMarkup(detail)}
        ${renderComposerMentionPopoverMarkup()}
        ${skillsPopoverHtml}
        ${renderComposerModelPopoverMarkup(detail)}
        ${renderComposerAgPermPopoverMarkup(detail)}
        ${chipsHtml}
        <textarea
          id="composer-input"
          class="composer-textarea"
          rows="2"
          placeholder="${esc(placeholder)}"
        >${esc(draft)}</textarea>
        <div class="composer-bar">
          <button
            type="button"
            class="btn btn-icon composer-plus-btn${plusOpen || totalToolsSelected > 0 ? " is-active" : ""}"
            data-action="toggle-combo"
            data-combo="plus"
            title="${esc(wbCopy().plusMenuTitle || "Add Context & Files")}"
            aria-label="${esc(wbCopy().plusMenuTitle || "Add Context & Files")}"
          >
            ${ICONS.plus}
            ${totalToolsSelected > 0 ? '<span class="composer-plus-dot" aria-hidden="true"></span>' : ""}
          </button>
          <div class="composer-bar-spacer"></div>
          <div class="composer-bar-right">
            ${renderComposerRingWrapMarkup(detail)}
            ${renderComposerAgPermSelectorMarkup(detail)}
            ${renderComposerModelSelectorsMarkup(detail)}
            <div class="composer-action-group" id="composer-action-group">${renderComposerActionButtonsMarkup(detail)}</div>
          </div>
        </div>
      </form>
    `,
  };
}

function renderPermissionAndAskBannerMarkup(detail) {
  const baseHtml = renderPermissionBannerMarkup(detail);
  if (!detail?.id) return baseHtml;
  const matching = (state.pendingQuestions || []).filter(
    (q) => q && q.status === "pending" && q.sessionKey && q.sessionKey === detail.id
  );
  if (matching.length === 0) return baseHtml;
  const askHtml = matching
    .map((q) =>
      renderAskUserQuestionCardMarkup(q, {
        draft: state.questionDrafts.get(q.id) || null,
        copy: roomCopy(),
        icons: ICONS,
        formatRelativeTime,
      })
    )
    .join("");
  return baseHtml + askHtml;
}

function renderDelimitedTableMarkup(text, fileName, wb) {
  const wk = workspaceKitMod;
  if (!wk) return renderRightListSkeletonMarkup(4);
  const delimiter = wk.resolveCsvDelimiter(fileName);
  const parsed = wk.parseDelimitedTable(text, delimiter);
  if (!parsed.rows.length || parsed.colCount === 0) {
    return `<div class="empty-state"><div class="empty-hint">${esc(wb.csvEmpty || "Table is empty")}</div></div>`;
  }
  const [headerRow, ...bodyRows] = parsed.rows;
  const metaText = (wb.csvRowsCols || "{rows} rows · {cols} cols")
    .replace("{rows}", String(parsed.totalRows))
    .replace("{cols}", String(parsed.colCount));
  const truncText = parsed.truncated
    ? (wb.csvTruncated || "Showing first {shown} of {total} rows")
        .replace("{shown}", String(parsed.rows.length))
        .replace("{total}", String(parsed.totalRows))
    : "";
  const thead = `<thead><tr>${headerRow
    .map((cell, cIdx) => `<th class="${parsed.numericCols[cIdx] ? "is-num" : ""}">${esc(cell)}</th>`)
    .join("")}</tr></thead>`;
  const tbody = bodyRows.length
    ? `<tbody>${bodyRows
        .map(
          (row) =>
            `<tr>${row
              .map(
                (cell, cIdx) =>
                  `<td class="${parsed.numericCols[cIdx] ? "is-num" : ""}" title="${esc(cell)}">${esc(cell)}</td>`
              )
              .join("")}</tr>`
        )
        .join("")}</tbody>`
    : "";
  return `
    <div class="wb-subbar">
      <span class="wb-file-meta">${esc(metaText)}</span>
      ${truncText ? `<span class="field-hint">${esc(truncText)}</span>` : ""}
    </div>
    <div class="wb-csv-wrap">
      <table class="wb-csv-table">${thead}${tbody}</table>
    </div>
  `;
}

function renderRightFilesMarkup() {
  const wb = wbCopy();
  const wk = workspaceKitMod;
  if (state.fileLoadingTarget) {
    return renderRightFileLoadingSkeletonMarkup(state.fileLoadingTarget);
  }
  if (state.openFile) {
    if (!wk) {
      void ensureWorkspaceKit()
        .then(() => {
          if (state.rightPanelOpen) patchRightPane();
        })
        .catch(() => {});
      return renderRightListSkeletonMarkup(6);
    }
    const f = state.openFile;
    const isPartial = Boolean(f.partial);
    const canEdit = f.kind === "text" && f.editable && !isPartial;
    const canTriggerEdit = canEdit || (f.kind === "text" && isPartial && Boolean(f.canEditFull));
    const isDirty = state.fileEditing && state.fileDraft !== String(f.content || "");
    const isMediaView = f.kind === "image" || f.kind === "video" || f.kind === "audio";
    const routeKind = wk.resolvePreviewRouteKind(f.relPath || f.name || f.path, f);
    const visualCapable = f.kind === "text" && wk.isVisualPreviewRouteKind(routeKind) && (!isPartial || Boolean(f.fullPreviewAllowed));
    const activeMode = !state.fileEditing && !isPartial && visualCapable && state.fileViewMode === "preview" ? "preview" : "source";
    let bodyHtml = "";
    let sliceBarHtml = "";
    if (f.kind === "text") {
      if (state.fileEditing) {
        const filePath = f.relPath || f.name || f.path;
        const lang = wk.resolveLanguageFromPath(filePath, state.fileDraft);
        bodyHtml = wk.renderCodeEditorMarkup(state.fileDraft, {
          lang,
          filePath,
        }).markup;
      } else if (activeMode === "preview") {
        const text = String(f.content || "");
        if (routeKind === "markdown") {
          const fileBaseDir = parentDirOfPath(f.path || "");
          bodyHtml = `<div class="wb-md-preview">${renderMarkdown(text, {
            copyCodeLabel: UI_COPY.session.copyCode,
            resolveLocalImageUrl: (imgPath) => buildMarkdownLocalImageUrl(imgPath, fileBaseDir),
          })}</div>`;
        } else if (routeKind === "csv") {
          bodyHtml = renderDelimitedTableMarkup(text, f.relPath || f.name || f.path, wb);
        } else if (routeKind === "svg") {
          const hasSvgTag = /<svg\b/i.test(text);
          const svgUri = hasSvgTag ? buildSvgDataUri(text) : "";
          bodyHtml = svgUri
            ? `
              <div class="wb-svg-wrap">
                <img class="wb-svg-img" src="${esc(svgUri)}" alt="${esc(f.name)}" />
                <div class="wb-file-meta">${esc(f.name)} · ${esc(formatBytes(f.size))}</div>
              </div>
            `
            : `<div class="empty-state"><div class="empty-hint">${esc(wb.svgError || "Invalid SVG markup")}</div></div>`;
        } else if (routeKind === "html") {
          const previewSrc = resolveApiUrl(
            toActiveDeviceUiUrl(
              `/api/ui/workspace/html-preview?path=${encodeURIComponent(f.path)}&v=${encodeURIComponent(String(f.mtimeMs || 0))}`
            )
          );
          bodyHtml = `
            <iframe class="wb-html-iframe" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${esc(previewSrc)}" title="${esc(f.name)}"></iframe>
          `;
        }
      } else {
        const text = String(f.content || "");
        const filePath = f.relPath || f.name || f.path;
        const lang = wk.resolveLanguageFromPath(filePath, text);
        const startLine = Math.max(1, Number(f.startLine || 1));
        const endLine = Math.max(startLine, Number(f.endLine || startLine + wk.countCodeLines(text) - 1));
        const fmtNum = (n) => Number(n || 0).toLocaleString();
        let topEdgeHtml = "";
        let bottomEdgeHtml = "";
        if (isPartial) {
          const loadingUp = state.fileSliceLoadingDir === "up";
          const loadingDown = state.fileSliceLoadingDir === "down";
          const anySliceBusy = Boolean(state.fileSliceLoadingDir);
          if (f.hasMoreAbove && startLine > 1) {
            const remainAbove = startLine - 1;
            const stepAbove = Math.min(FILE_WINDOW_STEP_LINES, remainAbove);
            const labelAbove = loadingUp
              ? wb.filesLoadingSlice || "Loading slice..."
              : (wb.filesLoadAbove || "Load {step} lines above ({remain} left)")
                  .replace("{step}", fmtNum(stepAbove))
                  .replace("{remain}", fmtNum(remainAbove));
            topEdgeHtml =
              `<div class="wb-window-edge is-top">` +
              `<button type="button" class="wb-window-edge-btn" data-action="file-load-more" data-dir="up"${anySliceBusy ? " disabled" : ""}>` +
              `${ICONS.chevronUp}<span>${esc(labelAbove)}</span>` +
              `</button></div>`;
          }
          if (f.hasMoreBelow) {
            const hasTotal = f.totalLinesExact && Number(f.totalLines) > endLine;
            const remainBelow = hasTotal ? Number(f.totalLines) - endLine : 0;
            const stepBelow = hasTotal ? Math.min(FILE_WINDOW_STEP_LINES, remainBelow) : FILE_WINDOW_STEP_LINES;
            const labelBelow = loadingDown
              ? wb.filesLoadingSlice || "Loading slice..."
              : hasTotal
                ? (wb.filesLoadBelow || "Load {step} lines below ({remain} left)")
                    .replace("{step}", fmtNum(stepBelow))
                    .replace("{remain}", fmtNum(remainBelow))
                : (wb.filesLoadBelowMore || "Load {step} more lines").replace("{step}", fmtNum(stepBelow));
            bottomEdgeHtml =
              `<div class="wb-window-edge is-bottom">` +
              `<button type="button" class="wb-window-edge-btn" data-action="file-load-more" data-dir="down"${anySliceBusy ? " disabled" : ""}>` +
              `${ICONS.chevronDown}<span>${esc(labelBelow)}</span>` +
              `</button></div>`;
          }
          const rangeText =
            f.totalLinesExact && Number(f.totalLines) > 0
              ? (wb.filesSliceRange || "L{start}–L{end} / {total} lines")
                  .replace("{start}", fmtNum(startLine))
                  .replace("{end}", fmtNum(endLine))
                  .replace("{total}", fmtNum(f.totalLines))
              : (wb.filesSliceRangeApprox || "L{start}–L{end} · {size}")
                  .replace("{start}", fmtNum(startLine))
                  .replace("{end}", fmtNum(endLine))
                  .replace("{size}", formatBytes(f.size));
          const maxJumpAttr = f.totalLinesExact && Number(f.totalLines) > 0 ? ` max="${Number(f.totalLines)}"` : "";
          const actionBtnHtml = f.fullPreviewAllowed
            ? `<button type="button" class="btn btn-compact" data-action="file-expand-full">${esc(wb.filesExpandFull || "Full File")}</button>`
            : `<a class="btn btn-compact" href="${esc(f.downloadUrl)}" download="${esc(f.name)}">${ICONS.download}<span>${esc(wb.filesDownloadFull || "Download Full")}</span></a>`;
          sliceBarHtml = `
            <div class="wb-subbar wb-slice-bar">
              <div class="wb-slice-meta">
                <span class="wb-file-meta">${esc(rangeText)}</span>
                ${!f.fullPreviewAllowed && f.totalLinesExact ? `<span class="wb-file-meta">· ${esc(formatBytes(f.size))}</span>` : ""}
                ${f.lineTruncated ? `<span class="wb-slice-tag">${esc(wb.filesLineTruncatedHint || "Long lines truncated")}</span>` : ""}
              </div>
              <div class="wb-slice-actions">
                <span class="wb-jump-group">
                  <input id="wb-file-jump-input" class="wb-jump-input" type="number" min="1"${maxJumpAttr} inputmode="numeric" placeholder="${esc(wb.filesJumpPlaceholder || "Line")}" title="${esc(wb.filesJumpTitle || "Jump to line")}" aria-label="${esc(wb.filesJumpTitle || "Jump to line")}" />
                  <button type="button" class="btn btn-compact" data-action="file-jump-line">${esc(wb.filesJumpGo || "Go")}</button>
                </span>
                ${actionBtnHtml}
              </div>
            </div>
          `;
        }
        bodyHtml = wk.renderCodePreviewMarkup(text, {
          lang,
          filePath,
          startLine,
          highlightLine: state.openFileHighlight?.line || 0,
          highlightEndLine: state.openFileHighlight?.endLine || 0,
          topEdgeHtml,
          bottomEdgeHtml,
        }).markup;
      }
    } else if (isMediaView) {
      bodyHtml = wk.renderWorkspaceMediaBody(f, { wb, icons: ICONS, formatBytes, hideBar: true });
    } else {
      const hint =
        f.reason === "unsupported_media"
          ? wb.filesMediaUnsupportedHint
          : f.reason === "binary"
          ? wb.filesBinaryHint
          : wb.filesLargeHint;
      const formatTag = f.mediaFormat ? `${esc(f.mediaFormat)} · ` : "";
      bodyHtml = `
        <div class="wb-scroll">
          <div class="wb-download-card">
            <div style="font-weight:600;word-break:break-all;">${esc(f.name)}</div>
            <div class="wb-file-meta">${formatTag}${esc(formatBytes(f.size))}</div>
            <div class="field-hint">${esc(hint || "Download to inspect locally")}</div>
            <div>
              <a class="btn btn-gold" href="${esc(f.downloadUrl)}" download="${esc(f.name)}">
                ${ICONS.download}
                <span>${esc(wb.filesDownload || "Download")}</span>
              </a>
            </div>
          </div>
        </div>
      `;
    }

    const modeSwitchHtml =
      visualCapable && !state.fileEditing && wk.supportsSourceEditingToggle(routeKind)
        ? `
          <div class="wb-mode-seg" role="group">
            <button type="button" class="wb-mode-btn${activeMode === "preview" ? " is-active" : ""}" data-action="file-set-mode" data-mode="preview">${esc(wb.modePreview || "Preview")}</button>
            <button type="button" class="wb-mode-btn${activeMode === "source" ? " is-active" : ""}" data-action="file-set-mode" data-mode="source">${esc(wb.modeSource || "Source")}</button>
          </div>
        `
        : "";

    const mediaMeta = isMediaView ? wk.getWorkspaceMediaHeaderMeta(f, { wb, formatBytes }) : null;
    const downloadUrl = mediaMeta?.downloadUrl || f.downloadUrl || "";
    const downloadLabel = mediaMeta?.downloadLabel || wb.filesDownload || "Download";
    const showReadOnlySubbar = f.kind === "text" && !state.capabilities?.writes && !sliceBarHtml;

    return `
      <div class="wb-toolbar wb-file-header">
        <div class="wb-file-header-left">
          <button type="button" class="btn btn-icon btn-compact" data-action="files-back-list" title="${esc(wb.backLabel || "Back")}" data-tip="${esc(wb.backLabel || "Back")}" aria-label="${esc(wb.backLabel || "Back")}">${ICONS.back}</button>
          <span class="wb-path-crumb wb-file-crumb" data-tip="${esc(f.path)}" title="${esc(f.path)}">${renderFileBreadcrumbHtml(f.relPath || f.name, f.name, isDirty)}</span>
        </div>
        <div class="wb-toolbar-actions wb-file-header-actions">
          ${
            mediaMeta?.compactBadge
              ? `<span class="wb-file-meta-pill" data-tip="${esc(mediaMeta.fullSummary)}" title="${esc(mediaMeta.fullSummary)}">${esc(mediaMeta.compactBadge)}</span>`
              : ""
          }
          ${
            mediaMeta?.canToggleRaw
              ? `<button type="button" class="btn btn-compact wb-file-raw-btn${mediaMeta.mode === "raw" ? " btn-gold" : ""}" data-action="file-toggle-raw" title="${esc(mediaMeta.toggleLabel)}" data-tip="${esc(mediaMeta.toggleLabel)}" ${mediaMeta.loading ? "disabled" : ""}>${esc(mediaMeta.mode === "raw" ? "WEBP" : "RAW")}</button>`
              : ""
          }
          ${modeSwitchHtml}
          ${
            state.activeDetail?.canReply && f.relPath
              ? `<button type="button" class="btn btn-icon btn-compact" data-action="insert-file-ref" data-ref="${esc(f.relPath)}" title="${esc(wb.filesInsertRef || "Cite")}" data-tip="${esc(wb.filesInsertRef || "Cite")}" aria-label="${esc(wb.filesInsertRef || "Cite")}">${ICONS.atSign}</button>`
              : ""
          }
          ${
            f.kind === "text" && !state.fileEditing && canTriggerEdit
              ? `<button type="button" class="btn btn-icon btn-compact" data-action="file-start-edit" title="${esc(wb.modeEdit || wb.filesEdit || "Edit")}" data-tip="${esc(wb.modeEdit || wb.filesEdit || "Edit")}" aria-label="${esc(wb.modeEdit || wb.filesEdit || "Edit")}">${ICONS.fileEdit}</button>`
              : ""
          }
          ${
            f.kind === "text" && state.fileEditing
              ? `
                <button type="button" class="btn btn-gold btn-compact" data-action="file-save" ${state.fileSaving ? "disabled" : ""}>${esc(state.fileSaving ? wb.filesSaving || "Saving..." : wb.filesSave || "Save")}</button>
                <button type="button" class="btn btn-compact" data-action="file-cancel-edit">${esc(wb.filesCancel || "Cancel")}</button>
              `
              : ""
          }
          ${
            downloadUrl
              ? `<a class="btn btn-icon btn-compact" href="${esc(downloadUrl)}" download="${esc(f.name)}" title="${esc(downloadLabel)}" data-tip="${esc(downloadLabel)}" aria-label="${esc(downloadLabel)}">${ICONS.download}</a>`
              : ""
          }
          ${
            state.capabilities?.writes
              ? `<button type="button" class="btn btn-icon btn-compact" data-action="files-delete-open" title="${esc(wb.filesDelete || "Delete")}" data-tip="${esc(wb.filesDelete || "Delete")}" aria-label="${esc(wb.filesDelete || "Delete")}">${ICONS.trash}</button>`
              : ""
          }
        </div>
      </div>
      ${sliceBarHtml}
      ${showReadOnlySubbar ? `<div class="wb-subbar"><span class="field-hint">${esc(wb.filesReadOnly || "Read-only")}</span></div>` : ""}
      ${bodyHtml}
    `;
  }

  const crumb = state.filesSub ? `${shortPath(state.filesCwd)}/${state.filesSub}` : shortPath(state.filesCwd) || "—";
  const canWrite = Boolean(state.capabilities?.writes);
  const canCreateHere = canWrite && Boolean(state.filesCwd) && !state.filesError;
  const selectMode = Boolean(state.filesSelectMode);
  const selectedCount = state.filesSelectedPaths.size;
  const hasEntries = state.filesEntries.length > 0;
  const isSpinning = Boolean(state.filesLoading || state.filesRefreshingSilent);
  const readOnlyTitle = wb.filesReadOnly || "Read-only";

  const createRowHtml = state.filesCreatingKind
    ? `
      <div class="wb-create-row">
        <form id="wb-create-form" class="wb-create-form">
          <span class="wb-create-icon">${state.filesCreatingKind === "dir" ? ICONS.folderPlus : ICONS.filePlus}</span>
          <input
            type="text"
            id="wb-create-input"
            class="wb-create-input"
            value="${esc(state.filesCreateDraft)}"
            placeholder="${esc(
              state.filesCreatingKind === "dir"
                ? wb.filesCreateFolderPlaceholder || "Folder name (e.g. a/b)"
                : wb.filesCreateFilePlaceholder || "File name (e.g. a/b.txt)"
            )}"
            autocomplete="off"
            spellcheck="false"
            ${state.filesCreateBusy ? "disabled" : ""}
          />
          <button
            type="submit"
            class="btn btn-gold btn-icon btn-compact"
            title="${esc(wb.filesCreateConfirm || "Create")}"
            aria-label="${esc(wb.filesCreateConfirm || "Create")}"
            ${state.filesCreateBusy ? "disabled" : ""}
          >${ICONS.check}</button>
          <button
            type="button"
            class="btn btn-icon btn-compact"
            data-action="files-cancel-create"
            title="${esc(wb.filesCancel || "Cancel")}"
            aria-label="${esc(wb.filesCancel || "Cancel")}"
            ${state.filesCreateBusy ? "disabled" : ""}
          >${ICONS.close}</button>
        </form>
        ${state.filesCreateError ? `<div class="wb-create-error">${esc(state.filesCreateError)}</div>` : ""}
      </div>
    `
    : "";

  let listHtml = "";
  if (state.filesLoading) {
    listHtml = renderRightListSkeletonMarkup(6);
  } else if (state.filesError) {
    listHtml = `<div class="empty-state"><div class="empty-hint">${esc(state.filesError)}</div></div>`;
  } else if (!hasEntries) {
    listHtml = `
      <div class="empty-state">
        <div class="empty-hint">${esc(wb.filesEmpty || "Empty")}</div>
        ${
          canCreateHere && !state.filesCreatingKind
            ? `
              <div class="wb-empty-actions">
                <button type="button" class="btn btn-compact" data-action="files-start-create-file">
                  ${ICONS.filePlus}
                  <span>${esc(wb.filesNewFile || "New File")}</span>
                </button>
                <button type="button" class="btn btn-compact" data-action="files-start-create-dir">
                  ${ICONS.folderPlus}
                  <span>${esc(wb.filesNewFolder || "New Folder")}</span>
                </button>
              </div>
            `
            : ""
        }
      </div>
    `;
  } else {
    listHtml = `
      <div class="wb-file-list">
        ${state.filesEntries
          .map((ent) => {
            const isSelected = selectMode && state.filesSelectedPaths.has(ent.path);
            const rowAction = selectMode
              ? "files-toggle-select"
              : ent.kind === "dir"
                ? "files-open-dir"
                : "files-open-file";
            return `
              <div class="wb-file-row-wrap${selectMode ? " is-select-mode" : ""}${isSelected ? " is-selected" : ""}">
                <button
                  type="button"
                  class="wb-file-row"
                  data-action="${rowAction}"
                  data-path="${esc(ent.path)}"
                  data-rel="${esc(ent.relPath)}"
                  data-name="${esc(ent.name)}"
                  data-kind="${esc(ent.kind)}"
                >
                  <span class="wb-file-left">
                    ${
                      selectMode
                        ? `<span class="wb-file-check" aria-hidden="true">${isSelected ? ICONS.check : ""}</span>`
                        : ""
                    }
                    <span style="color:${ent.kind === "dir" ? "var(--gold)" : ent.mediaKind ? "var(--gold)" : "var(--muted)"};display:inline-flex;">${wkEntryIcon(ent)}</span>
                    <span class="wb-file-name">${esc(ent.name)}</span>
                  </span>
                  <span class="wb-file-meta">${ent.kind === "dir" ? "/" : esc(formatBytes(ent.size))}</span>
                </button>
                ${
                  !selectMode && canWrite
                    ? `<button
                        type="button"
                        class="wb-file-del-btn"
                        data-action="files-delete-one"
                        data-path="${esc(ent.path)}"
                        data-rel="${esc(ent.relPath)}"
                        data-name="${esc(ent.name)}"
                        data-kind="${esc(ent.kind)}"
                        title="${esc(wb.filesDelete || "Delete")}"
                        aria-label="${esc(wb.filesDelete || "Delete")} ${esc(ent.name)}"
                      >${ICONS.trash}</button>`
                    : ""
                }
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  const batchBarHtml = selectMode
    ? `
      <div class="wb-batch-bar" id="wb-files-batch-bar">
        <div class="wb-batch-bar-head">
          <span>${esc((wb.filesSelectedCount || "{count} selected").replace("{count}", String(selectedCount)))}</span>
        </div>
        <div class="wb-batch-bar-actions">
          <button type="button" class="btn btn-compact" data-action="files-select-all" ${!hasEntries ? "disabled" : ""}>${esc(wb.filesSelectAll || "Select All")}</button>
          <button type="button" class="btn btn-compact" data-action="files-select-clear" ${selectedCount === 0 ? "disabled" : ""}>${esc(wb.filesSelectClear || "Clear")}</button>
          ${
            state.activeDetail?.canReply
              ? `<button type="button" class="btn btn-compact" data-action="files-batch-cite" ${selectedCount === 0 ? "disabled" : ""}>${esc(wb.filesCiteSelected || "Cite")}</button>`
              : ""
          }
          ${
            canWrite
              ? `<button type="button" class="btn btn-danger btn-compact" data-action="files-delete-selected" ${selectedCount === 0 ? "disabled" : ""}>${esc(
                  (wb.filesDeleteBtn || "Delete ({count})").replace("{count}", String(selectedCount))
                )}</button>`
              : ""
          }
          <button type="button" class="btn btn-compact" data-action="files-toggle-select-mode">${esc(wb.filesSelectDone || "Done")}</button>
        </div>
      </div>
    `
    : "";

  return `
    <div class="wb-toolbar wb-files-toolbar">
      <div class="wb-files-path-group">
        ${
          state.filesSub
            ? `<button type="button" class="btn btn-icon btn-compact" data-action="files-go-up" title="${esc(wb.filesUp || "Up")}" aria-label="${esc(wb.filesUp || "Up")}">${ICONS.arrowUp}</button>`
            : ""
        }
        <span class="wb-path-crumb" title="${esc(state.filesCwd)}">${esc(crumb)}</span>
      </div>
      <div class="wb-toolbar-actions">
        <button
          type="button"
          class="btn btn-icon btn-compact${state.filesCreatingKind === "file" ? " is-active" : ""}"
          data-action="files-start-create-file"
          title="${esc(canWrite ? wb.filesNewFile || "New File" : readOnlyTitle)}"
          aria-label="${esc(wb.filesNewFile || "New File")}"
          ${!canCreateHere ? "disabled" : ""}
        >${ICONS.filePlus}</button>
        <button
          type="button"
          class="btn btn-icon btn-compact${state.filesCreatingKind === "dir" ? " is-active" : ""}"
          data-action="files-start-create-dir"
          title="${esc(canWrite ? wb.filesNewFolder || "New Folder" : readOnlyTitle)}"
          aria-label="${esc(wb.filesNewFolder || "New Folder")}"
          ${!canCreateHere ? "disabled" : ""}
        >${ICONS.folderPlus}</button>
        <button
          type="button"
          class="btn btn-icon btn-compact${selectMode ? " is-active" : ""}"
          data-action="files-toggle-select-mode"
          title="${esc(selectMode ? wb.filesSelectDone || "Done" : wb.filesSelect || "Select")}"
          aria-label="${esc(selectMode ? wb.filesSelectDone || "Done" : wb.filesSelect || "Select")}"
          ${!selectMode && !hasEntries ? "disabled" : ""}
        >${ICONS.checkSquare}</button>
        <button
          type="button"
          id="wb-files-refresh-btn"
          class="btn btn-icon btn-compact wb-refresh-btn${isSpinning ? " is-spinning" : ""}"
          data-action="files-refresh"
          title="${esc(wb.filesRefresh || "Refresh")}"
          aria-label="${esc(wb.filesRefresh || "Refresh")}"
        >${ICONS.refresh}</button>
      </div>
    </div>
    ${createRowHtml}
    <div class="wb-scroll">${listHtml}</div>
    ${batchBarHtml}
  `;
}

function renderRightDiffMarkup() {
  const wb = wbCopy();
  const d = state.diffData;
  let body = "";
  if (state.diffLoading) {
    body = renderRightListSkeletonMarkup(5);
  } else if (state.diffError) {
    body = `<div class="empty-state"><div class="empty-hint">${esc(state.diffError)}</div></div>`;
  } else if (!d || !d.isGit) {
    body = `<div class="empty-state"><div class="empty-hint">${esc(wb.diffNotGit || "Not a Git repo")}</div></div>`;
  } else if ((d.files || []).length === 0 && !d.unstaged && !d.staged) {
    body = `<div class="empty-state"><div class="empty-hint">${esc(wb.diffClean || "Clean")}</div></div>`;
  } else {
    const filesHtml = (d.files || [])
      .map(
        (f) => `
          <button type="button" class="wb-file-row" data-action="diff-open-file" data-rel="${esc(f.path)}">
            <span class="wb-file-left">
              <span class="wb-git-badge">${esc(f.code)}</span>
              <span class="wb-file-name">${esc(f.path)}</span>
            </span>
          </button>
        `
      )
      .join("");
    const truncationNotice =
      d.filesTruncated || d.truncated
        ? `<div class="empty-hint" style="padding:6px 10px;font-size:13px;border-bottom:1px solid var(--border);">${
            d.filesTruncated ? `Showing ${(d.files || []).length} of ${d.totalFiles || (d.files || []).length} changed files. ` : ""
          }${d.truncated ? "Diff output truncated." : ""}</div>`
        : "";
    body = `
      <div class="wb-scroll">
        ${truncationNotice}
        <div class="wb-file-list">${filesHtml}</div>
        ${
          d.staged
            ? `<div class="wb-diff-section">
                <div class="wb-diff-title">${esc(wb.diffStaged || "Staged")}</div>
                <pre class="tool-detail-pre is-diff"><code>${renderDiffLines(d.staged)}</code></pre>
              </div>`
            : ""
        }
        ${
          d.unstaged
            ? `<div class="wb-diff-section">
                <div class="wb-diff-title">${esc(wb.diffUnstaged || "Working Tree")}</div>
                <pre class="tool-detail-pre is-diff"><code>${renderDiffLines(d.unstaged)}</code></pre>
              </div>`
            : ""
        }
      </div>
    `;
  }
  return `
    <div class="wb-toolbar">
      <span class="wb-path-crumb">${esc(shortPath(state.diffCwd || getActiveWorkspaceCwd()) || "Git")}</span>
      <div class="wb-toolbar-actions">
        <button type="button" class="btn btn-icon btn-compact" data-action="diff-refresh" title="${esc(wb.diffRefresh || "Refresh")}" aria-label="${esc(wb.diffRefresh || "Refresh")}">${ICONS.refresh}</button>
      </div>
    </div>
    ${body}
  `;
}

function renderShellOutputMarkup(shellId) {
  const chunks = state.shellChunksById.get(shellId) || [];
  const lines = buildTerminalVisualLines(chunks);
  return lines
    .map((line, idx) => {
      const cls =
        line.stream === "input"
          ? "shell-line-input"
          : line.stream === "stderr"
          ? "shell-line-stderr"
          : line.stream === "meta"
          ? "shell-line-meta"
          : "";
      const html = line.stream === "stdout" || line.stream === "stderr" ? renderAnsiHtml(line.data) : esc(line.data);
      const needsBreak = !line.data.endsWith("\n") && idx < lines.length - 1 ? "\n" : "";
      const body = `${html}${needsBreak}`;
      return cls ? `<span class="${cls}">${body}</span>` : body;
    })
    .join("");
}

function renderShellLiveMirrorHtml(active) {
  if (!active || active.status !== "running") return "";
  const wb = wbCopy();
  const glyph = active.shellName === "PowerShell" ? ">" : "$";
  const promptLabel = `${shortPath(active.cwd)} ${glyph}`;
  const draft = String(state.shellCmdDraft || "");
  const composing = String(state.shellComposingText || "");
  const pos = Math.max(0, Math.min(draft.length, Number(state.shellCursorPos) || 0));
  const before = draft.slice(0, pos);
  const caretRaw = composing ? "" : pos < draft.length ? draft[pos] : " ";
  const caretText = caretRaw === " " ? "\u00a0" : caretRaw;
  const after = composing ? draft.slice(pos) : draft.slice(pos + (pos < draft.length ? 1 : 0));
  const placeholderHtml =
    !draft && !composing
      ? `<span class="shell-live-placeholder">${esc(wb.shellPlaceholder || "")}</span>`
      : "";
  return `<span class="shell-prompt-badge">${esc(promptLabel)}</span><span class="shell-live-command">${esc(before)}${
    composing ? `<span class="shell-composing">${esc(composing)}</span>` : ""
  }<span class="shell-cursor" aria-hidden="true">${esc(caretText)}</span>${esc(after)}${placeholderHtml}</span>`;
}

function renderShellCompletionsMarkup() {
  const comp = state.shellCompletions;
  if (!comp || !Array.isArray(comp.items) || comp.items.length === 0) return "";
  const buttons = comp.items
    .map(
      (item, idx) => `
        <button
          type="button"
          class="shell-complete-item${idx === comp.selectedIndex ? " is-selected" : ""}"
          data-action="shell-apply-completion"
          data-idx="${idx}"
        >${item.isDir ? ICONS.folder : ICONS.terminal}<span>${esc(item.label || item.text)}</span></button>
      `
    )
    .join("");
  return `<div class="shell-complete-menu" id="shell-complete-menu" role="listbox">${buttons}</div>`;
}

function renderRightShellMarkup() {
  const wb = wbCopy();
  if (!state.capabilities?.shell) {
    return `<div class="empty-state"><div class="empty-hint">${esc(wb.shellDisabled || "Shell disabled")}</div></div>`;
  }
  const active = state.shells.find((s) => s.id === state.activeShellId) || null;
  const tabsHtml = state.shells
    .map(
      (s) => `
        <button type="button" class="shell-tab${s.id === state.activeShellId ? " is-active" : ""}" data-action="shell-select" data-shell-id="${esc(s.id)}" title="${esc(`${s.shellName} · ${s.cwd}`)}">
          <span class="status-dot" style="background:${s.status === "running" ? "var(--ok)" : "var(--muted)"}"></span>
          <span>${esc(s.title || s.shellName)}</span>
        </button>
      `
    )
    .join("");

  if (!active) {
    return `
      <div class="shell-tabs-bar">
        <div class="shell-tabs-list">${tabsHtml}</div>
        <button type="button" class="btn btn-gold btn-compact" data-action="shell-new" ${state.shellLoading ? "disabled" : ""}>
          ${ICONS.plus}
          <span>${esc(wb.shellNew || "New Shell")}</span>
        </button>
      </div>
      <div class="empty-state">
        <button type="button" class="btn btn-gold" data-action="shell-new" ${state.shellLoading ? "disabled" : ""}>
          ${ICONS.terminal}
          <span>${esc(wb.shellNew || "New Shell")}</span>
        </button>
      </div>
    `;
  }

  const endedBar =
    active.status !== "running"
      ? `
        <div class="shell-status-bar" role="status">
          <span class="shell-status-text">${esc(wb.shellExited || "Exited")} (${esc(String(active.exitCode ?? 0))})</span>
          <button type="button" class="btn btn-gold btn-compact" data-action="shell-new" ${state.shellLoading ? "disabled" : ""}>
            ${ICONS.plus}
            <span>${esc(wb.shellNew || "New Shell")}</span>
          </button>
        </div>
      `
      : "";

  const glyph = active.shellName === "PowerShell" ? ">" : "$";
  const promptLabel = `${shortPath(active.cwd)} ${glyph}`;
  const liveLineHtml =
    active.status === "running"
      ? `
        <div class="shell-live-line" id="shell-live-line">
          <span class="shell-prompt-badge" id="shell-prompt-badge">${esc(promptLabel)}</span>
          <input
            type="text"
            id="shell-cmd-input"
            class="shell-tty-input"
            value="${esc(state.shellCmdDraft)}"
            placeholder="${esc(wb.shellPlaceholder || "")}"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="off"
            spellcheck="false"
            aria-label="${esc(wb.shellAriaLabel || "Interactive terminal")}"
          />
        </div>
      `
      : "";

  const quickKeysHtml =
    active.status === "running"
      ? `
        <div class="shell-quick-keys" id="shell-quick-keys">
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="tab">Tab</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="esc">Esc</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="up" aria-label="Up">↑</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="down" aria-label="Down">↓</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="ctrl-c">^C</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="ctrl-d">^D</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="ctrl-l">^L</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="paste">${esc(wb.shellPaste || "Paste")}</button>
        </div>
      `
      : "";

  return `
    <div class="shell-screen-wrap">
      <div class="shell-tabs-bar">
        <div class="shell-tabs-list">${tabsHtml}</div>
        <span class="shell-cwd-chip" title="${esc(active.cwd)}">${esc(active.shellName)} · ${esc(shortPath(active.cwd))}</span>
        <div class="wb-toolbar-actions">
          <button type="button" class="btn btn-icon btn-compact" data-action="shell-new" title="${esc(wb.shellNew || "New Shell")}" aria-label="${esc(wb.shellNew || "New Shell")}">${ICONS.plus}</button>
          <button type="button" class="btn btn-compact" data-action="shell-interrupt" title="${esc(wb.shellInterrupt || "Ctrl+C")}">^C</button>
          <button type="button" class="btn btn-icon btn-compact" data-action="shell-clear" title="${esc(wb.shellClear || "Clear")}" aria-label="${esc(wb.shellClear || "Clear")}">${ICONS.eraser}</button>
          <button type="button" class="btn btn-icon btn-compact" data-action="shell-copy" title="${esc(wb.shellCopy || "Copy")}" aria-label="${esc(wb.shellCopy || "Copy")}">${ICONS.copy}</button>
          <button type="button" class="btn btn-icon btn-compact" data-action="shell-close" title="${esc(wb.shellClose || "Close")}" aria-label="${esc(wb.shellClose || "Close")}">${ICONS.trash}</button>
        </div>
      </div>
      ${endedBar}
      <div class="shell-viewport" id="shell-output-view" tabindex="0" role="region" aria-label="${esc(wb.shellAriaLabel || "Interactive terminal")}">
        <div class="shell-output-stream" id="shell-output-stream">${renderShellOutputMarkup(active.id)}</div>
        ${liveLineHtml}
      </div>
      <div id="shell-complete-slot">${renderShellCompletionsMarkup()}</div>
      ${quickKeysHtml}
    </div>
  `;
}

let subagentAbort = null;
let subagentReqSeq = 0;

function resolveAttachmentUrls(att, cwd = "") {
  const pathVal = String(att?.path || "").trim();
  const explicitUrl = String(att?.url || "").trim();
  const toPeerUrl = typeof toActiveDeviceUiUrl === "function" ? toActiveDeviceUiUrl : (u) => u;
  if (explicitUrl) {
    const resolvedExplicit = resolveApiUrl(toPeerUrl(explicitUrl));
    return { thumbSrc: resolvedExplicit, rawSrc: resolvedExplicit };
  }
  if (!pathVal) return { thumbSrc: "", rawSrc: "" };
  const encPath = encodeURIComponent(pathVal);
  const encCwd = cwd ? `&cwd=${encodeURIComponent(cwd)}` : "";
  const fallbackPreviewPath = toPeerUrl(`/api/ui/workspace/file-raw?path=${encPath}&mode=preview&w=1600${encCwd}`);
  const fallbackRawPath = toPeerUrl(`/api/ui/workspace/file-raw?path=${encPath}&mode=raw${encCwd}`);
  const built = buildMarkdownLocalImageUrl(pathVal, cwd);
  const builtSrc = typeof built === "string" ? built : String(built?.src || "").trim();
  const builtRawSrc = typeof built === "string" ? "" : String(built?.rawSrc || "").trim();
  const resolveSafe = (p) => (typeof resolveApiUrl === "function" ? resolveApiUrl(p) : p);
  const thumbSrc = builtSrc || resolveSafe(fallbackPreviewPath);
  const rawSrc = builtRawSrc || resolveSafe(fallbackRawPath);
  return { thumbSrc, rawSrc };
}

function visualCharWidth(ch) {
  const cp = ch.codePointAt(0) || 0;
  return cp > 0x2e7f ? 2 : 1;
}

function visualStringWidth(str) {
  let w = 0;
  for (const ch of Array.from(String(str || ""))) w += visualCharWidth(ch);
  return w;
}

function formatTruncatedAttachmentName(name, maxLen = 24) {
  const raw = String(name || "").trim() || "file";
  if (visualStringWidth(raw) <= maxLen) return raw;
  const extMatch = raw.match(/(\.tar\.(?:gz|bz2|xz)|\.[a-zA-Z0-9]{1,8})$/);
  const ext = extMatch && extMatch[1].length < raw.length ? extMatch[1] : "";
  const stem = ext ? raw.slice(0, raw.length - ext.length) : raw;
  const extWidth = visualStringWidth(ext);
  const budget = maxLen - extWidth - 1;
  if (budget <= 2) {
    let head = "";
    let w = 0;
    const hardBudget = Math.max(2, maxLen - 1);
    for (const ch of Array.from(raw)) {
      const cw = visualCharWidth(ch);
      if (w + cw > hardBudget) break;
      head += ch;
      w += cw;
    }
    return `${head}…`;
  }
  const stemChars = Array.from(stem);
  const targetTail = ext ? Math.max(4, Math.floor(budget * 0.28)) : Math.max(4, Math.floor(budget * 0.35));
  let tail = "";
  let tailW = 0;
  let tailIdx = stemChars.length;
  for (let i = stemChars.length - 1; i >= 0; i -= 1) {
    const cw = visualCharWidth(stemChars[i]);
    if (tailW + cw > targetTail) break;
    tail = stemChars[i] + tail;
    tailW += cw;
    tailIdx = i;
  }
  const headBudget = Math.max(2, budget - tailW);
  let head = "";
  let headW = 0;
  for (let i = 0; i < tailIdx; i += 1) {
    const cw = visualCharWidth(stemChars[i]);
    if (headW + cw > headBudget) break;
    head += stemChars[i];
    headW += cw;
  }
  return `${head}…${tail}${ext}`;
}

function extractAttachmentExt(nameOrPath) {
  const clean = String(nameOrPath || "").split(/[?#]/)[0].trim();
  const m = clean.match(/(\.tar\.(?:gz|bz2|xz)|\.[a-zA-Z0-9]{1,8})$/i);
  return m ? m[1].toLowerCase() : "";
}

function getAttachmentChipIconAndLabel(kind, wb, nameOrPath = "") {
  const ext = extractAttachmentExt(nameOrPath);
  const extUpper = ext ? ext.replace(/^\./, "").toUpperCase() : "";
  if (kind === "presentation" || /^\.(?:pptx?|key|odp)$/.test(ext)) {
    return { icon: ICONS.presentation, label: "PPT", typeKey: "presentation" };
  }
  if (kind === "pdf" || ext === ".pdf") {
    return { icon: ICONS.filePdf, label: "PDF", typeKey: "pdf" };
  }
  if (/^\.(?:docx?|rtf|odt)$/.test(ext) || (kind === "document" && !/^\.(?:xlsx?|csv|tsv|ods)$/.test(ext))) {
    return { icon: ICONS.fileText, label: "DOC", typeKey: "doc" };
  }
  if (kind === "spreadsheet" || /^\.(?:xlsx?|csv|tsv|ods)$/.test(ext)) {
    const label = ext === ".csv" ? "CSV" : ext === ".tsv" ? "TSV" : "XLS";
    return { icon: ICONS.fileSpreadsheet, label, typeKey: "spreadsheet" };
  }
  if (kind === "archive" || /^\.(?:zip|rar|7z|tar|gz|tgz|bz2|xz|tar\.(?:gz|bz2|xz))$/.test(ext)) {
    return { icon: ICONS.fileArchive, label: "ZIP", typeKey: "archive" };
  }
  if (kind === "video" || /^\.(?:mp4|mov|webm|mkv|avi|m4v|ogv)$/.test(ext)) {
    const label = /^(?:MP4|MOV|WEBM|MKV|AVI|M4V|OGV)$/.test(extUpper) ? extUpper : (wb.attachmentKindVideo || "VIDEO");
    return { icon: ICONS.fileVideo, label, typeKey: "video" };
  }
  if (kind === "audio" || /^\.(?:mp3|wav|m4a|ogg|flac|aac|opus)$/.test(ext)) {
    const label = /^(?:MP3|WAV|M4A|OGG|FLAC|AAC|OPUS)$/.test(extUpper) ? extUpper : (wb.attachmentKindAudio || "AUDIO");
    return { icon: ICONS.fileAudio, label, typeKey: "audio" };
  }
  if (kind === "code" || /^\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|cpp|h|hpp|cs|rb|php|sh|bash|ps1|sql|json|jsonl|yaml|yml|toml|xml|html|htm|css|scss|md|txt|log|ini|env)$/.test(ext)) {
    const label = extUpper && extUpper.length <= 5 ? extUpper : (wb.attachmentKindCode || "CODE");
    return { icon: ICONS.fileCode, label, typeKey: "code" };
  }
  const fallbackLabel = extUpper && /^[A-Z0-9]{1,5}$/.test(extUpper) ? extUpper : (wb.attachmentKindFile || "FILE");
  return { icon: ICONS.paperclip, label: fallbackLabel, typeKey: "file" };
}

function renderUserTurnQuotesMarkup(quotes) {
  if (!Array.isArray(quotes) || quotes.length === 0) return "";
  const cards = quotes
    .map((q) => {
      const text = String(q?.text || "").trim();
      if (!text) return "";
      return `<div class="turn-user-quote-card" title="${esc(text)}"><span class="turn-user-quote-icon" aria-hidden="true">${ICONS.quote}</span><div class="turn-user-quote-text">${esc(text)}</div></div>`;
    })
    .filter(Boolean)
    .join("");
  return cards ? `<div class="turn-user-quotes">${cards}</div>` : "";
}

function renderUserTurnAttachmentsMarkup(attachments, cwd = "") {
  if (!Array.isArray(attachments) || attachments.length === 0) return "";
  const wb = wbCopy();
  const images = [];
  const files = [];
  for (const att of attachments) {
    if (!att || (!att.path && !att.url)) continue;
    if (att.kind === "image") images.push(att);
    else files.push(att);
  }
  const galleryHtml =
    images.length > 0
      ? `<div class="turn-user-att-gallery">${images
          .map((img) => {
            const { thumbSrc, rawSrc } = resolveAttachmentUrls(img, cwd);
            if (!thumbSrc) return "";
            const alt = img.name || wb.attachmentKindImage || "Image";
            return `<button type="button" class="turn-user-att-img-btn" data-action="preview-user-image" data-path="${esc(img.path || "")}" data-src="${esc(rawSrc || thumbSrc)}" data-alt="${esc(alt)}" title="${esc(alt)}"><img class="turn-user-att-thumb" src="${esc(thumbSrc)}" data-raw-src="${esc(rawSrc || thumbSrc)}" alt="${esc(alt)}" loading="lazy" decoding="async" /></button>`;
          })
          .filter(Boolean)
          .join("")}</div>`
      : "";
  const chipsHtml =
    files.length > 0
      ? `<div class="turn-user-att-chips">${files
          .map((f) => {
            const rawName = f.name || "file";
            const fullTip = f.path || rawName;
            const displayName = formatTruncatedAttachmentName(rawName, 24);
            const { icon, label, typeKey } = getAttachmentChipIconAndLabel(f.kind, wb, rawName || f.path || "");
            return `<button type="button" class="turn-user-att-chip" data-action="open-user-attachment" data-att-type="${esc(typeKey)}" data-path="${esc(f.path || "")}" data-url="${esc(f.url || "")}" title="${esc(fullTip)}" data-tip="${esc(fullTip)}"><span class="turn-user-att-icon" aria-hidden="true">${icon}</span><span class="turn-user-att-name">${esc(displayName)}</span><span class="turn-user-att-kind">${esc(label)}</span></button>`;
          })
          .join("")}</div>`
      : "";
  if (!galleryHtml && !chipsHtml) return "";
  return `<div class="turn-user-attachments">${galleryHtml}${chipsHtml}</div>`;
}

function resolveActiveDetailSubagents(detail) {
  if (!detail) return [];
  const byId = new Map();
  const fromSummary = Array.isArray(detail.collabSummary?.subagents) ? detail.collabSummary.subagents : [];
  for (const s of fromSummary) {
    if (!s?.id) continue;
    byId.set(s.id, { ...s });
  }
  for (const item of Array.isArray(detail.timeline) ? detail.timeline : []) {
    if (item?.kind !== "process_group" || !Array.isArray(item.steps)) continue;
    for (const st of item.steps) {
      if (st?.stepKind !== "collab" || !st.collab) continue;
      const c = st.collab;
      if (c.direction === "inbound") continue;
      const peerId = String(c.peerId || (c.peerEngine && c.peerSessionId ? `${c.peerEngine}:${c.peerSessionId}` : "")).trim();
      if (!peerId || peerId === detail.id) continue;
      if (!byId.has(peerId)) {
        byId.set(peerId, {
          id: peerId,
          sessionId: c.peerSessionId || peerId,
          engine: c.peerEngine || detail.engine || "",
          title: c.peerTitle || c.peerAgentLabel || peerId,
          status: c.status === "ok" ? "ready" : c.status || "ready",
          updatedAt: st.time || "",
        });
      }
    }
  }
  return Array.from(byId.values());
}

function isChildSubagentOfActive(targetId) {
  if (!targetId) return false;
  return resolveActiveDetailSubagents(state.activeDetail).some((s) => s.id === targetId);
}

async function loadSubagentDrawerDetail(subId, { silent = false } = {}) {
  const cleanId = String(subId || "").trim();
  if (!cleanId) return;
  if (subagentAbort) {
    try { subagentAbort.abort(); } catch {}
  }
  const seq = ++subagentReqSeq;
  const ctrl = new AbortController();
  subagentAbort = ctrl;
  state.subagentSelectedId = cleanId;
  if (!silent) {
    state.subagentLoading = true;
    state.subagentError = "";
    patchRightPane();
  }
  try {
    const res = await apiFetch(`/api/ui/sessions?detail=${encodeURIComponent(cleanId)}&limit=30`, {
      signal: ctrl.signal,
    });
    if (seq !== subagentReqSeq || ctrl.signal.aborted) return;
    if (res.ok && res.data?.session) {
      state.subagentDetail = res.data.session;
      state.subagentError = "";
    } else if (!silent) {
      state.subagentError = res.error || "Failed to load subagent";
    }
  } catch (err) {
    if (ctrl.signal.aborted || err?.name === "AbortError") return;
    if (!silent) state.subagentError = err?.message || "Failed to load subagent";
  } finally {
    if (seq === subagentReqSeq) {
      state.subagentLoading = false;
      if (state.rightPanelOpen && state.rightTab === "subagents") {
        patchRightPane();
      }
    }
  }
}

async function openSubagentInDrawer(subId = "") {
  const subs = resolveActiveDetailSubagents(state.activeDetail);
  const chosenId = subId || (subs.some((c) => c.id === state.subagentSelectedId) ? state.subagentSelectedId : subs[0]?.id || "");
  if (!state.rightPanelOpen) {
    state.rightPanelOpen = true;
    localStorage.setItem("lmcp_ui_right_open", "1");
    if (isTabletViewport()) state.tabletDrawerOpen = false;
    patchDrawerClassesOnly();
  }
  state.rightTab = "subagents";
  localStorage.setItem("lmcp_ui_right_tab", "subagents");
  patchRightPane();
  if (chosenId) {
    await loadSubagentDrawerDetail(chosenId, { silent: Boolean(state.subagentDetail?.id === chosenId) });
  }
}

function resolveSubagentChipLabel(sub) {
  if (!sub) return "";
  const explicit = String(sub.role || sub.agentLabel || sub.peerAgentLabel || "").trim();
  if (explicit && explicit.length <= 28) return explicit;
  const rawTitle = String(sub.title || "").replace(/\s+/g, " ").trim();
  if (rawTitle) {
    const firstClause = rawTitle.split(/[。！？!?\n；;]/)[0].trim() || rawTitle;
    return firstClause.length > 22 ? `${firstClause.slice(0, 21)}…` : firstClause;
  }
  const sid = String(sub.sessionId || sub.id || "");
  return sid.length > 12 ? sid.slice(0, 12) : sid;
}

function renderRightSubagentsMarkup() {
  const wb = wbCopy();
  const subs = resolveActiveDetailSubagents(state.activeDetail);
  if (subs.length === 0) {
    return `<div class="wb-empty">${esc(wb.subagentsEmpty || "No subagents in this session")}</div>`;
  }
  const activeId = subs.some((c) => c.id === state.subagentSelectedId) ? state.subagentSelectedId : subs[0].id;
  const switcherHtml = `
    <div class="subagent-switcher-list" role="tablist">
      ${subs
        .map((sub) => {
          const stClass = `status-${esc(sub.status || "ready")}`;
          const activeClass = sub.id === activeId ? " is-active" : "";
          const chipLabel = resolveSubagentChipLabel(sub);
          const fullTip = sub.role && sub.title && sub.role !== sub.title ? `${sub.role} — ${sub.title}` : sub.title || chipLabel;
          return `
            <button type="button" class="subagent-switcher-item${activeClass}" data-action="select-subagent-drawer" data-session-id="${esc(sub.id)}" title="${esc(fullTip)}">
              <span class="status-pill ${stClass}"><span class="status-dot"></span></span>
              <span class="subagent-switcher-title">${esc(chipLabel)}</span>
            </button>
          `;
        })
        .join("")}
    </div>
  `;
  const subDetail = state.subagentDetail?.id === activeId ? state.subagentDetail : null;
  const selectedMeta = subs.find((s) => s.id === activeId) || subs[0];
  const st = subDetail?.status || selectedMeta?.status || "ready";
  const stClass = `status-${esc(st)}`;
  const isSettledStatus = st !== "running" && st !== "busy" && st !== "streaming";
  const metaBarHtml = `
    <div class="subagent-drawer-meta">
      <div class="subagent-drawer-meta-left">
        <span>${esc(engineLabel(subDetail?.engine || selectedMeta?.engine || ""))}</span>
        <span class="status-pill ${stClass}"><span class="status-dot"></span><span>${esc(statusLabel(st))}</span></span>
      </div>
      <div class="subagent-drawer-meta-actions">
        <button type="button" class="btn btn-icon btn-compact btn-ghost" data-action="refresh-subagent-drawer" data-tip="${esc(wb.filesRefresh || "Refresh")}" aria-label="${esc(wb.filesRefresh || "Refresh")}">${ICONS.refresh}</button>
        <button type="button" class="btn btn-compact" data-action="promote-subagent-main" data-session-id="${esc(activeId)}">${ICONS.externalLink}<span>${esc(wb.subagentOpenMain || "Open main")}</span></button>
      </div>
    </div>
  `;
  let feedHtml = "";
  if (state.subagentLoading && !subDetail) {
    feedHtml = `<div class="wb-empty">${esc(wb.subagentLoading || "Loading subagent transcript...")}</div>`;
  } else if (state.subagentError && !subDetail) {
    feedHtml = `<div class="wb-empty">${esc(state.subagentError)}</div>`;
  } else {
    const tl = Array.isArray(subDetail?.timeline) ? subDetail.timeline : [];
    if (tl.length === 0) {
      feedHtml = `<div class="wb-empty">${esc(UI_COPY.session?.empty || "Empty")}</div>`;
    } else {
      feedHtml = tl
        .map((item, idx) => {
          if (!item) return "";
          if (item.kind === "process_group" || item.kind === "tool_group") {
            const normalizedItem = isSettledStatus && item.active ? { ...item, active: false } : item;
            return renderProcessGroupMarkup(`sub:${activeId}`, normalizedItem, idx);
          }
          const isUser = item.kind === "user";
          const roleLbl = isUser ? UI_COPY.session?.roleUser || "User" : UI_COPY.session?.roleAssistant || "Assistant";
          const bodyHtml = isUser
            ? `<div class="subagent-drawer-turn-body">${esc(item.text || "")}</div>`
            : `<div class="subagent-drawer-turn-body md-body">${renderMarkdown(item.text || "", { copyCodeLabel: UI_COPY.session?.copyCode || "Copy" })}</div>`;
          return `
            <div class="subagent-drawer-turn${isUser ? " is-user" : ""}">
              <div class="subagent-drawer-turn-head">
                <span>${esc(roleLbl)}</span>
                <span>${esc(formatRelativeTime(item.time))}</span>
              </div>
              ${bodyHtml}
            </div>
          `;
        })
        .filter(Boolean)
        .join("");
    }
  }
  const isBrowserOrReadOnly =
    !subDetail ||
    !subDetail.canReply ||
    !state.capabilities?.agents ||
    Boolean(subDetail.readOnly) ||
    String(subDetail.agentType || selectedMeta?.agentType || "").toLowerCase() === "browser";
  const followupHtml = !isBrowserOrReadOnly
    ? `
      <div class="subagent-followup-bar">
        <div class="subagent-followup-box">
          <textarea id="subagent-followup-input" class="subagent-followup-input" rows="1" placeholder="${esc(wb.subagentFollowUpPlaceholder || "Follow up...")}" ${state.subagentSending ? "disabled" : ""}>${esc(state.subagentDraft || "")}</textarea>
          <button type="button" class="btn btn-icon btn-gold subagent-followup-send" data-action="send-subagent-followup" data-session-id="${esc(activeId)}" title="${esc(wb.subagentSendBtn || "Send")}" aria-label="${esc(wb.subagentSendBtn || "Send")}" ${state.subagentSending ? "disabled" : ""}>${ICONS.arrowUp}</button>
        </div>
      </div>
    `
    : "";
  return `
    <div class="subagent-drawer-wrap">
      ${switcherHtml}
      ${metaBarHtml}
      <div class="subagent-drawer-feed">${feedHtml}</div>
      ${followupHtml}
    </div>
  `;
}

function renderLauncherListInnerMarkup() {
  const wb = wbCopy();
  const q = String(state.launcherQuery || "").trim().toLowerCase();
  const detailSubagents = resolveActiveDetailSubagents(state.activeDetail);
  const panels = [
    {
      tab: "files",
      icon: ICONS.folder,
      label: wb.launcherOpenFiles || wb.tabFiles || "Files",
      keywords: "files explorer tree 文件 管理 目录",
    },
    {
      tab: "diff",
      icon: ICONS.gitBranch,
      label: wb.launcherOpenDiff || wb.tabDiff || "Git Changes",
      keywords: "git diff changes 变更 差异",
    },
    {
      tab: "shell",
      icon: ICONS.terminal,
      label: wb.launcherOpenShell || wb.tabShell || "Terminal",
      keywords: "terminal shell console 终端 命令行",
    },
    ...(detailSubagents.length > 0
      ? [
          {
            tab: "subagents",
            icon: ICONS.users,
            label: `${wb.launcherOpenSubagents || wb.tabSubagents || "Subagents"} (${detailSubagents.length})`,
            keywords: "subagents agents 子代理 助手",
          },
        ]
      : []),
  ];

  const matchedPanels = panels.filter(
    (p) => !q || p.label.toLowerCase().includes(q) || p.keywords.includes(q) || p.tab.includes(q)
  );

  const openFileTabs = (state.rightTabs || []).filter((t) => t.kind === "file");
  const matchedRecent = openFileTabs.filter(
    (t) =>
      !q ||
      String(t.name || "").toLowerCase().includes(q) ||
      String(t.relPath || "").toLowerCase().includes(q)
  );

  const recentPaths = new Set(openFileTabs.map((t) => t.path));
  const workspaceFiles = (Array.isArray(state.filesEntries) ? state.filesEntries : [])
    .filter((ent) => ent && ent.path && !recentPaths.has(ent.path))
    .filter(
      (ent) =>
        !q ||
        String(ent.name || "").toLowerCase().includes(q) ||
        String(ent.relPath || "").toLowerCase().includes(q)
    )
    .slice(0, q ? 16 : 6);

  const sections = [];

  if (matchedPanels.length > 0) {
    sections.push(`
      <div class="wb-launcher-section">
        <div class="wb-launcher-section-title">${esc(wb.launcherPanelsTitle || "Panels")}</div>
        ${matchedPanels
          .map(
            (p) => `
              <button type="button" class="wb-launcher-row" data-action="set-right-tab" data-tab="${esc(p.tab)}" data-from-launcher="1">
                <span class="wb-launcher-row-icon">${p.icon}</span>
                <span class="wb-launcher-row-label">${esc(p.label)}</span>
              </button>
            `
          )
          .join("")}
      </div>
    `);
  }

  if (matchedRecent.length > 0) {
    sections.push(`
      <div class="wb-launcher-section">
        <div class="wb-launcher-section-title">${esc(wb.launcherRecentFiles || "Recent files")}</div>
        ${matchedRecent
          .map(
            (t) => `
              <button type="button" class="wb-launcher-row" data-action="launcher-open-file" data-path="${esc(t.path)}" data-rel="${esc(t.relPath || t.name)}" data-cwd="${esc(t.cwd || "")}" title="${esc(t.relPath || t.path)}">
                <span class="wb-launcher-row-icon">${ICONS.fileRead}</span>
                <span class="wb-launcher-row-label">${esc(t.name)}</span>
                ${t.relPath && t.relPath !== t.name ? `<span class="wb-launcher-row-meta">${esc(t.relPath)}</span>` : ""}
              </button>
            `
          )
          .join("")}
      </div>
    `);
  }

  if (workspaceFiles.length > 0) {
    sections.push(`
      <div class="wb-launcher-section">
        <div class="wb-launcher-section-title">${esc(wb.launcherMatchingFiles || "Workspace files")}</div>
        ${workspaceFiles
          .map((ent) => {
            const isDir = ent.kind === "dir";
            return `
              <button type="button" class="wb-launcher-row" data-action="${isDir ? "launcher-open-dir" : "launcher-open-file"}" data-path="${esc(ent.path)}" data-rel="${esc(ent.relPath || ent.name)}" data-cwd="${esc(state.filesCwd || "")}" title="${esc(ent.relPath || ent.name)}">
                <span class="wb-launcher-row-icon">${isDir ? ICONS.folder : wkEntryIcon(ent)}</span>
                <span class="wb-launcher-row-label">${esc(ent.name)}</span>
                ${ent.relPath && ent.relPath !== ent.name ? `<span class="wb-launcher-row-meta">${esc(ent.relPath)}</span>` : ""}
              </button>
            `;
          })
          .join("")}
      </div>
    `);
  }

  if (sections.length === 0) {
    return `<div class="wb-launcher-empty">${esc(wb.launcherNoMatches || "No matching results")}</div>`;
  }
  return sections.join("");
}

function renderRightLauncherMarkup() {
  const wb = wbCopy();
  return `
    <div class="wb-launcher">
      <div class="wb-launcher-search-wrap">
        <span class="wb-launcher-search-icon" aria-hidden="true">${ICONS.search}</span>
        <input
          id="wb-launcher-search"
          type="text"
          class="wb-launcher-search-input"
          value="${esc(state.launcherQuery || "")}"
          placeholder="${esc(wb.launcherPlaceholder || "Search files or open panel...")}"
          autocomplete="off"
          spellcheck="false"
        />
        ${
          state.launcherQuery
            ? `<button type="button" class="wb-launcher-clear-btn" data-action="launcher-clear-query" aria-label="${esc(wb.filesSelectClear || "Clear")}">${ICONS.close}</button>`
            : ""
        }
      </div>
      <div class="wb-launcher-list" id="wb-launcher-list">
        ${renderLauncherListInnerMarkup()}
      </div>
    </div>
  `;
}

function renderRightPaneMarkup() {
  if (state.activeRoomId && state.activeRoomDetail) {
    return renderRoomRightPaneMarkup({
      detail: state.activeRoomDetail,
      modelsByEngine: state.modelsByEngine,
      renamingRoomId: state.roomRenamingId,
      deleteConfirmRoomId: state.roomDeleteConfirmId,
      engineLabel,
      copy: roomCopy(),
      wbCopy: wbCopy(),
      icons: ICONS,
    });
  }
  syncRightTabsInvariant();
  const wb = wbCopy();
  const detailSubagents = resolveActiveDetailSubagents(state.activeDetail);
  const bodyHtml =
    state.rightTab === "launcher"
      ? renderRightLauncherMarkup()
      : state.rightTab === "diff"
      ? renderRightDiffMarkup()
      : state.rightTab === "shell"
      ? renderRightShellMarkup()
      : state.rightTab === "subagents"
      ? renderRightSubagentsMarkup()
      : renderRightFilesMarkup();

  const panelMeta = {
    files: { icon: ICONS.folder, label: wb.tabFiles || "Files" },
    diff: { icon: ICONS.gitBranch, label: wb.tabDiff || "Diff" },
    shell: { icon: ICONS.terminal, label: wb.tabShell || "Shell" },
    subagents: {
      icon: ICONS.users,
      label: `${wb.tabSubagents || "Subagents"}${detailSubagents.length > 0 ? ` (${detailSubagents.length})` : ""}`,
    },
  };

  const tabsHtml = (state.rightTabs || [])
    .map((tab) => {
      const isActive = state.rightTab !== "launcher" && state.activeRightTabId === tab.id;
      if (tab.kind === "panel") {
        const meta = panelMeta[tab.panel] || panelMeta.files;
        return `
          <div class="right-tab-item${isActive ? " is-active" : ""}" data-tab-id="${esc(tab.id)}">
            <button type="button" class="right-tab-btn${isActive ? " is-active" : ""}" data-action="set-right-tab" data-tab="${esc(tab.panel)}" data-tab-id="${esc(tab.id)}">
              ${meta.icon}
              <span class="right-tab-label">${esc(meta.label)}</span>
            </button>
            <button type="button" class="right-tab-close" data-action="right-tab-close" data-tab-id="${esc(tab.id)}" title="${esc(wb.closeTab || "Close tab")}" aria-label="${esc(wb.closeTab || "Close tab")} ${esc(meta.label)}">${ICONS.close}</button>
          </div>
        `;
      }
      const isDirty = Boolean(
        isActive &&
          state.openFile &&
          state.openFile.path === tab.path &&
          state.fileEditing &&
          state.fileDraft !== String(state.openFile.content || "")
      );
      return `
        <div class="right-tab-item is-file-tab${isActive ? " is-active" : ""}" data-tab-id="${esc(tab.id)}">
          <button type="button" class="right-tab-btn${isActive ? " is-active" : ""}" data-action="right-tab-select-file" data-tab-id="${esc(tab.id)}" data-path="${esc(tab.path)}" data-rel="${esc(tab.relPath || tab.name)}" data-cwd="${esc(tab.cwd || "")}" title="${esc(tab.relPath || tab.name)}">
            <span class="right-tab-label">${esc(tab.name)}</span>
            <span class="right-tab-dirty" aria-hidden="true">${isDirty ? "*" : ""}</span>
          </button>
          <button type="button" class="right-tab-close" data-action="right-tab-close" data-tab-id="${esc(tab.id)}" title="${esc(wb.closeTab || "Close tab")}" aria-label="${esc(wb.closeTab || "Close tab")} ${esc(tab.name)}">${ICONS.close}</button>
        </div>
      `;
    })
    .join("");

  return `
    <div class="right-pane-head hg-hatch">
      <div class="right-tabs-bar">
        <div class="right-tabs" role="tablist">
          ${tabsHtml}
        </div>
        <button type="button" class="btn btn-icon btn-compact right-tab-add-btn${state.rightTab === "launcher" ? " is-active" : ""}" data-action="open-right-launcher" title="${esc(wb.launcherNewTab || "New tab")}" data-tip="${esc(wb.launcherNewTab || "New tab")}" aria-label="${esc(wb.launcherNewTab || "New tab")}">${ICONS.plus}</button>
      </div>
      <button type="button" class="btn btn-icon btn-compact" data-action="toggle-right-panel" aria-label="${esc(wb.toolsClose || "Close")}">${ICONS.close}</button>
    </div>
    <div class="right-pane-body" data-rendered-tab="${esc(state.rightTab)}" data-rendered-scroll-key="${esc(getRightTabScrollKey(state.rightTab))}">${bodyHtml}</div>
  `;
}

function bindRightPanePostRender() {
  const vp = document.getElementById("shell-output-view");
  if (vp) {
    const savedShell = state.activeShellId ? state.shellScrollById.get(state.activeShellId) : null;
    if (savedShell && savedShell.stickyBottom === false) {
      vp.scrollTop = Math.max(0, Math.min(vp.scrollHeight, Number(savedShell.top || 0)));
    } else {
      vp.scrollTop = vp.scrollHeight;
    }
    if (vp.dataset.shellViewportBound !== "1") {
      vp.dataset.shellViewportBound = "1";
      let downX = 0;
      let downY = 0;
      vp.addEventListener("pointerdown", (ev) => {
        downX = ev.clientX || 0;
        downY = ev.clientY || 0;
      });
      vp.addEventListener("click", (ev) => {
        if (ev.target.closest?.("[data-action]")) return;
        const moved = Math.hypot((ev.clientX || 0) - downX, (ev.clientY || 0) - downY);
        const sel = String(window.getSelection?.()?.toString() || "");
        if (moved <= 5 && !sel) {
          focusShellTerminalInput();
        }
      });
      vp.addEventListener("keydown", (ev) => {
        if (ev.target === vp && ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
          focusShellTerminalInput();
        }
      });
      vp.addEventListener(
        "scroll",
        () => {
          if (!state.activeShellId || !isElementLaidOut(vp)) return;
          const nearBottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight < 60;
          state.shellScrollById.set(state.activeShellId, {
            top: Number(vp.scrollTop || 0),
            stickyBottom: nearBottom,
          });
        },
        { passive: true }
      );
    }
  }
  const ttyInput = document.getElementById("shell-cmd-input");
  if (ttyInput && ttyInput.dataset.ttyBound !== "1") {
    ttyInput.dataset.ttyBound = "1";
    ttyInput.addEventListener("compositionstart", () => {
      ttyInput.dataset.composing = "1";
    });
    ttyInput.addEventListener("compositionupdate", (ev) => {
      state.shellComposingText = String(ev.data || "");
      patchShellLiveLineOnly();
    });
    ttyInput.addEventListener("compositionend", () => {
      delete ttyInput.dataset.composing;
      state.shellComposingText = "";
      syncShellDraftFromElement(ttyInput);
    });
    ttyInput.addEventListener("paste", (ev) => {
      const clip = ev.clipboardData?.getData("text/plain");
      if (clip && clip.includes("\n")) {
        ev.preventDefault();
        insertTextAtShellCursor(clip);
      } else {
        setTimeout(() => syncShellDraftFromElement(ttyInput), 0);
      }
    });
    ttyInput.addEventListener("keyup", (ev) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) {
        syncShellDraftFromElement(ttyInput, { keepCompletions: true });
      }
    });
  }
  const quickBar = document.getElementById("shell-quick-keys");
  if (quickBar && quickBar.dataset.qkBound !== "1") {
    quickBar.dataset.qkBound = "1";
    quickBar.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
    });
  }
  const svgImg = document.querySelector(".wb-svg-img");
  if (svgImg && svgImg.dataset.errBound !== "1") {
    svgImg.dataset.errBound = "1";
    svgImg.addEventListener("error", () => {
      const wrap = svgImg.closest(".wb-svg-wrap");
      if (wrap) {
        wrap.innerHTML = `<div class="empty-hint">${esc(wbCopy().svgError || "Invalid SVG markup")}</div>`;
      }
    });
  }
  hydrateLocalMarkdownImages(document.getElementById("right-pane-region"));
  const editorInput = document.getElementById("file-editor-input");
  if (editorInput) {
    const editorEl = editorInput.closest(".wb-code-editor");
    const gutterEl = editorEl?.querySelector(".wb-code-gutter");
    if (gutterEl && !gutterEl.dataset.lineCount && workspaceKitMod) {
      gutterEl.dataset.lineCount = String(workspaceKitMod.countCodeLines(editorInput.value));
    }
    if (editorInput.dataset.editorBound !== "1") {
      editorInput.dataset.editorBound = "1";
      editorInput.addEventListener("scroll", () => {
        syncCodeEditorScroll(editorInput);
      });
      editorInput.addEventListener("compositionstart", () => {
        editorInput.dataset.composing = "1";
      });
      editorInput.addEventListener("compositionend", () => {
        delete editorInput.dataset.composing;
        state.fileDraft = editorInput.value;
        syncCodeEditorPresentation(editorInput, { immediate: true });
        syncCodeEditorDirtyCrumb();
      });
    }
    syncCodeEditorScroll(editorInput);
  }
  if (state.pendingRightScroll && state.rightTab === "files") {
    const scrollEl = getRightPaneScrollEl("files");
    if (scrollEl) {
      const pending = state.pendingRightScroll;
      state.pendingRightScroll = null;
      if (Number.isFinite(pending.anchorPrevScrollHeight)) {
        const deltaH = scrollEl.scrollHeight - pending.anchorPrevScrollHeight + Number(pending.anchorDroppedBottomPx || 0);
        scrollEl.scrollTop = Math.max(0, Number(pending.anchorPrevScrollTop || 0) + deltaH);
      } else {
        scrollEl.scrollTop = Math.max(0, Number(pending.top || 0));
      }
      scrollEl.scrollLeft = Math.max(0, Number(pending.left || 0));
    }
  } else if (state.rightTab === "files" && state.openFileHighlight?.line > 0 && state.openFileHighlight.scrollOnce !== false) {
    if (scrollHighlightedFileLineIntoView()) {
      state.openFileHighlight.scrollOnce = false;
    }
  } else if (state.rightTab !== "shell") {
    const scrollEl = getRightPaneScrollEl(state.rightTab);
    const savedTabScroll = state.rightTabScrollByKey.get(getRightTabScrollKey(state.rightTab));
    if (scrollEl && savedTabScroll) {
      scrollEl.scrollTop = Math.max(0, Number(savedTabScroll.top || 0));
      scrollEl.scrollLeft = Math.max(0, Number(savedTabScroll.left || 0));
    }
  }
  const launcherInput = document.getElementById("wb-launcher-search");
  if (launcherInput && launcherInput.dataset.launcherBound !== "1") {
    launcherInput.dataset.launcherBound = "1";
    launcherInput.addEventListener("input", () => {
      state.launcherQuery = launcherInput.value;
      const listEl = document.getElementById("wb-launcher-list");
      if (listEl) listEl.innerHTML = renderLauncherListInnerMarkup();
      const wrap = launcherInput.closest(".wb-launcher-search-wrap");
      const clearBtn = wrap?.querySelector(".wb-launcher-clear-btn");
      if (state.launcherQuery && !clearBtn && wrap) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "wb-launcher-clear-btn";
        btn.dataset.action = "launcher-clear-query";
        btn.setAttribute("aria-label", wbCopy().filesSelectClear || "Clear");
        btn.innerHTML = ICONS.close;
        wrap.appendChild(btn);
      } else if (!state.launcherQuery && clearBtn) {
        clearBtn.remove();
      }
    });
    launcherInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        const firstRow = document.querySelector("#wb-launcher-list .wb-launcher-row");
        if (firstRow) {
          ev.preventDefault();
          firstRow.click();
        }
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        if (state.launcherQuery) {
          state.launcherQuery = "";
          launcherInput.value = "";
          const listEl = document.getElementById("wb-launcher-list");
          if (listEl) listEl.innerHTML = renderLauncherListInnerMarkup();
          launcherInput.closest(".wb-launcher-search-wrap")?.querySelector(".wb-launcher-clear-btn")?.remove();
        } else if (state.rightTabs.length > 0) {
          const fallback = state.rightTabs[state.rightTabs.length - 1];
          if (fallback.kind === "file") {
            void openWorkspaceFile(fallback.path, fallback.relPath, { cwdOverride: fallback.cwd });
          } else {
            ensureRightPanelTab(fallback.panel, { activate: true });
            patchRightPane();
          }
        }
      }
    });
  }
  const hScrollBars = document.querySelectorAll("#right-pane-region .right-tabs, #right-pane-region .subagent-switcher-list");
  for (const bar of hScrollBars) {
    if (bar.dataset.wheelBound === "1") continue;
    bar.dataset.wheelBound = "1";
    bar.addEventListener(
      "wheel",
      (ev) => {
        if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX) && bar.scrollWidth > bar.clientWidth) {
          ev.preventDefault();
          bar.scrollLeft += ev.deltaY;
        }
      },
      { passive: false }
    );
  }
  const rightScrollEl = getRightPaneScrollEl(state.rightTab);
  if (rightScrollEl && rightScrollEl.dataset.ctxScrollBound !== "1" && state.rightTab !== "shell") {
    rightScrollEl.dataset.ctxScrollBound = "1";
    const boundTab = state.rightTab;
    const boundKey = getRightTabScrollKey(boundTab);
    rightScrollEl.addEventListener(
      "scroll",
      () => {
        if (!isElementLaidOut(rightScrollEl)) return;
        state.rightTabScrollByKey.set(boundKey, {
          top: Number(rightScrollEl.scrollTop || 0),
          left: Number(rightScrollEl.scrollLeft || 0),
        });
        if (boundTab === "files") {
          clearTimeout(rightScrollPersistTimer);
          rightScrollPersistTimer = setTimeout(() => {
            persistActiveRightWorkspaceState();
          }, 100);
        }
      },
      { passive: true }
    );
  }
}

function patchRightPane() {
  const body = document.querySelector("#right-pane-region .right-pane-body");
  const renderedTab = body?.dataset?.renderedTab || "";
  if (renderedTab && !(renderedTab === "files" && state.pendingRightScroll)) {
    persistActiveRightTabScroll();
  }
  const pane = document.getElementById("right-pane-region");
  if (!pane) return;
  pane.innerHTML = renderRightPaneMarkup();
  bindRightPanePostRender();
}

function patchShellViewportOnly({ forceBottom = false } = {}) {
  const vp = document.getElementById("shell-output-view");
  const streamEl = document.getElementById("shell-output-stream");
  if (!vp || !streamEl || !state.activeShellId) {
    patchRightPane();
    return;
  }
  const savedScroll = state.shellScrollById.get(state.activeShellId);
  const nearBottom = forceBottom || savedScroll?.stickyBottom !== false || vp.scrollHeight - vp.scrollTop - vp.clientHeight < 96;
  streamEl.innerHTML = renderShellOutputMarkup(state.activeShellId);
  patchShellLiveLineOnly({ skipScroll: true });
  if (nearBottom) {
    vp.scrollTop = vp.scrollHeight;
    state.shellScrollById.set(state.activeShellId, { top: vp.scrollTop, stickyBottom: true });
  }
}

function patchShellLiveLineOnly({ skipScroll = false } = {}) {
  const active = getActiveShell();
  const badgeEl = document.getElementById("shell-prompt-badge");
  if (badgeEl && active) {
    const glyph = active.shellName === "PowerShell" ? ">" : "$";
    badgeEl.textContent = `${shortPath(active.cwd)} ${glyph}`;
  }
  const compSlot = document.getElementById("shell-complete-slot");
  if (compSlot) {
    compSlot.innerHTML = renderShellCompletionsMarkup();
  }
  if (!skipScroll) {
    const vp = document.getElementById("shell-output-view");
    if (vp) vp.scrollTop = vp.scrollHeight;
  }
}

function autoResizeComposer(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 176)}px`;
  if (state.openCombo === "composer-model" || state.openCombo === "skills") {
    positionComposerPopovers();
  }
}

function resolveFieldTextareaMaxHeight(el) {
  if (!el) return 168;
  try {
    const mh = parseFloat(getComputedStyle(el).maxHeight);
    if (Number.isFinite(mh) && mh > 0) return mh;
  } catch {}
  if (document.documentElement.classList.contains("is-mobile-keyboard-open") || mqShortLandscape.matches) {
    return 116;
  }
  return isPhoneViewport() ? 160 : 168;
}

function autoResizeFieldTextarea(el) {
  if (!el) return;
  el.style.height = "auto";
  const cs = getComputedStyle(el);
  const borderY = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
  const cap = resolveFieldTextareaMaxHeight(el);
  const next = Math.min(el.scrollHeight + borderY, cap);
  el.style.height = `${next}px`;
}

function cancelStickyBottomSettle() {
  if (stickyBottomRaf1) {
    cancelAnimationFrame(stickyBottomRaf1);
    stickyBottomRaf1 = 0;
  }
  if (stickyBottomRaf2) {
    cancelAnimationFrame(stickyBottomRaf2);
    stickyBottomRaf2 = 0;
  }
  if (stickyBottomSettleTimer) {
    clearTimeout(stickyBottomSettleTimer);
    stickyBottomSettleTimer = null;
  }
}

function updateScrollBottomPill() {
  const tl = document.getElementById("timeline-region");
  const pill = document.getElementById("scroll-bottom-pill");
  if (!tl || !pill) return;
  const dist = Math.max(0, Number(tl.scrollHeight || 0) - Number(tl.scrollTop || 0) - Number(tl.clientHeight || 0));
  const shouldShow = !state.stickyBottom && dist > STICKY_BOTTOM_LEAVE_THRESHOLD;
  pill.hidden = !shouldShow;
  pill.classList.toggle("has-unread", Boolean(shouldShow && state.hasUnreadBelow));
}

function scrollTimelineToBottom({ persist = true, smooth = false } = {}) {
  const tl = document.getElementById("timeline-region");
  if (!tl) return;
  const maxTop = Math.max(0, Number(tl.scrollHeight || 0) - Number(tl.clientHeight || 0));
  const useSmooth =
    Boolean(smooth) &&
    typeof tl.scrollTo === "function" &&
    !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  state.stickyBottom = true;
  state.hasUnreadBelow = false;
  clearTimeout(anchorPersistTimer);
  const pill = document.getElementById("scroll-bottom-pill");
  if (pill) {
    pill.hidden = true;
    pill.classList.remove("has-unread");
  }
  if (useSmooth) {
    tl.__lastStickyAppliedTop = null;
    tl.__lastStickyAppliedClientH = null;
    tl.__lastStickyAppliedScrollH = null;
    markProgrammaticTimelineScroll(tl, { targetTop: maxTop, durationMs: 450, mode: "smooth" });
    tl.scrollTo({ top: maxTop, behavior: "smooth" });
    if (typeof tl.__setLastTop === "function") tl.__setLastTop(maxTop);
  } else {
    tl.scrollTop = maxTop;
    tl.__lastStickyAppliedTop = Number(tl.scrollTop || 0);
    tl.__lastStickyAppliedClientH = Number(tl.clientHeight || 0);
    tl.__lastStickyAppliedScrollH = Number(tl.scrollHeight || 0);
    markProgrammaticTimelineScroll(tl, { targetTop: tl.scrollTop, durationMs: 160, mode: "instant" });
    if (typeof tl.__setLastTop === "function") tl.__setLastTop(tl.scrollTop);
  }
  if (persist && state.selectedId) {
    const anchor = captureTimelineReadingAnchor(tl, { stickyBottom: true, includeAnchor: true });
    persistSessionReadingAnchor(state.selectedId, {
      ...anchor,
      scrollTop: maxTop,
      stickyBottom: true,
    });
  }
}

function didUserScrollAwayFromSticky(tl, refTop, refClientH = null, refScrollH = null) {
  if (!tl || !Number.isFinite(refTop)) return false;
  const curTop = Number(tl.scrollTop || 0);
  const curCh = Number(tl.clientHeight || 0);
  const curSh = Number(tl.scrollHeight || 0);
  if (Number.isFinite(refClientH) && Math.abs(curCh - refClientH) > 2) return false;
  if (Number.isFinite(refScrollH) && curSh < refScrollH - 2) return false;
  const distNow = Math.max(0, curSh - curTop - curCh);
  return curTop < refTop - 24 && distNow > STICKY_BOTTOM_LEAVE_THRESHOLD;
}

function scheduleStickyBottomSettle({ persist = false, smooth = false, settleDelayMs = 150 } = {}) {
  cancelStickyBottomSettle();
  const sid = state.selectedId;
  let lastAppliedTop = null;
  let lastAppliedCh = null;
  let lastAppliedSh = null;
  const applyBottom = (allowSmooth = false, checkUserScrollAway = false) => {
    if (!state.stickyBottom || state.selectedId !== sid) return;
    if (isOverlayDrawerActive() || isHorizontalSwipeActive || state.drawerTimelineLock) return;
    const tl = document.getElementById("timeline-region");
    if (!tl || !isElementLaidOut(tl)) return;
    if (checkUserScrollAway && didUserScrollAwayFromSticky(tl, lastAppliedTop, lastAppliedCh, lastAppliedSh)) {
      state.stickyBottom = false;
      cancelStickyBottomSettle();
      updateScrollBottomPill();
      return;
    }
    scrollTimelineToBottom({ persist, smooth: allowSmooth });
    if (!allowSmooth) {
      lastAppliedTop = Number(tl.scrollTop || 0);
      lastAppliedCh = Number(tl.clientHeight || 0);
      lastAppliedSh = Number(tl.scrollHeight || 0);
    }
  };
  applyBottom(smooth, false);
  stickyBottomRaf1 = requestAnimationFrame(() => {
    stickyBottomRaf1 = 0;
    applyBottom(false, true);
    stickyBottomRaf2 = requestAnimationFrame(() => {
      stickyBottomRaf2 = 0;
      applyBottom(false, true);
    });
  });
  if (settleDelayMs > 0) {
    stickyBottomSettleTimer = setTimeout(() => {
      stickyBottomSettleTimer = null;
      applyBottom(false, true);
    }, settleDelayMs);
  }
}

function observeTimelineResize(tl) {
  if (typeof ResizeObserver !== "function") return;
  if (!tl || !tl.isConnected) {
    if (timelineResizeObserver) {
      try { timelineResizeObserver.disconnect(); } catch {}
      timelineResizeObserver = null;
      timelineObservedEl = null;
      timelineObservedInner = null;
    }
    return;
  }
  const inner = tl.querySelector(".timeline-inner");
  if (timelineResizeObserver && timelineObservedEl === tl && timelineObservedInner === inner) {
    return;
  }
  if (timelineResizeObserver) {
    try { timelineResizeObserver.disconnect(); } catch {}
  }
  timelineObservedEl = tl;
  timelineObservedInner = inner;
  let lastObservedClientHeight = Number(tl.clientHeight || 0);
  let lastObservedScrollHeight = Number(tl.scrollHeight || 0);
  let resizeRaf = 0;
  timelineResizeObserver = new ResizeObserver(() => {
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      const liveTl = document.getElementById("timeline-region");
      if (!liveTl || liveTl !== tl || !isElementLaidOut(liveTl)) return;
      const curCh = Number(liveTl.clientHeight || 0);
      const curSh = Number(liveTl.scrollHeight || 0);
      const viewportHeightChanged = Math.abs(curCh - lastObservedClientHeight) > 2;
      const contentShrank = curSh < lastObservedScrollHeight - 2;
      lastObservedClientHeight = curCh;
      lastObservedScrollHeight = curSh;
      if (state.stickyBottom && !isOverlayDrawerActive() && !isHorizontalSwipeActive && !state.drawerTimelineLock) {
        if (
          !viewportHeightChanged &&
          !contentShrank &&
          didUserScrollAwayFromSticky(
            liveTl,
            Number(liveTl.__lastStickyAppliedTop),
            Number(liveTl.__lastStickyAppliedClientH),
            Number(liveTl.__lastStickyAppliedScrollH)
          )
        ) {
          state.stickyBottom = false;
          cancelStickyBottomSettle();
          updateScrollBottomPill();
          return;
        }
        const maxTop = Math.max(0, curSh - curCh);
        if (Math.abs(maxTop - liveTl.scrollTop) > 1) {
          liveTl.scrollTop = maxTop;
          liveTl.__lastStickyAppliedTop = Number(liveTl.scrollTop || 0);
          liveTl.__lastStickyAppliedClientH = curCh;
          liveTl.__lastStickyAppliedScrollH = curSh;
          markProgrammaticTimelineScroll(liveTl, { targetTop: liveTl.scrollTop, durationMs: 160, mode: "instant" });
          if (typeof liveTl.__setLastTop === "function") liveTl.__setLastTop(liveTl.scrollTop);
        } else {
          liveTl.__lastStickyAppliedTop = Number(liveTl.scrollTop || 0);
          liveTl.__lastStickyAppliedClientH = curCh;
          liveTl.__lastStickyAppliedScrollH = curSh;
        }
      }
      updateScrollBottomPill();
    });
  });
  try {
    timelineResizeObserver.observe(tl);
    if (inner) timelineResizeObserver.observe(inner);
  } catch {}
}

function bindTimelineScrollTracker() {
  const tl = document.getElementById("timeline-region");
  if (!tl) return;
  observeTimelineResize(tl);
  if (tl.dataset.scrollBound === "1") return;
  tl.dataset.scrollBound = "1";
  let lastTop = tl.scrollTop;
  let lastClientH = Number(tl.clientHeight || 0);
  let lastScrollH = Number(tl.scrollHeight || 0);
  tl.__setLastTop = (v) => {
    lastTop = Number(v) || 0;
    lastClientH = Number(tl.clientHeight || 0);
    lastScrollH = Number(tl.scrollHeight || 0);
  };
  const maybeLoadOlder = (scrolledUp) => {
    const detail = state.activeDetail;
    if (
      scrolledUp &&
      tl.scrollTop <= 160 &&
      detail &&
      detail.id === state.selectedId &&
      detail.hasOlder &&
      Number(detail.oldestSeq || 1) > 1 &&
      state.loadingOlderFor !== detail.id &&
      state.olderErrorFor !== detail.id
    ) {
      void loadOlderTurns(detail.id);
    }
  };
  const clearProgrammaticScroll = () => {
    cancelStickyBottomSettle();
    tl.__programmaticScrollUntil = 0;
    tl.__programmaticScrollMode = "";
  };
  tl.addEventListener("touchstart", clearProgrammaticScroll, { passive: true });
  tl.addEventListener("pointerdown", clearProgrammaticScroll, { passive: true });
  tl.addEventListener(
    "scroll",
    () => {
      if (!isElementLaidOut(tl)) return;
      if (isHorizontalSwipeActive) return;
      if (isOverlayDrawerActive() && state.drawerTimelineLock?.sessionId === state.selectedId) {
        return;
      }
      const curTop = tl.scrollTop;
      const curCh = Number(tl.clientHeight || 0);
      const curSh = Number(tl.scrollHeight || 0);
      const layoutViewportShrank = Math.abs(curCh - lastClientH) > 2;
      const layoutContentShrank = curSh < lastScrollH - 2;
      lastClientH = curCh;
      lastScrollH = curSh;
      const now = nowPerfMs();
      const inProgrammaticWindow = now <= Number(tl.__programmaticScrollUntil || 0);
      const progMode = tl.__programmaticScrollMode || "";
      const progTarget = Number(tl.__programmaticTargetTop);
      const dist = Math.max(0, curSh - curTop - curCh);
      const scrolledUp = curTop < lastTop - 1;
      const isProgrammaticScroll =
        inProgrammaticWindow &&
        (progMode === "smooth"
          ? !scrolledUp
          : Number.isFinite(progTarget) && Math.abs(curTop - progTarget) <= 4);
      if (isProgrammaticScroll) {
        lastTop = curTop;
        updateScrollBottomPill();
        return;
      }
      if (inProgrammaticWindow) {
        tl.__programmaticScrollUntil = 0;
        tl.__programmaticScrollMode = "";
      }
      if (!isOverlayDrawerActive() && state.drawerTimelineLock) {
        state.drawerTimelineLock = null;
      }
      cancelPendingDrawerRestoreVerify();
      if (dist <= STICKY_BOTTOM_THRESHOLD) {
        state.stickyBottom = true;
        state.hasUnreadBelow = false;
        tl.__lastStickyAppliedTop = curTop;
        tl.__lastStickyAppliedClientH = curCh;
        tl.__lastStickyAppliedScrollH = curSh;
      } else if (scrolledUp && !layoutViewportShrank && !layoutContentShrank && dist > STICKY_BOTTOM_LEAVE_THRESHOLD) {
        state.stickyBottom = false;
        cancelStickyBottomSettle();
      }
      lastTop = curTop;
      updateScrollBottomPill();
      if (state.selectedId && hasRenderedTimelineItems(tl, state.selectedId)) {
        const snapshotAnchor = captureTimelineReadingAnchor(tl, {
          stickyBottom: state.stickyBottom,
          includeAnchor: true,
          rejectHidden: true,
        });
        if (snapshotAnchor) {
          putDetailCache(state.selectedId, snapshotAnchor);
          clearTimeout(anchorPersistTimer);
          anchorPersistTimer = setTimeout(() => {
            captureAndPersistActiveTimelineAnchor();
          }, 120);
        }
      }
      maybeLoadOlder(scrolledUp);
    },
    { passive: true }
  );
  tl.addEventListener(
    "wheel",
    (e) => {
      cancelPendingDrawerRestoreVerify();
      if (e.deltaY < 0) {
        clearProgrammaticScroll();
        if (tl.scrollTop <= 2) {
          state.stickyBottom = false;
          maybeLoadOlder(true);
        }
      }
    },
    { passive: true }
  );
}

function bindPaneResizers() {
  const bodyEl = document.querySelector(".cockpit-body");
  if (!bodyEl) return;
  applyEffectivePaneWidths();

  for (const handle of bodyEl.querySelectorAll(".pane-resizer")) {
    if (handle.dataset.bound === "1") continue;
    handle.dataset.bound = "1";
    const side = handle.dataset.resizer;

    handle.addEventListener("dblclick", () => {
      if (side === "left") {
        state.leftWidth = null;
        localStorage.removeItem(LEFT_W_STORAGE_KEY);
      } else {
        state.rightWidth = null;
        localStorage.removeItem(RIGHT_W_STORAGE_KEY);
      }
      applyEffectivePaneWidths();
      if (state.openCombo || state.ringPopoverOpen || state.rttPopoverOpen) positionComposerPopovers();
    });

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture?.(e.pointerId);
      handle.classList.add("is-dragging");
      const startX = e.clientX;
      const { left: effLeft, right: effRight, bounds } = getEffectivePaneWidths();
      const startW = side === "left" ? effLeft : effRight;
      const vw = window.innerWidth || 1440;

      const maxLeft =
        state.rightPanelOpen && !bounds.rightIsOverlay
          ? Math.max(bounds.leftMin, Math.min(bounds.leftMax, vw - effRight - PANE_RESIZER_W * 2 - bounds.minCenter))
          : Math.max(bounds.leftMin, Math.min(bounds.leftMax, vw - PANE_RESIZER_W - bounds.minCenter));
      const maxRight =
        !state.pcSidebarCollapsed && !bounds.rightIsOverlay
          ? Math.max(bounds.rightMin, Math.min(bounds.rightMax, vw - effLeft - PANE_RESIZER_W * 2 - bounds.minCenter))
          : Math.max(bounds.rightMin, Math.min(bounds.rightMax, vw - PANE_RESIZER_W - bounds.minCenter));
      const snapTargets = collectPaneSnapTargets({ side, vw, bounds, effLeft, effRight, maxLeft, maxRight });
      const oppositeHandle = bodyEl.querySelector(side === "left" ? ".pane-resizer-right" : ".pane-resizer-left");

      const onMove = (ev) => {
        const delta = ev.clientX - startX;
        const rawW =
          side === "left"
            ? Math.max(bounds.leftMin, Math.min(maxLeft, Math.round(startW + delta)))
            : Math.max(bounds.rightMin, Math.min(maxRight, Math.round(startW - delta)));
        const snapHit = findPaneSnapHit(rawW, snapTargets, { bypass: Boolean(ev.altKey) });
        const finalW = snapHit ? snapHit.width : rawW;

        if (side === "left") {
          state.leftWidth = finalW;
          bodyEl.style.setProperty("--left-w", `${state.leftWidth}px`);
          syncPaneDensityClasses(bodyEl, state.leftWidth, effRight, bounds);
        } else {
          state.rightWidth = finalW;
          bodyEl.style.setProperty("--right-w", `${state.rightWidth}px`);
          syncPaneDensityClasses(bodyEl, effLeft, state.rightWidth, bounds);
        }
        handle.classList.toggle("is-snapped", Boolean(snapHit));
        if (oppositeHandle) {
          oppositeHandle.classList.toggle("is-sync-match", Boolean(snapHit?.symmetric));
        }
        if (snapHit) {
          showPaneSnapGuide(snapHit.guideX);
        } else {
          hidePaneSnapGuide();
        }
        if (state.openCombo || state.ringPopoverOpen || state.rttPopoverOpen) positionComposerPopovers();
      };

      const cleanup = (ev) => {
        handle.classList.remove("is-dragging", "is-snapped");
        if (oppositeHandle) oppositeHandle.classList.remove("is-sync-match");
        hidePaneSnapGuide();
        try {
          if (ev?.pointerId != null) handle.releasePointerCapture?.(ev.pointerId);
        } catch {}
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
        window.removeEventListener("blur", cleanup);
        if (side === "left" && state.leftWidth !== null) {
          setLocalStorageIfChanged(LEFT_W_STORAGE_KEY, String(state.leftWidth));
        }
        if (side === "right" && state.rightWidth !== null) {
          setLocalStorageIfChanged(RIGHT_W_STORAGE_KEY, String(state.rightWidth));
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
      window.addEventListener("blur", cleanup);
    });
  }
}

function hideQuotePill() {
  state.quoteText = "";
  const pill = document.getElementById("quote-float-btn");
  if (pill) pill.hidden = true;
}

function updateQuotePillFromSelection() {
  const pill = document.getElementById("quote-float-btn");
  const tl = document.getElementById("timeline-region");
  if (!pill || !tl || !state.activeDetail?.canReply || !state.capabilities?.agents) {
    hideQuotePill();
    return;
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    hideQuotePill();
    return;
  }
  const text = String(sel.toString() || "").trim();
  if (text.length < 2) {
    hideQuotePill();
    return;
  }
  const range = sel.getRangeAt(0);
  const common = range.commonAncestorContainer;
  const hostEl = common.nodeType === 1 ? common : common.parentElement;
  if (!hostEl || !tl.contains(hostEl) || hostEl.closest("button, input, textarea")) {
    hideQuotePill();
    return;
  }
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    hideQuotePill();
    return;
  }
  state.quoteText = text.slice(0, 1200);
  pill.hidden = false;
  const halfW = Math.max(72, Math.ceil((pill.offsetWidth || 120) / 2) + 10);
  const minTop = isPhoneViewport() ? 58 : 108;
  const left = Math.max(halfW, Math.min(window.innerWidth - halfW, rect.left + rect.width / 2));
  const top = Math.max(minTop, rect.top - 8);
  pill.style.left = `${Math.round(left)}px`;
  pill.style.top = `${Math.round(top)}px`;
}

function bindSelectionQuoteEngine() {
  const schedule = () => {
    clearTimeout(quoteDebounceTimer);
    quoteDebounceTimer = setTimeout(updateQuotePillFromSelection, 90);
  };
  document.addEventListener("mouseup", schedule);
  document.addEventListener("selectionchange", schedule);
}

function appendToComposerDraft(snippet) {
  if (!state.activeDetail) return;
  const sid = state.activeDetail.id;
  const prev = state.draftBySession.get(sid) || "";
  const sep = prev && !prev.endsWith("\n") ? "\n\n" : "";
  const next = `${prev}${sep}${snippet}`;
  state.draftBySession.set(sid, next);
  const input = document.getElementById("composer-input");
  if (input) {
    input.value = next;
    autoResizeComposer(input);
    input.focus();
    input.selectionStart = input.selectionEnd = next.length;
  }
  patchComposerSendButton();
}

function renderBatchBarMarkup() {
  if (!state.batchMode) return "";
  const cnt = state.selectedBatchIds.size;
  const cntText = (UI_COPY.session.batchSelectedCount || "{count} selected").replace("{count}", String(cnt));
  return `
    <div class="batch-action-bar" id="batch-bar-region">
      <div class="batch-bar-head">
        <span>${esc(cntText)}</span>
      </div>
      <div class="batch-bar-actions">
        <button type="button" class="btn btn-compact" data-action="batch-select-all">${esc(UI_COPY.session.batchSelectAll || "Select visible")}</button>
        <button type="button" class="btn btn-compact" data-action="batch-clear" ${cnt === 0 ? "disabled" : ""}>${esc(UI_COPY.session.batchClearSel || "Clear")}</button>
        <button type="button" class="btn btn-compact" data-action="batch-copy-links" ${cnt === 0 ? "disabled" : ""}>${esc(UI_COPY.session.batchCopyLinks || "Copy Links")}</button>
        <button type="button" class="btn btn-compact" data-action="batch-copy-summary" ${cnt === 0 ? "disabled" : ""}>${esc(UI_COPY.session.batchCopySummary || "Copy Summary")}</button>
        <button type="button" class="btn btn-danger btn-compact" data-action="batch-hide" ${cnt === 0 ? "disabled" : ""}>${esc(UI_COPY.session.batchHide || "Hide")}</button>
      </div>
    </div>
  `;
}

function tryPatchSessionListInPlace(listEl, nextHtml) {
  if (!listEl || state.editingSessionId) return false;
  if (listEl.dataset.sessionView && listEl.dataset.sessionView !== state.sessionView) return false;
  const curItems = Array.from(listEl.querySelectorAll(".session-item[data-session-key]"));
  if (curItems.length === 0) return false;

  const tpl = document.createElement("template");
  tpl.innerHTML = nextHtml;
  const nextRoot = tpl.content;
  const nextItems = Array.from(nextRoot.querySelectorAll(".session-item[data-session-key]"));
  if (curItems.length !== nextItems.length) return false;

  for (let i = 0; i < curItems.length; i += 1) {
    if (curItems[i].dataset.sessionKey !== nextItems[i].dataset.sessionKey) {
      return false;
    }
    if (curItems[i].classList.contains("is-editing") !== nextItems[i].classList.contains("is-editing")) {
      return false;
    }
  }

  const curSections = Array.from(listEl.querySelectorAll(".project-section[data-project-section-key]"));
  const nextSections = Array.from(nextRoot.querySelectorAll(".project-section[data-project-section-key]"));
  if (curSections.length !== nextSections.length) return false;
  for (let i = 0; i < curSections.length; i += 1) {
    if (
      curSections[i].dataset.projectSectionKey !== nextSections[i].dataset.projectSectionKey ||
      curSections[i].classList.contains("is-open") !== nextSections[i].classList.contains("is-open")
    ) {
      return false;
    }
  }

  const curHasSentinel = Boolean(listEl.querySelector("#session-list-sentinel"));
  const nextHasSentinel = Boolean(nextRoot.querySelector("#session-list-sentinel"));
  if (curHasSentinel !== nextHasSentinel) return false;

  for (let i = 0; i < curSections.length; i += 1) {
    const cs = curSections[i];
    const ns = nextSections[i];
    const cCnt = cs.querySelector(".project-section-count");
    const nCnt = ns.querySelector(".project-section-count");
    if (cCnt && nCnt && cCnt.textContent !== nCnt.textContent) {
      cCnt.textContent = nCnt.textContent;
    }
    const cDot = cs.querySelector(".project-running-dot");
    const nDot = ns.querySelector(".project-running-dot");
    const toggleBtn = cs.querySelector(".project-section-toggle");
    if (nDot && !cDot && toggleBtn && cCnt) {
      toggleBtn.insertBefore(nDot.cloneNode(true), cCnt);
    } else if (!nDot && cDot) {
      cDot.remove();
    }
    const cMore = cs.querySelector(".session-more-btn");
    const nMore = ns.querySelector(".session-more-btn");
    if (cMore && nMore) {
      if (cMore.textContent !== nMore.textContent) cMore.textContent = nMore.textContent;
      cMore.disabled = nMore.disabled;
    } else if (Boolean(cMore) !== Boolean(nMore)) {
      return false;
    }
  }

  for (let i = 0; i < curItems.length; i += 1) {
    const cur = curItems[i];
    const nxt = nextItems[i];
    if (cur.className !== nxt.className) {
      cur.className = nxt.className;
    }
    const curPill = cur.querySelector(".status-pill");
    const nxtPill = nxt.querySelector(".status-pill");
    if (curPill && nxtPill) {
      if (curPill.className !== nxtPill.className) curPill.className = nxtPill.className;
      if (curPill.innerHTML !== nxtPill.innerHTML) curPill.innerHTML = nxtPill.innerHTML;
    }
    const curTitle = cur.querySelector(".session-title");
    const nxtTitle = nxt.querySelector(".session-title");
    if (curTitle && nxtTitle) {
      if (curTitle.textContent !== nxtTitle.textContent) curTitle.textContent = nxtTitle.textContent;
      const ft = nxtTitle.dataset.fullTitle || "";
      if (curTitle.dataset.fullTitle !== ft) curTitle.dataset.fullTitle = ft;
    }
    const curPrev = cur.querySelector(".session-preview");
    const nxtPrev = nxt.querySelector(".session-preview");
    if (curPrev && nxtPrev) {
      if (curPrev.textContent !== nxtPrev.textContent) curPrev.textContent = nxtPrev.textContent;
    } else if (!curPrev && nxtPrev) {
      const metaRow = cur.querySelector(".session-meta-row");
      cur.insertBefore(nxtPrev.cloneNode(true), metaRow || null);
    } else if (curPrev && !nxtPrev) {
      curPrev.remove();
    }
    const curTime = cur.querySelector(".session-time");
    const nxtTime = nxt.querySelector(".session-time");
    if (curTime && nxtTime && curTime.textContent !== nxtTime.textContent) {
      curTime.textContent = nxtTime.textContent;
    }
    const curMetaLeft = cur.querySelector(".session-meta-left");
    const nxtMetaLeft = nxt.querySelector(".session-meta-left");
    if (curMetaLeft && nxtMetaLeft && curMetaLeft.innerHTML !== nxtMetaLeft.innerHTML) {
      curMetaLeft.innerHTML = nxtMetaLeft.innerHTML;
    }
  }
  return true;
}

function patchSessionListOnly({ force = false } = {}) {
  if (!force && isLeftListRefreshFrozen()) {
    state.pendingListPatch = true;
    return;
  }
  state.pendingListPatch = false;
  const listEl = document.getElementById("session-list-region");
  const countEl = document.getElementById("session-count-region");
  if (listEl) {
    const nextHtml = renderSessionListMarkup();
    const nextSig = hashTextFnv1a(nextHtml);
    if (listEl.dataset.listSig !== nextSig) {
      const patchedInPlace = !force && tryPatchSessionListInPlace(listEl, nextHtml);
      if (!patchedInPlace) {
        const prevTop = isElementLaidOut(listEl) ? listEl.scrollTop : state.sessionListScrollTop;
        listEl.innerHTML = nextHtml;
        listEl.scrollTop = prevTop;
        bindSessionListSentinelObserver(listEl);
      }
      listEl.dataset.listSig = nextSig;
      listEl.dataset.sessionView = state.sessionView;
    }
  }
  if (countEl) {
    const nextCount = getSessionCountLabel();
    if (countEl.textContent !== nextCount) countEl.textContent = nextCount;
  }
  const batchEl = document.getElementById("batch-bar-region");
  if (batchEl && state.batchMode) {
    batchEl.outerHTML = renderBatchBarMarkup();
  }
}

function hasActiveSelectionInside(el) {
  if (!el) return false;
  try {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const range = sel.getRangeAt(0);
    return el.contains(range.commonAncestorContainer);
  } catch {
    return false;
  }
}

function htmlToElement(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = String(html || "").trim();
  return tpl.content.firstElementChild;
}

function patchProseChildrenIncremental(curProse, nextProse) {
  const curKids = Array.from(curProse.children);
  const nextKids = Array.from(nextProse.children);
  const minLen = Math.min(curKids.length, nextKids.length);
  for (let i = 0; i < minLen; i += 1) {
    if (curKids[i].outerHTML !== nextKids[i].outerHTML) {
      curKids[i].replaceWith(nextKids[i].cloneNode(true));
    }
  }
  for (let i = minLen; i < nextKids.length; i += 1) {
    curProse.appendChild(nextKids[i].cloneNode(true));
  }
  for (let i = curKids.length - 1; i >= nextKids.length; i -= 1) {
    curKids[i].remove();
  }
}

function patchStepContainerChildren(curContainer, nextContainer) {
  const curByKey = new Map();
  for (const child of Array.from(curContainer.children)) {
    const sk = child.dataset?.stepKey || "";
    if (sk) curByKey.set(sk, child);
  }
  const nextChildren = Array.from(nextContainer.children);
  const keepKeys = new Set(nextChildren.map((c) => c.dataset?.stepKey || "").filter(Boolean));
  for (const child of Array.from(curContainer.children)) {
    const sk = child.dataset?.stepKey || "";
    if (!sk || !keepKeys.has(sk)) {
      child.remove();
    }
  }
  for (let i = 0; i < nextChildren.length; i += 1) {
    const nextStepEl = nextChildren[i];
    const sk = nextStepEl.dataset?.stepKey || "";
    const curStepEl = sk ? curByKey.get(sk) : null;
    if (!curStepEl) {
      const refNode = curContainer.children[i] || null;
      curContainer.insertBefore(nextStepEl, refNode);
    } else if (curStepEl.outerHTML !== nextStepEl.outerHTML && !hasActiveSelectionInside(curStepEl)) {
      curStepEl.replaceWith(nextStepEl);
    }
  }
}

function patchProcessGroupInPlace(existingEl, detailId, item, idx) {
  const nextEl = htmlToElement(renderProcessGroupMarkup(detailId, item, idx));
  if (!nextEl) return;
  existingEl.className = nextEl.className;
  existingEl.dataset.settled = nextEl.dataset.settled || "0";
  existingEl.dataset.groupKey = nextEl.dataset.groupKey || "";

  const curHead = existingEl.querySelector(":scope > .process-header");
  const nextHead = nextEl.querySelector(":scope > .process-header");
  if (curHead && nextHead && curHead.outerHTML !== nextHead.outerHTML) {
    curHead.replaceWith(nextHead);
  }

  const nextStrip = nextEl.querySelector(":scope > .process-collab-strip");
  const curStrip = existingEl.querySelector(":scope > .process-collab-strip");
  if (!nextStrip) {
    if (curStrip) curStrip.remove();
  } else if (!curStrip) {
    const headNow = existingEl.querySelector(":scope > .process-header");
    if (headNow) headNow.insertAdjacentElement("afterend", nextStrip);
    else existingEl.prepend(nextStrip);
  } else {
    patchStepContainerChildren(curStrip, nextStrip);
  }

  const nextSteps = nextEl.querySelector(":scope > .process-steps");
  const curSteps = existingEl.querySelector(":scope > .process-steps");
  if (!nextSteps) {
    if (curSteps) curSteps.remove();
    return;
  }
  if (!curSteps) {
    existingEl.appendChild(nextSteps);
    return;
  }

  patchStepContainerChildren(curSteps, nextSteps);
}

function syncTimelineAskCard(inner, detail) {
  if (!inner) return;
  const curCard = inner.querySelector(":scope > .ask-question-card");
  const nextHtml = buildAskCardMarkupForDetail(detail);
  if (!nextHtml) {
    if (curCard) curCard.remove();
    return;
  }
  const nextCard = htmlToElement(nextHtml);
  if (!nextCard) {
    if (curCard) curCard.remove();
    return;
  }
  if (curCard) {
    if (curCard.outerHTML !== nextCard.outerHTML) {
      curCard.replaceWith(nextCard);
    }
    return;
  }
  const runningBar = inner.querySelector(":scope > .timeline-running-bar");
  inner.insertBefore(nextCard, runningBar || null);
}

function syncTimelineErrorBar(inner, detail) {
  if (!inner) return false;
  const curBar = inner.querySelector(":scope > .timeline-error-bar");
  const html = renderTimelineErrorBarMarkup(detail);
  if (!html) {
    if (curBar) {
      curBar.remove();
      return true;
    }
    return false;
  }
  const nextEl = htmlToElement(html);
  if (!nextEl) return false;
  if (curBar) {
    if (curBar.dataset.errSig !== nextEl.dataset.errSig) {
      curBar.replaceWith(nextEl);
      return true;
    }
    return false;
  }
  const runningBar = inner.querySelector(":scope > .timeline-running-bar");
  inner.insertBefore(nextEl, runningBar || null);
  return true;
}

function syncTimelineRunningBar(inner, detail) {
  if (!inner) return false;
  const curBar = inner.querySelector(":scope > .timeline-running-bar");
  const info = resolveRunningPhaseInfo(detail, { UI_COPY, localizeToolMeta });
  if (!info) {
    if (curBar) {
      curBar.remove();
      return true;
    }
    return false;
  }
  if (!curBar) {
    inner.insertAdjacentHTML("beforeend", renderTimelineRunningBarMarkup(detail, { UI_COPY, localizeToolMeta }));
    return true;
  }
  const toolDisplay = info.toolDisplayName || info.toolName;
  if (
    curBar.dataset.phase !== info.phase ||
    (curBar.dataset.tool || "") !== info.toolName ||
    (curBar.dataset.toolDisplay || "") !== toolDisplay ||
    curBar.querySelector(".timeline-running-label")?.textContent !== info.label
  ) {
    curBar.dataset.phase = info.phase;
    curBar.dataset.tool = info.toolName;
    curBar.dataset.toolDisplay = toolDisplay;
    const labelEl = curBar.querySelector(".timeline-running-label");
    if (labelEl) {
      labelEl.textContent = info.label;
    }
    const toolEl = curBar.querySelector(".timeline-running-tool");
    if (toolDisplay) {
      if (toolEl) {
        toolEl.textContent = toolDisplay;
        toolEl.title = info.toolDescription || info.toolName;
      } else {
        const span = document.createElement("span");
        span.className = "timeline-running-tool";
        span.textContent = toolDisplay;
        span.title = info.toolDescription || info.toolName;
        curBar.appendChild(span);
      }
    } else if (toolEl) {
      toolEl.remove();
    }
    return true;
  }
  return false;
}

function patchTimelineIncremental(timelineEl, detail, { forceTimeline = false, preserveScroll = false } = {}) {
  const items = Array.isArray(detail?.timeline) ? detail.timeline : [];
  const inner = timelineEl.querySelector(".timeline-inner");
  const lockedByDrawer = Boolean(
    isOverlayDrawerActive() && state.drawerTimelineLock && state.drawerTimelineLock.sessionId === detail?.id
  );
  if (
    (forceTimeline && !preserveScroll) ||
    !inner ||
    inner.dataset.sessionId !== detail.id ||
    items.length === 0
  ) {
    const wasSticky = state.stickyBottom;
    const preAnchor = lockedByDrawer
      ? state.drawerTimelineLock
      : !wasSticky && inner && inner.dataset.sessionId === detail.id && isElementLaidOut(timelineEl)
      ? captureTimelineReadingAnchor(timelineEl, { stickyBottom: false, includeAnchor: true, rejectHidden: true })
      : !wasSticky
      ? getSessionReadingAnchor(detail.id)
      : null;
    timelineEl.innerHTML = renderTimelineMarkup(detail);
    timelineEl.dataset.renderedSig = computeTimelineSignature(detail);
    timelineEl.dataset.turnsSig = computeTurnsSignature(detail);
    observeTimelineResize(timelineEl);
    if (lockedByDrawer) {
      restoreTimelineToSnapshot(timelineEl, state.drawerTimelineLock, { forceAnchor: true });
    } else if (wasSticky) {
      scheduleStickyBottomSettle({ persist: false, smooth: false, settleDelayMs: 140 });
    } else if (preAnchor) {
      restoreTimelineReadingPosition(timelineEl, preAnchor);
      markProgrammaticTimelineScroll(timelineEl, { targetTop: timelineEl.scrollTop, durationMs: 120, mode: "instant" });
      if (typeof timelineEl.__setLastTop === "function") timelineEl.__setLastTop(timelineEl.scrollTop);
    }
    updateScrollBottomPill();
    return;
  }

  const shouldFollow = Boolean(state.stickyBottom);
  const prevTurnsSigBefore = timelineEl.dataset.turnsSig || "";
  const prePatchAnchor = lockedByDrawer
    ? state.drawerTimelineLock
    : !shouldFollow && isElementLaidOut(timelineEl)
    ? captureTimelineReadingAnchor(timelineEl, { stickyBottom: false, includeAnchor: true, rejectHidden: true })
    : !shouldFollow
    ? getSessionReadingAnchor(detail.id)
    : null;

  patchTimelineHistoryBar();
  inner.dataset.oldestSeq = String(detail.oldestSeq ?? 1);

  const existingBySeq = new Map();
  const validSeqs = new Set(items.map((it) => String(it?.seq ?? "")).filter(Boolean));
  for (const child of Array.from(inner.children)) {
    if (
      !child.dataset ||
      child.id === "timeline-history-bar" ||
      child.classList.contains("timeline-running-bar") ||
      child.classList.contains("timeline-error-bar") ||
      child.classList.contains("ask-question-card")
    ) {
      continue;
    }
    const seq = child.dataset.turnSeq || "";
    if (!seq || !validSeqs.has(seq)) {
      child.remove();
    } else {
      existingBySeq.set(seq, child);
    }
  }

  const matchesItemKind = (el, kind) => {
    if (!el) return false;
    if (kind === "handoff_divider") return el.classList.contains("handoff-divider-row");
    if (kind === "user") return el.classList.contains("turn-user");
    if (kind === "assistant") return el.classList.contains("turn-assistant");
    if (kind === "process_group" || kind === "tool_group") return el.classList.contains("process-group");
    return true;
  };

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (!item) continue;
    const seqStr = String(item.seq ?? "");
    let existingEl = seqStr ? existingBySeq.get(seqStr) : null;
    const anchorEl =
      inner.querySelector(":scope > .ask-question-card") ||
      inner.querySelector(":scope > .timeline-error-bar") ||
      inner.querySelector(":scope > .timeline-running-bar");

    if (existingEl && !matchesItemKind(existingEl, item.kind)) {
      const created = htmlToElement(renderSingleTimelineItemMarkup(detail.id, item, idx));
      if (created) {
        existingEl.replaceWith(created);
        if (seqStr) existingBySeq.set(seqStr, created);
      } else {
        existingEl.remove();
        if (seqStr) existingBySeq.delete(seqStr);
      }
      continue;
    }

    if (!existingEl) {
      const created = htmlToElement(renderSingleTimelineItemMarkup(detail.id, item, idx));
      if (created) {
        let insertBeforeEl = anchorEl || null;
        for (let nextIdx = idx + 1; nextIdx < items.length; nextIdx += 1) {
          const nextSeq = String(items[nextIdx]?.seq ?? "");
          const nextNode = nextSeq ? existingBySeq.get(nextSeq) : null;
          if (nextNode && nextNode.parentNode === inner) {
            insertBeforeEl = nextNode;
            break;
          }
        }
        inner.insertBefore(created, insertBeforeEl);
        if (seqStr) existingBySeq.set(seqStr, created);
      }
      continue;
    }

    if (item.kind === "assistant") {
      if (hasActiveSelectionInside(existingEl)) {
        pendingSelectionDeltaDetail = detail;
        continue;
      }
      const isStreamingTail = Boolean(
        detail.status === "running" && !item.isStageReply && idx === items.length - 1
      );
      existingEl.classList.toggle("is-streaming", isStreamingTail);
      existingEl.classList.toggle("is-stage", Boolean(item.isStageReply));

      const nextMdHtml = renderTurnMarkdownCached(detail.id, item);
      const nextSig = String(hashTextFnv1a(nextMdHtml));
      if (existingEl.dataset.mdSig !== nextSig) {
        const scratch = document.createElement("div");
        scratch.innerHTML = nextMdHtml;
        const nextProse = scratch.querySelector(".md-prose");
        const curProse = existingEl.querySelector(".md-prose");
        if (curProse && nextProse) {
          patchProseChildrenIncremental(curProse, nextProse);
        } else {
          const nextArt = htmlToElement(renderSingleTimelineItemMarkup(detail.id, item, idx));
          if (nextArt) existingEl.replaceWith(nextArt);
        }
        const copyBtn = existingEl.querySelector('.turn-foot [data-action="copy-raw"]');
        if (copyBtn) copyBtn.dataset.copy = String(item.text || "");
        existingEl.dataset.mdSig = nextSig;
      }
    } else if (item.kind === "process_group" || item.kind === "tool_group") {
      patchProcessGroupInPlace(existingEl, detail.id, item, idx);
    } else if (item.kind === "user") {
      const desiredOptStatus = String(item._optimisticStatus || "");
      const optStateChanged =
        existingEl.classList.contains("is-optimistic") !== Boolean(item._optimistic) ||
        (existingEl.dataset.optStatus || "") !== desiredOptStatus;
      const nextText = stripLeadingHandoffShortcutUi(item.text).text || String(item.text || "");
      const nextCollapsible = shouldCollapseUserMessage(nextText);
      const nextKey = getUserMessageCollapseKey(detail.id, item, idx);
      if (optStateChanged) {
        const prevKey = existingEl.querySelector(".turn-user-bubble")?.dataset?.userMsgKey || "";
        if (prevKey && prevKey !== nextKey && state.expandedUserMessages.has(prevKey)) {
          state.expandedUserMessages.add(nextKey);
        }
        const nextArt = htmlToElement(renderSingleTimelineItemMarkup(detail.id, item, idx));
        if (nextArt) {
          existingEl.replaceWith(nextArt);
          if (seqStr) existingBySeq.set(seqStr, nextArt);
        }
      } else if (!hasActiveSelectionInside(existingEl)) {
        const bubble = existingEl.querySelector(".turn-user-bubble");
        const bodyEl = bubble?.querySelector(".turn-user-body");
        const curText = bodyEl ? bodyEl.textContent : bubble?.textContent;
        const curCollapsible = Boolean(bubble?.classList.contains("is-collapsible"));
        const curKey = bubble?.dataset?.userMsgKey || "";
        const nextExpanded = nextCollapsible && state.expandedUserMessages.has(nextKey);
        const curExpanded = Boolean(bubble?.classList.contains("is-expanded"));
        if (
          !bubble ||
          curText !== nextText ||
          curCollapsible !== nextCollapsible ||
          (nextCollapsible && curKey !== nextKey)
        ) {
          const nextArt = htmlToElement(renderSingleTimelineItemMarkup(detail.id, item, idx));
          if (nextArt) {
            existingEl.replaceWith(nextArt);
            if (seqStr) existingBySeq.set(seqStr, nextArt);
          }
        } else if (nextCollapsible && curExpanded !== nextExpanded) {
          bubble.classList.toggle("is-collapsed", !nextExpanded);
          bubble.classList.toggle("is-expanded", nextExpanded);
          bubble.dataset.collapsed = nextExpanded ? "false" : "true";
          const toggleBtn = bubble.querySelector('[data-action="toggle-user-msg"]');
          if (toggleBtn) {
            toggleBtn.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
            toggleBtn.innerHTML = `<span>${esc(
              nextExpanded
                ? UI_COPY.session.collapseUserMessage || "Show less"
                : UI_COPY.session.expandUserMessage || "Show more"
            )}</span>${nextExpanded ? ICONS.chevronUp : ICONS.chevronDown}`;
          }
        }
      }
    }
  }

  syncTimelineAskCard(inner, detail);
  syncTimelineErrorBar(inner, detail);
  syncTimelineRunningBar(inner, detail);
  hydrateLocalMarkdownImages(timelineEl);
  observeTimelineResize(timelineEl);

  const nextTurnsSigAfter = computeTurnsSignature(detail);
  timelineEl.dataset.renderedSig = computeTimelineSignature(detail);
  timelineEl.dataset.turnsSig = nextTurnsSigAfter;

  if (lockedByDrawer) {
    restoreTimelineToSnapshot(timelineEl, state.drawerTimelineLock, { forceAnchor: true });
  } else if (preserveScroll) {
    updateScrollBottomPill();
  } else if (shouldFollow) {
    state.stickyBottom = true;
    scheduleStickyBottomSettle({ persist: false, smooth: false, settleDelayMs: 120 });
  } else {
    if (prevTurnsSigBefore && prevTurnsSigBefore !== nextTurnsSigAfter) {
      state.hasUnreadBelow = true;
    }
    if (prePatchAnchor) {
      restoreTimelineReadingPosition(timelineEl, prePatchAnchor);
      markProgrammaticTimelineScroll(timelineEl, { targetTop: timelineEl.scrollTop, durationMs: 120, mode: "instant" });
      if (typeof timelineEl.__setLastTop === "function") timelineEl.__setLastTop(timelineEl.scrollTop);
    }
    updateScrollBottomPill();
  }
}

if (typeof document !== "undefined" && !document.documentElement.dataset.selDeltaBound) {
  document.documentElement.dataset.selDeltaBound = "1";
  document.addEventListener("selectionchange", () => {
    if (!pendingSelectionDeltaDetail) return;
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed) {
      const tl = document.getElementById("timeline-region");
      const detail = state.activeDetail;
      pendingSelectionDeltaDetail = null;
      if (tl && detail && tl.querySelector(".timeline-inner")?.dataset.sessionId === detail.id) {
        patchTimelineIncremental(tl, detail);
      }
    }
  });
}

function patchRegionHtmlIfChanged(el, nextHtml) {
  if (!el) return;
  const sig = hashTextFnv1a(nextHtml);
  if (el.dataset.patchSig === sig) return;
  el.innerHTML = nextHtml;
  el.dataset.patchSig = sig;
}

function patchLiveRegions({ timelineChanged = false, forceTimeline = false, preserveScroll = false, forceList = false } = {}) {
  patchSessionListOnly({ force: forceList });
  if (!state.openCombo || state.openCombo === "skills") {
    patchRegionHtmlIfChanged(document.getElementById("filter-combos-region"), renderFilterCombosMarkup());
  }

  const timelineEl = document.getElementById("timeline-region");
  const headerEl = document.getElementById("detail-header-region");
  if (timelineEl && state.activeDetail) {
    const nextSig = computeTimelineSignature(state.activeDetail);
    const nextTurnsSig = computeTurnsSignature(state.activeDetail);
    const prevRenderedSig = timelineEl.dataset.renderedSig || "";
    const prevTurnsSig = timelineEl.dataset.turnsSig || "";
    const hasStaleSkeleton = Boolean(
      timelineEl.querySelector(".skel-timeline") && state.showDetailSkeleton !== state.activeDetail.id
    );
    if (hasStaleSkeleton) {
      patchTimelineIncremental(timelineEl, state.activeDetail, { forceTimeline: true });
    } else if (!forceTimeline && !timelineChanged && prevTurnsSig === nextTurnsSig && prevRenderedSig !== nextSig) {
      timelineEl.dataset.renderedSig = nextSig;
      const inner = timelineEl.querySelector(".timeline-inner");
      if (inner) {
        syncTimelineAskCard(inner, state.activeDetail);
        const errMut = syncTimelineErrorBar(inner, state.activeDetail);
        const runMut = syncTimelineRunningBar(inner, state.activeDetail);
        if (errMut || runMut) {
          if (state.stickyBottom && !isOverlayDrawerActive() && !state.drawerTimelineLock) {
            scheduleStickyBottomSettle({ persist: false, smooth: false, settleDelayMs: 80 });
          } else if (!state.stickyBottom && !isOverlayDrawerActive()) {
            state.hasUnreadBelow = true;
            updateScrollBottomPill();
          }
        }
      } else if (state.activeDetail.status === "running" || state.activeDetail.status === "waiting" || state.activeDetail.status === "error" || prevRenderedSig !== nextSig) {
        patchTimelineIncremental(timelineEl, state.activeDetail, { forceTimeline: true });
      }
    } else if (forceTimeline || timelineChanged || prevRenderedSig !== nextSig) {
      patchTimelineIncremental(timelineEl, state.activeDetail, { forceTimeline, preserveScroll });
    }
  }
  if (state.activeDetail) {
    patchRegionHtmlIfChanged(document.getElementById("permission-region"), renderPermissionBannerMarkup(state.activeDetail));
    patchRingWrapOnly();
    patchRegionHtmlIfChanged(document.getElementById("composer-queue-region"), renderQueueBannerMarkup(state.activeDetail));
    const modeHasDraft = Boolean(String(state.draftBySession.get(state.activeDetail?.id) || "").trim());
    patchRegionHtmlIfChanged(
      document.getElementById("composer-mode-region"),
      modeHasDraft ? renderComposerModeHintMarkup(state.activeDetail) : ""
    );
    patchRegionHtmlIfChanged(document.getElementById("composer-secret-region"), renderComposerSecretBannerMarkup(state.activeDetail));
  }
  const modelBtnEl = document.querySelector('#composer-form [data-combo="composer-model"]');
  if (modelBtnEl && state.activeDetail && state.openCombo !== "composer-model") {
    const nextSelectorHtml = renderComposerModelSelectorsMarkup(state.activeDetail);
    const nextModelSig = hashTextFnv1a(nextSelectorHtml);
    if (modelBtnEl.dataset.patchSig !== nextModelSig) {
      const tmpModel = document.createElement("div");
      tmpModel.innerHTML = nextSelectorHtml;
      const nextModelBtn = tmpModel.querySelector('[data-combo="composer-model"]');
      if (nextModelBtn) {
        nextModelBtn.dataset.patchSig = nextModelSig;
        modelBtnEl.outerHTML = nextModelBtn.outerHTML;
      }
    }
  }
  if (state.activeDetail) {
    const composerRegion = document.getElementById("composer-region");
    if (composerRegion && !composerRegion.classList.contains("room-composer-wrap")) {
      const expectedMode = !state.capabilities?.agents
        ? "agents-disabled"
        : !state.activeDetail.canReply
        ? "readonly"
        : "editable";
      const mountedMode =
        composerRegion.dataset.composerMode ||
        (composerRegion.querySelector("#composer-form") ? "editable" : "readonly");
      if (mountedMode !== expectedMode) {
        const nextComposer = renderSessionComposerState(state.activeDetail);
        composerRegion.innerHTML = nextComposer.html;
        composerRegion.dataset.composerMode = nextComposer.mode;
      }
    }
  }
  if (state.activeDetail?.canReply && state.capabilities?.agents && !state.sending) {
    const inp = document.getElementById("composer-input");
    if (inp) {
      const nextPh = resolveComposerPlaceholder(state.activeDetail);
      if (inp.placeholder !== nextPh) inp.placeholder = nextPh;
    }
    patchComposerSendButton();
  } else if (state.activeDetail && !state.activeDetail.canReply) {
    const roEl = document.querySelector("#composer-region .readonly-bar");
    if (roEl && state.capabilities?.agents) {
      patchRegionHtmlIfChanged(
        roEl,
        `<span>${esc(UI_COPY.session.readOnlyHint)}</span>${renderComposerStopButtonMarkup(state.activeDetail)}`
      );
    }
  }
  if (headerEl && state.activeDetail) {
    const nextHeaderSig = computeDetailHeaderSignature(state.activeDetail);
    if (headerEl.dataset.headerSig !== nextHeaderSig) {
      headerEl.innerHTML = renderDetailHeaderInnerMarkup(state.activeDetail);
      headerEl.dataset.headerSig = nextHeaderSig;
      if (state.rttPopoverOpen) positionRttPopover();
    } else {
      patchNetworkStatusPill();
    }
  }
}

function patchShellRegionsAfterSWR({ syncHeaderMeta = true, timelineChanged = false, forceList = false } = {}) {
  const shell = document.getElementById("cockpit-shell");
  if (!shell) {
    render({ skipHistorySync: true });
    return;
  }
  if (syncHeaderMeta) {
    const brandGroup = shell.querySelector(".topbar .brand-group");
    if (brandGroup) {
      const rawHost = String(state.serverName || "").trim();
      let serverEl = brandGroup.querySelector(".server-name");
      if (rawHost) {
        const stripped = rawHost.replace(/^LocalMCP\s*\(([^)]+)\)$/i, "$1").trim() || rawHost;
        const tip = state.deviceId ? `${rawHost} (${state.deviceId})` : rawHost;
        if (!serverEl) {
          serverEl = document.createElement("span");
          serverEl.className = "server-name";
          brandGroup.appendChild(serverEl);
        }
        serverEl.dataset.tip = tip;
        const textVal = `· ${stripped}`;
        if (serverEl.textContent !== textVal) serverEl.textContent = textVal;
      } else if (serverEl) {
        serverEl.remove();
      }
    }
    const actionsEl = shell.querySelector(".topbar .topbar-actions");
    if (actionsEl) {
      const existingCreateBtn = actionsEl.querySelector(".desktop-only-create-btn");
      if (state.capabilities?.agents && !existingCreateBtn) {
        const createBtn = document.createElement("button");
        createBtn.type = "button";
        createBtn.className = "btn btn-gold desktop-only-create-btn";
        createBtn.dataset.action = "open-create";
        createBtn.innerHTML = `${ICONS.plus}<span class="btn-label-desktop">${esc(UI_COPY.nav.newSession)}</span><span class="mobile-only-btn">${esc(UI_COPY.nav.newSessionShort)}</span>`;
        const quickWrap = actionsEl.querySelector(".mobile-quick-add-wrap");
        if (quickWrap) actionsEl.insertBefore(createBtn, quickWrap);
        else actionsEl.prepend(createBtn);
      } else if (!state.capabilities?.agents && existingCreateBtn) {
        existingCreateBtn.remove();
      }
    }
    const scopeSlot = document.getElementById("room-scope-slot");
    if (scopeSlot) {
      scopeSlot.innerHTML = renderRoomScopeBarMarkup({
        scope: state.listScope,
        roomCount: state.rooms.length,
        copy: roomCopy(),
        icons: ICONS,
      });
    }
    patchDeviceSwitcherOnly();
    patchMobileBottomNavOnly();
  }
  const detailPane = document.getElementById("detail-pane-region");
  if (detailPane) {
    const curTimelineSessionId = detailPane.querySelector(".timeline-inner")?.dataset.sessionId || "";
    const needDetailReplace =
      (state.activeDetail && curTimelineSessionId !== state.activeDetail.id) ||
      (state.activeRoomDetail && !detailPane.querySelector("[data-room-timeline]"));
    if (needDetailReplace) {
      patchDetailPaneOnly({ skipHistorySync: true });
    }
  }
  patchLiveRegions({ timelineChanged, forceList });
}

function renderCreateModelFieldsMarkup() {
  const eng = state.createEngine || "";
  if (!eng) return "";
  const cs = resolveCreateModelState(eng);
  const { cat, models, showEffort } = cs;
  const baseDefaultLabel = UI_COPY.session.modelDefault || "Default";
  const defaultModelDisplay = cat?.defaultModel ? modelDisplayLabel(eng, cat.defaultModel) : "";
  const modelLabel = state.createModel
    ? modelDisplayLabel(eng, state.createModel)
    : state.modelsLoading && models.length === 0 && !defaultModelDisplay
    ? UI_COPY.session.modelLoading || "Loading models..."
    : defaultModelDisplay && defaultModelDisplay !== baseDefaultLabel
    ? `${baseDefaultLabel} · ${defaultModelDisplay}`
    : baseDefaultLabel;
  const effLabel = cs.curEffort
    ? effortDisplayLabel(cs.curEffort)
    : cs.catalogDefaultEff
    ? `${effortDisplayLabel("")} · ${effortDisplayLabel(cs.catalogDefaultEff)}`
    : effortDisplayLabel("");

  return `
    <div class="create-model-grid${showEffort ? "" : " is-single"}">
      <div class="field-group">
        <label class="field-label">${esc(UI_COPY.session.modelLabel || "Model")}</label>
        <div class="combo-wrap is-modal-combo" data-combo-root="create-model">
          <button type="button" class="combo-trigger is-modal-trigger${state.openCombo === "create-model" ? " is-open" : ""}" data-action="toggle-combo" data-combo="create-model">
            <span class="combo-trigger-text"><span>${esc(modelLabel)}</span></span>
            <span class="combo-caret">${ICONS.chevronDown}</span>
          </button>
          ${
            state.openCombo === "create-model"
              ? `<div class="combo-popover combo-popover-modal" data-combo-popover="create-model">
                  <div class="create-model-popover-head">
                    <div class="combo-search-wrap">
                      <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(UI_COPY.session.modelSearchPlaceholder || "Search or type model ID...")}" autocomplete="off" />
                    </div>
                    <button type="button" class="btn btn-icon btn-compact create-model-refresh-btn" data-action="refresh-create-models" title="${esc(UI_COPY.session.modelRefresh || "Refresh models")}" aria-label="${esc(UI_COPY.session.modelRefresh || "Refresh models")}" ${state.modelsLoading ? "disabled" : ""}>${ICONS.refresh}</button>
                  </div>
                  <div class="combo-list" id="combo-list-region">${renderComboListMarkup("create-model")}</div>
                </div>`
              : ""
          }
        </div>
      </div>
      ${
        showEffort
          ? `<div class="field-group">
              <label class="field-label">${esc(UI_COPY.session.effortLabel || "Reasoning")}</label>
              <div class="combo-wrap is-modal-combo" data-combo-root="create-effort">
                <button type="button" class="combo-trigger is-modal-trigger${state.openCombo === "create-effort" ? " is-open" : ""}" data-action="toggle-combo" data-combo="create-effort">
                  <span class="combo-trigger-text"><span>${esc(effLabel)}</span></span>
                  <span class="combo-caret">${ICONS.chevronDown}</span>
                </button>
                ${
                  state.openCombo === "create-effort"
                    ? `<div class="combo-popover combo-popover-modal" data-combo-popover="create-effort">
                        <div class="combo-list" id="combo-list-region">${renderComboListMarkup("create-effort")}</div>
                      </div>`
                    : ""
                }
              </div>
            </div>`
          : ""
      }
    </div>
  `;
}

function formatQuotaResetDisplay(rawReset) {
  return formatQuotaResetLocalized(rawReset, UI_COPY);
}

function resolveQuotaBucketFraction(b) {
  if (!b || typeof b !== "object") return null;
  const rawFrac = b.remainingFraction ?? b.remaining_fraction;
  if (rawFrac !== undefined && rawFrac !== null && Number.isFinite(Number(rawFrac))) {
    return Math.max(0, Math.min(1, Number(rawFrac)));
  }
  const rawRemPct = b.remainingPercent ?? b.remainingPct;
  if (rawRemPct !== undefined && rawRemPct !== null && Number.isFinite(Number(rawRemPct))) {
    return Math.max(0, Math.min(1, Number(rawRemPct) / 100));
  }
  const rawUsedPct = b.usedPercent ?? b.usedPct;
  if (rawUsedPct !== undefined && rawUsedPct !== null && Number.isFinite(Number(rawUsedPct))) {
    return Math.max(0, Math.min(1, 1 - Number(rawUsedPct) / 100));
  }
  return null;
}

function renderQuotaBucketBar(label, remainingFraction, resetRaw) {
  const hasVal = remainingFraction !== null && remainingFraction !== undefined && Number.isFinite(Number(remainingFraction));
  const remPct = hasVal ? Math.max(0, Math.min(100, Math.round(Number(remainingFraction) * 100))) : 0;
  const fillCls = !hasVal ? "" : remPct <= 15 ? " is-crit" : remPct <= 35 ? " is-warn" : "";
  const resetStr = formatQuotaResetDisplay(resetRaw);
  const pctLabel = hasVal ? `${remPct}% ${UI_COPY.session.quotaRemaining || "left"}` : "—";
  return `
    <div class="quota-bucket">
      <div class="quota-bucket-meta">
        <span>${esc(label)}${resetStr ? ` · ${esc(UI_COPY.session.quotaResetAt || "Resets")} ${esc(resetStr)}` : ""}</span>
        <span class="quota-bucket-pct">${esc(pctLabel)}</span>
      </div>
      <div class="quota-bar-track"><div class="quota-bar-fill${fillCls}" style="width:${remPct}%"></div></div>
    </div>
  `;
}

function renderQuotaProviderRow(p, s) {
  const isOfficial = p.sourceType === "official";
  const sourceLabel = isOfficial ? s.quotaSourceOfficial || "Official" : s.quotaSourceThirdParty || "3rd-Party";
  const statusLive = p.quotaStatus === "ok" && Boolean(p.quotaText);
  const statusErr = p.quotaStatus === "error";
  const hasBuckets = Array.isArray(p.buckets) && p.buckets.length > 0;
  let statusText = "";
  const liveWord = s.quotaBadgeLive || "LIVE";
  if (statusLive) {
    statusText = hasBuckets
      ? localizePlanType(p.planType, UI_COPY) || liveWord
      : p.quotaText === "Unlimited"
      ? s.quotaUnlimited || "Unlimited"
      : p.quotaText;
  } else if (statusErr) {
    if (p.errorCode === "timeout") {
      statusText = s.quotaProviderProbeTimeout || "Timeout";
    } else if (p.errorCode === "auth_failed" && p.httpStatus) {
      statusText = (s.quotaProviderProbeAuthErr || "Auth failed ({status})").replace("{status}", String(p.httpStatus));
    } else {
      statusText = s.quotaProviderProbeErr || "Probe failed";
    }
  } else {
    statusText = isOfficial
      ? s.quotaProviderSignedInNoQuota || "Signed in · Quota not exposed"
      : s.quotaProviderConfiguredNoQuota || "Configured · Quota not exposed";
  }

  const models = Array.isArray(p.models) ? p.models : [];
  const visibleModels = models.slice(0, 3);
  const extraCount = Math.max(0, (Number(p.modelCount) || models.length) - visibleModels.length);
  const modelsSummary =
    visibleModels.length > 0
      ? `${s.quotaModelsPrefix || "Models"}: ${visibleModels.join(", ")}${extraCount > 0 ? ` (+${extraCount})` : ""}`
      : "";

  const obsParts = [];
  if (p.observedUsage?.totalTokens > 0) {
    obsParts.push(formatTokensCompact(p.observedUsage.totalTokens));
  }
  if (p.observedUsage?.calls > 0) {
    obsParts.push(`${p.observedUsage.calls} ${s.quotaObservedCalls || "calls"}`);
  }
  const obsSummary = obsParts.length > 0 ? `${s.quotaCumulative || "Observed"} ${obsParts.join(" · ")}` : "";

  const metaParts = [p.host || "", modelsSummary, obsSummary].filter(Boolean);
  const providerBuckets =
    Array.isArray(p.buckets) && p.buckets.length > 0
      ? `<div class="quota-provider-buckets">${p.buckets
          .map((b) =>
            renderQuotaBucketBar(
              localizeQuotaBucketLabel(b, UI_COPY),
              resolveQuotaBucketFraction(b),
              b.resetAt || b.resetTime
            )
          )
          .join("")}</div>`
      : "";

  return `
    <div class="quota-provider-item">
      <div class="quota-provider-head">
        <div class="quota-provider-title">
          <span class="quota-source-pill ${isOfficial ? "is-official" : "is-third-party"}">${esc(sourceLabel)}</span>
          <span class="quota-provider-name" title="${esc(p.name || p.id)}">${esc(p.name || p.id)}</span>
          ${p.isDefault ? `<span class="quota-default-pill">${esc(s.quotaDefaultTag || "Default")}</span>` : ""}
        </div>
        <span class="quota-provider-status${statusLive ? " is-live" : statusErr ? " is-err" : ""}">${esc(statusText)}</span>
      </div>
      ${metaParts.length > 0 ? `<div class="quota-provider-meta" title="${esc(metaParts.join(" · "))}">${esc(metaParts.join(" · "))}</div>` : ""}
      ${providerBuckets}
    </div>
  `;
}

function renderQuotaModalMarkup() {
  const s = UI_COPY.session;
  let contentHtml = "";
  if (state.quotaLoading && !state.quotaData) {
    contentHtml = renderRightListSkeletonMarkup(5);
  } else if (state.quotaError && !state.quotaData) {
    contentHtml = `<div class="auth-error">${esc(state.quotaError)}</div>`;
  } else {
    const engines = Array.isArray(state.quotaData?.engines) ? state.quotaData.engines : [];
    const cardsHtml = engines
      .map((item) => {
        const u = item.usageSummary || {};
        const hasQuota = Boolean(item.quotaSupported);
        const liveOk = hasQuota && item.quotaStatus === "ok";
        const allProviders = Array.isArray(item.providers) ? item.providers : [];
        const thirdPartyProviders = allProviders.filter((p) => p.sourceType === "third_party");
        const hasOfficialBuckets = Array.isArray(item.buckets) && item.buckets.length > 0;
        const hasGroups = Array.isArray(item.groups) && item.groups.length > 0;
        const surfaced = !hasOfficialBuckets && !hasGroups ? findSurfacedQuotaProvider(item) : null;
        const surfacedHasBuckets = Boolean(surfaced && Array.isArray(surfaced.buckets) && surfaced.buckets.length > 0);
        const liveWord = s.quotaBadgeLive || "LIVE";
        const officialBalStr =
          item.credits?.balance !== undefined && item.credits?.balance !== null
            ? String(item.credits.balance).trim()
            : "";

        let badgeClass = "";
        let badgeText = s.quotaNotExposed || "Global quota not exposed";
        if (surfacedHasBuckets && surfaced) {
          badgeClass = surfaced.sourceType === "third_party" ? " is-third-party" : " is-live";
          badgeText = surfaced.name ? `${surfaced.name} · ${liveWord}` : liveWord;
        } else if (liveOk) {
          badgeClass = " is-live";
          badgeText = liveWord;
        } else if (surfaced && surfaced.quotaText) {
          badgeClass = surfaced.sourceType === "third_party" ? " is-third-party" : " is-live";
          badgeText = surfaced.name ? `${surfaced.name} · ${liveWord}` : liveWord;
        } else if (item.quotaStatus === "logged_in_unexposed") {
          badgeClass = " is-auth";
          badgeText = s.quotaLoggedInUnexposed || "Signed in · No quota API";
        } else if (item.quotaStatus === "third_party_only") {
          badgeClass = " is-third-party";
          badgeText = (s.quotaThirdPartyBadge || "3rd-Party ({count})").replace(
            "{count}",
            String(thirdPartyProviders.length || allProviders.length)
          );
        } else if (item.quotaStatus === "unauthenticated") {
          badgeClass = " is-unauth";
          badgeText = s.quotaUnauthenticated || "Not signed in";
        } else if (hasQuota) {
          badgeText = s.quotaUnavailable || "Unavailable";
        }

        const localizedPlan = localizePlanType(item.planType || surfaced?.planType || "", UI_COPY);
        const metaLine = [
          localizedPlan ? `${s.quotaPlan || "Plan"}: ${localizedPlan}` : "",
          officialBalStr
            ? /^[¥$€£]/.test(officialBalStr)
              ? `${s.quotaBalance || "Balance"}: ${officialBalStr}`
              : `${s.quotaCredits || "Credits"}: ${officialBalStr}`
            : "",
        ]
          .filter(Boolean)
          .join(" · ");

        let quotaBody = "";
        if (hasGroups) {
          const groupHtml = item.groups
            .map((grp) => {
              const grpTitle = localizeQuotaGroupName(grp.name || grp.label || grp.id || "", UI_COPY);
              const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
              const bars = buckets
                .map((b) =>
                  renderQuotaBucketBar(
                    localizeQuotaBucketLabel(b, UI_COPY),
                    resolveQuotaBucketFraction(b),
                    b.resetAt || b.resetTime
                  )
                )
                .join("");
              return `${grpTitle ? `<div class="quota-group-label">${esc(grpTitle)}</div>` : ""}${bars}`;
            })
            .join("");
          quotaBody = `${metaLine ? `<div class="field-hint">${esc(metaLine)}</div>` : ""}${groupHtml}`;
        } else if (hasOfficialBuckets) {
          quotaBody = `
            ${metaLine ? `<div class="field-hint">${esc(metaLine)}</div>` : ""}
            ${item.buckets
              .map((b) =>
                renderQuotaBucketBar(
                  localizeQuotaBucketLabel(b, UI_COPY),
                  resolveQuotaBucketFraction(b),
                  b.resetAt || b.resetTime
                )
              )
              .join("")}
          `;
        } else if (surfacedHasBuckets && surfaced) {
          quotaBody = `
            ${metaLine ? `<div class="field-hint">${esc(metaLine)}</div>` : ""}
            ${surfaced.buckets
              .map((b) =>
                renderQuotaBucketBar(
                  localizeQuotaBucketLabel(b, UI_COPY),
                  resolveQuotaBucketFraction(b),
                  b.resetAt || b.resetTime
                )
              )
              .join("")}
          `;
        } else if (officialBalStr || surfaced?.quotaText) {
          const balParts = [
            metaLine,
            !officialBalStr && surfaced?.quotaText
              ? `${surfaced.name || s.quotaBalance || "Balance"}: ${surfaced.quotaText === "Unlimited" ? s.quotaUnlimited || "Unlimited" : surfaced.quotaText}`
              : "",
          ]
            .filter(Boolean)
            .join(" · ");
          quotaBody = balParts ? `<div class="field-hint">${esc(balParts)}</div>` : "";
        } else if (item.error) {
          quotaBody = `<div class="field-hint">${esc(item.error)}</div>`;
        }

        const displayProviders = hasOfficialBuckets ? thirdPartyProviders : allProviders;
        const providersHtml =
          displayProviders.length > 0
            ? `
              <div class="quota-provider-section">
                ${
                  hasOfficialBuckets
                    ? `<div class="quota-provider-section-label">${esc(s.quotaProvidersTitle || "Providers")}</div>`
                    : ""
                }
                <div class="quota-provider-list">
                  ${displayProviders.map((p) => renderQuotaProviderRow(p, s)).join("")}
                </div>
              </div>
            `
            : "";

        const ctxUsed = u.latestContextTokens > 0 ? formatTokensCompact(u.latestContextTokens) : "";
        const ctxWin = u.contextWindow > 0 ? ` / ${formatTokensCompact(u.contextWindow)}` : "";
        const obsTok = u.totalTokensObserved > 0 ? formatTokensCompact(u.totalTokensObserved) : "";
        const cleanLatestModel = u.latestModel && !isPlaceholderModelName(u.latestModel) ? u.latestModel : "";

        const hostTagText =
          Array.isArray(item.embeddedHosts) && item.embeddedHosts.length > 0
            ? item.embeddedHosts.map((h) => (typeof h === "string" ? h : h?.hostLabel || "")).filter(Boolean).join(", ")
            : String(item.hostLabel || "").trim();
        const hostTag = hostTagText
          ? `<span class="worktree-pill" title="${esc(hostTagText)}">${esc(hostTagText)}</span>`
          : "";

        return `
          <section class="quota-engine-card">
            <div class="quota-engine-head">
              <span style="display:inline-flex;align-items:center;gap:6px;min-width:0;">
                <span class="quota-engine-name">${esc(engineLabel(item.engine))}</span>
                ${hostTag}
              </span>
              <span class="quota-badge${badgeClass}" title="${esc(badgeText)}">${esc(badgeText)}</span>
            </div>
            ${quotaBody}
            ${providersHtml}
            <div class="quota-usage-kv">
              <span class="quota-usage-k">${esc(s.quotaRecentSessions || "Sessions")}</span>
              <span class="quota-usage-v">${u.sessionCount || 0}</span>
              ${
                cleanLatestModel
                  ? `<span class="quota-usage-k">${esc(s.quotaLatestModel || "Latest Model")}</span><span class="quota-usage-v" title="${esc(cleanLatestModel)}">${esc(modelDisplayLabel(item.engine, cleanLatestModel))}</span>`
                  : ""
              }
              ${
                ctxUsed
                  ? `<span class="quota-usage-k">${esc(s.quotaLatestContext || "Context")}</span><span class="quota-usage-v">${esc(ctxUsed + ctxWin)}</span>`
                  : ""
              }
              ${
                obsTok
                  ? `<span class="quota-usage-k">${esc(s.quotaCumulative || "Observed")}</span><span class="quota-usage-v">${esc(obsTok)}</span>`
                  : ""
              }
            </div>
          </section>
        `;
      })
      .join("");

    contentHtml = `<div class="quota-grid">${cardsHtml}</div>`;
  }

  return `
    <div class="modal-backdrop is-quota-backdrop" data-action="close-modals">
      <div class="modal-card quota-modal-card" data-stop-prop="1">
        <div class="modal-head hg-hatch">
          <div class="modal-head-left">
            <span class="modal-tag">[ ${esc(s.quotaTag || "SYS // QUOTA")} ]</span>
            <h3 class="modal-title">${esc(s.quotaTitle || "Global Engine Quota & Usage")}</h3>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" class="btn btn-compact quota-refresh-btn" data-action="refresh-quota" ${state.quotaLoading ? "disabled" : ""}>
              ${ICONS.refresh}
              <span>${esc(state.quotaLoading ? s.quotaRefreshing || "Refreshing..." : s.quotaRefresh || "Refresh")}</span>
            </button>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
        </div>
        <div class="modal-body">${contentHtml}</div>
      </div>
    </div>
  `;
}

let webPeersLeaseTimer = null;
let webPeersPollTimer = null;

function normalizePeerDevicesPayload(data) {
  const rawSelf = data?.self || null;
  const selfId = String(rawSelf?.deviceId || state.hostDeviceId || state.deviceId || "").trim();
  const rawList = Array.isArray(data?.devices)
    ? data.devices
    : Array.isArray(data?.peers)
    ? data.peers
    : [];
  const list = [];
  if (selfId || rawSelf) {
    list.push({
      deviceId: selfId || "self",
      alias: rawSelf?.alias || rawSelf?.name || rawSelf?.displayName || rawSelf?.hostname || state.serverName || "LocalMCP",
      name: rawSelf?.name || rawSelf?.displayName || "",
      hostname: rawSelf?.hostname || "",
      platform: rawSelf?.platform || "linux",
      online: true,
      status: "online",
      transportMode: "local",
      permission: "full",
      isSelf: true,
    });
  }
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.deviceId || item.hubId || "").trim();
    if (!id || (selfId && id === selfId) || list.some((d) => d.deviceId === id)) continue;
    const isOnline = Boolean(
      item.online ||
        item.status === "online" ||
        item.connected ||
        item.linkState === "connected" ||
        item.linkState === "online"
    );
    const transportMode =
      item.transportMode === "direct" || (item.transportMode !== "relay" && Boolean(item.directLan))
        ? "direct"
        : "relay";
    list.push({
      ...item,
      deviceId: id,
      alias: item.alias || item.name || item.displayName || item.hostname || id,
      platform: item.platform || "linux",
      online: isOnline,
      status: isOnline ? "online" : "reconnecting",
      transportMode,
      permission: item.permission === "readonly" ? "readonly" : "full",
      isSelf: false,
    });
  }
  return {
    selfId,
    rawSelf,
    devices: list,
    isTemporaryTunnel: Boolean(data?.isTemporaryTunnel ?? rawSelf?.isTemporaryTunnel),
  };
}

async function refreshWebPeers({ silent = true, renderAfter = true } = {}) {
  try {
    const res = await unifiedFetch("/api/ui/peers", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    if (!data?.ok) return false;
    const norm = normalizePeerDevicesPayload(data);
    if (norm.selfId) {
      const prevHostId = String(state.hostDeviceId || "").trim();
      const wasOnHost = !state.activeDeviceId || (prevHostId && state.activeDeviceId === prevHostId);
      state.hostDeviceId = norm.selfId;
      if (!state.activeDeviceId || wasOnHost) {
        state.activeDeviceId = norm.selfId;
      }
    }
    state.peersSelf = norm.rawSelf;
    state.peersDevices = norm.devices;
    state.peersLoaded = true;
    state.peersIsTempTunnel = norm.isTemporaryTunnel;

    if (
      state.activeDeviceId &&
      state.hostDeviceId &&
      state.activeDeviceId !== state.hostDeviceId &&
      !norm.devices.some((d) => d.deviceId === state.activeDeviceId)
    ) {
      await switchActiveDevice(state.hostDeviceId);
      return true;
    }

    if (renderAfter && !state.booting) {
      if (state.showPeersModal || state.roomModal === "create-room" || state.roomModal === "add-member") {
        render({ skipHistorySync: true });
      } else {
        patchDeviceSwitcherOnly();
        if (state.mobileTab === "contacts") {
          patchSessionListOnly({ force: true });
        }
      }
    }
    schedulePersistBootSnapshot();
    return true;
  } catch {
    if (!silent) pushToast(wbCopy().peers?.pairError || "Failed to load devices", true);
    return false;
  }
}

async function loadWebPeersMgmtState({ renderAfter = true } = {}) {
  try {
    const res = await unifiedFetch("/api/peers", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data?.ok) return null;
    if (data.isTemporaryTunnel !== undefined) {
      state.peersIsTempTunnel = Boolean(data.isTemporaryTunnel);
    }
    if (data.discovery && typeof data.discovery === "object") {
      state.peersDiscovery = data.discovery;
    }
    if (Array.isArray(data.peers)) {
      const existingById = new Map((state.peersDevices || []).map((d) => [d.deviceId, d]));
      const mergedRemote = data.peers.map((p) => {
        const prev = existingById.get(p.deviceId) || {};
        return {
          ...prev,
          ...p,
          online: Boolean(p.online || prev.online || p.status === "online"),
          status: p.online || prev.online || p.status === "online" ? "online" : "reconnecting",
          transportMode:
            p.transportMode ||
            prev.transportMode ||
            (p.directLan ? "direct" : "relay"),
        };
      });
      const norm = normalizePeerDevicesPayload({
        self: data.self || state.peersSelf,
        devices: mergedRemote,
        isTemporaryTunnel: state.peersIsTempTunnel,
      });
      if (norm.selfId) state.hostDeviceId = norm.selfId;
      state.peersDevices = norm.devices;
      state.peersLoaded = true;
    }
    if (renderAfter && state.showPeersModal) {
      render({ skipHistorySync: true });
    }
    return data;
  } catch {
    return null;
  }
}

async function renewWebPeersDiscoveryLease() {
  if (!state.showPeersModal) return null;
  try {
    const res = await unifiedFetch("/api/peers/discovery/lease", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok && state.showPeersModal) {
      state.peersDiscovery = {
        ...(state.peersDiscovery || {}),
        ...data,
      };
      render({ skipHistorySync: true });
    }
    return data;
  } catch {
    return null;
  }
}

function stopWebPeersDiscoveryLoop({ sendStop = true } = {}) {
  if (webPeersLeaseTimer) {
    clearInterval(webPeersLeaseTimer);
    webPeersLeaseTimer = null;
  }
  if (webPeersPollTimer) {
    clearInterval(webPeersPollTimer);
    webPeersPollTimer = null;
  }
  if (sendStop) {
    state.peersDiscovery = {
      ...(state.peersDiscovery || {}),
      active: false,
      nearby: [],
    };
    try {
      void unifiedFetch("/api/peers/discovery/stop", {
        method: "POST",
        body: JSON.stringify({}),
        keepalive: true,
      });
    } catch {}
  }
}

function openWebPeersModal() {
  state.deviceSelectorOpen = false;
  state.showPeersModal = true;
  state.peersCopiedInvite = false;
  render({ skipHistorySync: true });
  void renewWebPeersDiscoveryLease();
  void loadWebPeersMgmtState({ renderAfter: true });
  if (webPeersLeaseTimer) clearInterval(webPeersLeaseTimer);
  if (webPeersPollTimer) clearInterval(webPeersPollTimer);
  webPeersLeaseTimer = setInterval(() => {
    if (!state.showPeersModal) return;
    void renewWebPeersDiscoveryLease();
  }, 8000);
  webPeersPollTimer = setInterval(() => {
    if (!state.showPeersModal) return;
    void loadWebPeersMgmtState({ renderAfter: true });
  }, 2500);
}

async function copyWebPeerInvite() {
  const pCopy = wbCopy().peers || {};
  if (state.peersCreatingInvite) return;
  state.peersCreatingInvite = true;
  render({ skipHistorySync: true });
  try {
    const res = await unifiedFetch("/api/peers/invite", {
      method: "POST",
      body: JSON.stringify({ permission: state.peersInvitePerm === "readonly" ? "readonly" : "full" }),
    });
    const data = await res.json().catch(() => null);
    const uri = String(data?.uri || data?.pairingCode || data?.shortCode || "").trim();
    if (!res.ok || !data?.ok || !uri) {
      pushToast(data?.error || pCopy.pairError || "Failed", true);
      return;
    }
    await copyPlainText(uri);
    state.peersCopiedInvite = true;
    pushToast(pCopy.copiedInviteBtn || "Copied");
    setTimeout(() => {
      if (state.peersCopiedInvite) {
        state.peersCopiedInvite = false;
        if (state.showPeersModal) render({ skipHistorySync: true });
      }
    }, 1800);
  } finally {
    state.peersCreatingInvite = false;
    if (state.showPeersModal) render({ skipHistorySync: true });
  }
}

async function submitWebPeerJoin() {
  const pCopy = wbCopy().peers || {};
  const inputEl = document.getElementById("web-peer-join-input");
  const raw = String(inputEl instanceof HTMLInputElement ? inputEl.value : state.peersJoinInput || "").trim();
  if (!raw || state.peersJoining) return;
  state.peersJoining = true;
  state.peersJoinInput = raw;
  render({ skipHistorySync: true });
  try {
    const res = await unifiedFetch("/api/peers/join", {
      method: "POST",
      body: JSON.stringify({ uri: raw }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      pushToast(data?.error || pCopy.pairError || "Failed", true);
      return;
    }
    state.peersJoinInput = "";
    const name = data?.peer?.alias || data?.peer?.hostname || data?.peer?.deviceId || "";
    pushToast((pCopy.pairedToast || "Paired {name}").replace("{name}", name));
    await Promise.all([
      refreshWebPeers({ silent: true, renderAfter: false }),
      loadWebPeersMgmtState({ renderAfter: false }),
    ]);
  } finally {
    state.peersJoining = false;
    if (state.showPeersModal) render({ skipHistorySync: true });
  }
}

async function requestWebLanPair(deviceId) {
  const pCopy = wbCopy().peers || {};
  try {
    const res = await unifiedFetch("/api/peers/lan-request", {
      method: "POST",
      body: JSON.stringify({ deviceId }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      pushToast(data?.error || pCopy.pairError || "Failed", true);
      return;
    }
    state.peersRequestedIds.add(deviceId);
    pushToast((pCopy.requestSentToast || "Sent {name}").replace("{name}", deviceId));
    if (state.showPeersModal) render({ skipHistorySync: true });
  } catch (err) {
    pushToast(err?.message || pCopy.pairError || "Failed", true);
  }
}

async function approveWebLanPair(requestId, approve) {
  const pCopy = wbCopy().peers || {};
  try {
    const res = await unifiedFetch("/api/peers/lan-approve", {
      method: "POST",
      body: JSON.stringify({ requestId, approve: Boolean(approve), ...(approve ? {} : { reject: true }) }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      pushToast(data?.error || pCopy.pairError || "Failed", true);
      return;
    }
    const name = data?.peer?.alias || data?.deviceId || "";
    pushToast(
      approve
        ? (pCopy.pairedToast || "Paired {name}").replace("{name}", name)
        : (pCopy.declinedToast || "Declined {name}").replace("{name}", name)
    );
    await Promise.all([
      refreshWebPeers({ silent: true, renderAfter: false }),
      loadWebPeersMgmtState({ renderAfter: false }),
    ]);
    if (state.showPeersModal) render({ skipHistorySync: true });
  } catch (err) {
    pushToast(err?.message || pCopy.pairError || "Failed", true);
  }
}

async function updateWebPeer(deviceId, patch) {
  const pCopy = wbCopy().peers || {};
  try {
    const res = await unifiedFetch(`/api/peers/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch || {}),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      pushToast(data?.error || pCopy.pairError || "Failed", true);
      return;
    }
    const name = data?.peer?.alias || deviceId;
    pushToast((pCopy.updatedToast || "Updated {name}").replace("{name}", name));
    await Promise.all([
      refreshWebPeers({ silent: true, renderAfter: false }),
      loadWebPeersMgmtState({ renderAfter: false }),
    ]);
    if (state.showPeersModal) render({ skipHistorySync: true });
    else patchDeviceSwitcherOnly();
  } catch (err) {
    pushToast(err?.message || pCopy.pairError || "Failed", true);
  }
}

async function commitWebPeerRename() {
  const devId = state.peersEditingId;
  if (!devId) return;
  const inputEl = document.getElementById("web-peer-alias-input");
  const clean = String(inputEl instanceof HTMLInputElement ? inputEl.value : state.peersEditingAlias || "").trim();
  state.peersEditingId = "";
  state.peersEditingAlias = "";
  if (clean) {
    await updateWebPeer(devId, { alias: clean });
  } else if (state.showPeersModal) {
    render({ skipHistorySync: true });
  }
}

async function removeWebPeer(deviceId) {
  const pCopy = wbCopy().peers || {};
  try {
    const res = await unifiedFetch(`/api/peers/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      pushToast(data?.error || pCopy.pairError || "Failed", true);
      return;
    }
    pushToast((pCopy.removedToast || "Removed {name}").replace("{name}", deviceId));
    await Promise.all([
      refreshWebPeers({ silent: true, renderAfter: false }),
      loadWebPeersMgmtState({ renderAfter: false }),
    ]);
    if (state.activeDeviceId === deviceId && state.hostDeviceId) {
      await switchActiveDevice(state.hostDeviceId);
      return;
    }
    if (state.showPeersModal) render({ skipHistorySync: true });
    else render({ skipHistorySync: true });
  } catch (err) {
    pushToast(err?.message || pCopy.pairError || "Failed", true);
  }
}

async function probeDirectNativeDeviceSwitch(deviceId) {
  const bridge = getMobileBridge();
  if (!bridge || typeof bridge.listDevicesJson !== "function" || typeof bridge.selectDevice !== "function") {
    return false;
  }
  const cleanId = String(deviceId || "").trim();
  if (!cleanId) return false;
  let savedList = [];
  try {
    savedList = JSON.parse(String(bridge.listDevicesJson() || "[]")) || [];
  } catch {
    savedList = [];
  }
  const saved = Array.isArray(savedList) ? savedList.find((d) => String(d?.deviceId || "").trim() === cleanId) : null;
  if (!saved) return false;
  const savedToken = String(saved.token || saved.peerToken || "").trim();
  if (!savedToken) return false;

  const candidates = [];
  const pushOrigin = (raw) => {
    const norm = String(raw || "").trim().replace(/\/+$/, "");
    if (norm && /^https?:\/\//i.test(norm) && !candidates.includes(norm)) candidates.push(norm);
  };
  for (const lan of Array.isArray(saved.lanCandidates) ? saved.lanCandidates : []) pushOrigin(lan);
  pushOrigin(saved.origin);
  pushOrigin(saved.publicUrl);
  if (candidates.length === 0) return false;

  const probeOrigin = async (origin) => {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 900) : null;
    try {
      const res = await fetch(`${origin}/api/ui/session-check`, {
        method: "GET",
        credentials: "omit",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${savedToken}`,
          "X-LocalMCP-Client": "mobile-app",
        },
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => null);
      if (!data?.authenticated) throw new Error("unauthenticated");
      return origin;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  try {
    const bestOrigin = await Promise.any(candidates.map((orig) => probeOrigin(orig)));
    if (!bestOrigin || !bridge.selectDevice(cleanId, bestOrigin)) return false;
    bootedMobileOrigin = bestOrigin;
    return true;
  } catch {
    return false;
  }
}

async function switchActiveDevice(nextDeviceId) {
  const cleanId = String(nextDeviceId || "").trim();
  if (!cleanId) return;
  const curId = String(state.activeDeviceId || state.hostDeviceId || "").trim();
  state.deviceSelectorOpen = false;
  if (state.mobileTab !== "messages") {
    state.mobileTab = "messages";
    state.meSubView = "";
  }
  if (cleanId === curId && (state.sessions.length > 0 || state.activeDeviceError)) {
    render({ skipHistorySync: true });
    return;
  }

  const targetMeta = (state.peersDevices || []).find((d) => d.deviceId === cleanId);
  const currentNativeOrigin = getMobileApiBaseUrl();
  if (
    isEmbeddedAndroidShell() &&
    cleanId !== state.hostDeviceId &&
    (!targetMeta || targetMeta.isSelf !== true)
  ) {
    const switchedDirect = await probeDirectNativeDeviceSwitch(cleanId);
    if (switchedDirect && getMobileApiBaseUrl() !== currentNativeOrigin) {
      await resetWorkbenchForNativeOriginSwitch(cleanId);
      const pCopy = wbCopy().peers || {};
      pushToast((pCopy.switchedToast || "Switched to {name}").replace("{name}", state.serverName || cleanId));
      return;
    }
  }

  stopLiveTransport();
  abortOlderLoad();
  cockpitBootSeq += 1;
  listLoadSeq += 1;
  detailLoadSeq += 1;
  detailCache.clear();
  markdownHtmlCache.clear();
  wkDisposeMedia(state.openFile);

  state.activeDeviceId = cleanId;
  state.deviceId = cleanId;
  state.activeDeviceError = null;
  state.activePeerPermission = "";
  state.selectedId = "";
  state.activeDetail = null;
  state.activeRoomId = "";
  state.activeRoomDetail = null;
  state.rooms = [];
  state.botTemplates = [];
  state.pendingQuestions = [];
  state.pendingQuestionCount = 0;
  state.pendingRoute = null;
  state.mobileDetailOpen = false;
  state.enteredDetailFromList = false;
  state.sessions = [];
  state.projects = [];
  state.engines = [];
  state.skills = [];
  state.skillsLoaded = false;
  state.quotaData = null;
  state.engineFilters = [];
  state.projectFilters = [];
  syncLegacyFilterMirrors();
  state.pagedSessions.clear();
  state.anchoredProjectOrder = [];
  state.filesProjectKey = "";
  state.filesCwd = "";
  state.filesSub = "";
  state.filesEntries = [];
  state.filesEntriesCwd = "";
  state.filesEntriesSub = "";
  state.openFile = null;
  state.openFileHighlight = null;
  state.fileEditing = false;
  state.fileDraft = "";
  state.diffCwd = "";
  state.diffData = null;
  state.diffError = "";
  state.shells = [];
  state.activeShellId = "";
  state.shellChunksById.clear();
  state.shellSeqById.clear();
  state.shellCompletions = null;
  state.createCwd = "";
  state.createEngine = "";
  const targetSnap = readBootSnapshotSync(getSafeLocalStorage(), {
    activeDeviceId: cleanId,
    hostDeviceId: state.hostDeviceId,
  });
  const targetSnapHit = targetSnap ? applyBootSnapshotToState(targetSnap, { routeDeviceId: cleanId }) : false;
  state.listLoading = !targetSnapHit;

  if (targetMeta && !targetSnapHit) {
    state.serverName = targetMeta.alias || targetMeta.name || targetMeta.hostname || cleanId;
  }
  const nextPath = `/remote/chat/${encodeURIComponent(cleanId)}`;
  try {
    window.history?.replaceState?.({ lmcpList: true }, "", `${nextPath}${window.location.search || ""}`);
  } catch {}
  render({ skipHistorySync: true });

  const pCopy = wbCopy().peers || {};
  if (targetMeta) {
    pushToast((pCopy.switchedToast || "Switched to {name}").replace("{name}", state.serverName || targetMeta.alias || targetMeta.name || cleanId));
  }

  const loaded = await loadCockpitData({ initial: true, targetId: state.selectedId });
  state.listLoading = false;
  if (loaded) {
    patchShellRegionsAfterSWR({ syncHeaderMeta: true, timelineChanged: Boolean(state.activeDetail), forceList: true });
    schedulePersistBootSnapshot({ immediate: true });
  } else {
    patchDeviceSwitcherOnly();
    patchSessionListOnly({ force: true });
    patchLoadingBarsOnly();
  }
  if (!isRemoteDeviceSelected() || (!state.activeDeviceError && targetMeta?.online !== false)) {
    startLiveTransport();
  }
  if (state.rightPanelOpen) {
    void syncRightPanelForSession({ force: true, reloadFiles: true });
  }
}

function getPeerLinkLabel(dev, pCopy) {
  if (!dev || dev.isSelf || dev.transportMode === "local") return pCopy.linkLocal || "Local";
  if (dev.transportMode === "direct" || dev.directLan) return pCopy.linkDirect || "Direct";
  return pCopy.linkRelay || "Relay";
}

function renderDeviceSwitcherMarkup() {
  const multi = hasMultiDeviceSwitcher() || isRemoteDeviceSelected();
  if (!multi && !state.deviceSelectorOpen) return "";
  const pCopy = wbCopy().peers || {};
  const rawDevices = state.peersDevices || [];
  const devices =
    rawDevices.length > 0
      ? rawDevices
      : [{ deviceId: state.deviceId || "local", alias: state.serverName || "LocalMCP", isSelf: true, online: true }];
  const activeDev = getActiveDeviceRecord() || devices[0];
  const activeName = activeDev?.alias || activeDev?.name || activeDev?.hostname || activeDev?.deviceId || state.serverName || "";
  const activeOnline = Boolean(activeDev?.isSelf || activeDev?.online || activeDev?.status === "online");
  const activeLinkLabel = getPeerLinkLabel(activeDev, pCopy);

  return `
    <div class="device-switcher-wrap" data-combo-root="device-switcher">
      <button
        type="button"
        id="device-switcher-trigger"
        class="device-switcher-trigger${state.deviceSelectorOpen ? " is-open" : ""}"
        data-action="toggle-device-switcher"
        aria-label="${esc(pCopy.switcherAriaLabel || "Switch active device")}"
        aria-expanded="${state.deviceSelectorOpen ? "true" : "false"}"
        aria-haspopup="listbox"
      >
        <span class="device-switcher-left">
          <span class="status-dot ${activeOnline ? "is-online" : "is-reconnecting"}" aria-hidden="true"></span>
          <span class="device-switcher-name" title="${esc(activeName)}">${esc(activeName)}</span>
        </span>
        <span class="device-switcher-right">
          <span class="device-link-tag">${esc(activeLinkLabel)}</span>
          <span class="device-switcher-caret">${ICONS.chevronDown}</span>
        </span>
      </button>
      ${
        state.deviceSelectorOpen
          ? `<div class="device-switcher-popover" id="device-switcher-popover" role="listbox" aria-label="${esc(pCopy.switcherAriaLabel || "Switch active device")}">
              <div class="device-switcher-list">
                ${devices
                  .map((dev) => {
                    const isActive = activeDev?.deviceId === dev.deviceId;
                    const devName = dev.alias || dev.name || dev.hostname || dev.deviceId;
                    const isOnline = Boolean(dev.isSelf || dev.online || dev.status === "online");
                    const linkLbl = getPeerLinkLabel(dev, pCopy);
                    const rttMs = !dev.isSelf && isOnline && typeof dev.rttMs === "number" && Number.isFinite(dev.rttMs) ? dev.rttMs : null;
                    return `
                      <button
                        type="button"
                        role="option"
                        aria-selected="${isActive ? "true" : "false"}"
                        class="device-switcher-option${isActive ? " is-active" : ""}"
                        data-action="select-peer-device"
                        data-device-id="${esc(dev.deviceId)}"
                      >
                        <span class="device-switcher-opt-main">
                          <span class="status-dot ${isOnline ? "is-online" : "is-reconnecting"}" aria-hidden="true"></span>
                          <span class="device-switcher-name" title="${esc(devName)}">${esc(devName)}</span>
                        </span>
                        <span class="device-switcher-opt-meta">
                          ${
                            !isOnline
                              ? `<span class="device-switcher-status-txt">${esc(pCopy.statusReconnecting || "Waiting")}</span>`
                              : rttMs !== null
                              ? `<span class="device-switcher-rtt">${esc(`${rttMs} ms`)}</span>`
                              : !dev.isSelf
                              ? `<span class="device-switcher-status-txt">${esc(pCopy.statusOnline || "Online")}</span>`
                              : ""
                          }
                          <span class="device-link-tag">${esc(linkLbl)}</span>
                          ${!dev.isSelf && dev.permission === "readonly" ? `<span class="device-link-tag">${esc(pCopy.readonlyTag || "Read-only")}</span>` : ""}
                        </span>
                      </button>
                    `;
                  })
                  .join("")}
              </div>
              <div class="device-switcher-footer">
                <button type="button" id="device-switcher-add-btn" class="device-switcher-add-btn" data-action="open-peers-modal">
                  ${ICONS.plus}
                  <span>${esc(pCopy.addDeviceBtn || "Add Device")}</span>
                </button>
              </div>
            </div>`
          : ""
      }
    </div>
  `;
}

function patchDeviceSwitcherOnly() {
  const slot = document.getElementById("device-switcher-slot");
  if (slot) slot.innerHTML = renderDeviceSwitcherMarkup();
  const bannerSlot = document.getElementById("peer-status-banner-slot");
  if (bannerSlot) bannerSlot.innerHTML = renderActivePeerBannerMarkup();
}

function renderActivePeerBannerMarkup() {
  if (!isRemoteDeviceSelected()) return "";
  const dev = getActiveDeviceRecord();
  const pCopy = wbCopy().peers || {};
  const devName = dev?.alias || dev?.name || dev?.hostname || state.activeDeviceId || "";
  const errCode = String(state.activeDeviceError?.code || "");
  if (errCode === "PEER_AUTH_FAILED") {
    return `<div class="peer-status-banner is-reconnecting" role="status">${esc(
      (pCopy.peerAuthFailedBanner || "\"{name}\" rejected hub forwarding credentials; please re-pair on desktop.").replace("{name}", devName)
    )}</div>`;
  }
  if (
    errCode === "PEER_OFFLINE" ||
    errCode === "PEER_RECONNECTING" ||
    errCode === "PEER_NO_ENDPOINT" ||
    errCode === "PEER_NOT_FOUND" ||
    (dev && !dev.isSelf && !dev.online)
  ) {
    return `<div class="peer-status-banner is-reconnecting" role="status">${esc(
      (pCopy.peerOfflineBanner || pCopy.reconnectingBanner || "{name} is waiting to reconnect.").replace("{name}", devName)
    )}</div>`;
  }
  const caps = state.capabilities || {};
  const isReadonly =
    state.activePeerPermission === "readonly" ||
    (!state.activePeerPermission &&
      ((dev && !dev.isSelf && dev.permission === "readonly") ||
        (state.peersLoaded && caps.agents === false && caps.writes === false && caps.shell === false)));
  if (isReadonly) {
    return `<div class="peer-status-banner is-readonly" role="status">${esc(
      pCopy.readonlyBanner || "Read-only access."
    )}</div>`;
  }
  return "";
}

function renderPeersModalMarkup() {
  const pCopy = wbCopy().peers || {};
  const disc = state.peersDiscovery || {};
  const nearbyList = Array.isArray(disc.nearby)
    ? disc.nearby
    : Array.isArray(disc.nearbyPeers)
    ? disc.nearbyPeers
    : [];
  const pendingRequests = Array.isArray(disc.pendingRequests) ? disc.pendingRequests : [];
  const linkedPeers = (state.peersDevices || []).filter((d) => !d.isSelf);
  const pairedIdSet = new Set(linkedPeers.map((d) => d.deviceId));

  return `
    <div class="modal-backdrop" data-action="close-modals">
      <div class="modal-card peer-modal-card" id="web-peer-modal" data-stop-prop="1">
        <div class="modal-head hg-hatch">
          <div class="modal-head-left">
            <span class="modal-tag">[ ${esc(pCopy.modalTag || "01 // PEERS")} ]</span>
            <h3 class="modal-title">${esc(pCopy.modalTitle || "Device Collaboration")}</h3>
          </div>
          <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(pCopy.closeBtn || "Close")}">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          ${pendingRequests
            .map((req) => {
              const name = req.displayName || req.hostname || req.deviceId || "Device";
              return `
                <div class="peer-incoming-bar" data-web-peer-request="${esc(req.requestId)}">
                  <span>${esc((pCopy.incomingRequestText || "{name}").replace("{name}", name))}</span>
                  <div class="peer-device-actions">
                    <button type="button" class="btn btn-compact" data-action="peer-lan-approve" data-request-id="${esc(req.requestId)}" data-approve="0">${esc(pCopy.declineBtn || "Decline")}</button>
                    <button type="button" class="btn btn-gold btn-compact" data-action="peer-lan-approve" data-request-id="${esc(req.requestId)}" data-approve="1">${esc(pCopy.allowBtn || "Allow")}</button>
                  </div>
                </div>
              `;
            })
            .join("")}

          ${
            linkedPeers.length > 0
              ? `<div class="peer-section">
                  <div class="peer-section-head">
                    <span class="peer-section-title">${esc(pCopy.pairedTitle || "Linked Devices")}</span>
                    <span class="device-switcher-status-txt">${linkedPeers.length}</span>
                  </div>
                  ${linkedPeers
                    .map((peer) => {
                      const devId = peer.deviceId;
                      const alias = peer.alias || peer.name || peer.hostname || devId;
                      const isOnline = Boolean(peer.online || peer.status === "online");
                      const linkLbl = getPeerLinkLabel(peer, pCopy);
                      const isEditing = state.peersEditingId === devId;
                      const rttMs = typeof peer.rttMs === "number" && Number.isFinite(peer.rttMs) ? peer.rttMs : null;
                      const lossPct = typeof peer.packetLossPct === "number" && Number.isFinite(peer.packetLossPct) ? peer.packetLossPct : 0;
                      const metaParts = [];
                      if (isOnline) {
                        metaParts.push(linkLbl);
                        if (peer.remoteAddress) metaParts.push(peer.remoteAddress);
                        if (lossPct > 0) metaParts.push(`${lossPct.toFixed(1)}%`);
                      }
                      if (peer.osLabel) metaParts.push(peer.osLabel);
                      if (isEditing) {
                        return `
                          <form id="web-peer-alias-form" class="peer-device-row">
                            <input id="web-peer-alias-input" type="text" class="field-input" style="flex:1 1 160px;" value="${esc(state.peersEditingAlias)}" />
                            <div class="peer-device-actions">
                              <button type="button" class="btn btn-compact" data-action="peer-cancel-rename">${esc(pCopy.cancelBtn || "Cancel")}</button>
                              <button type="submit" class="btn btn-gold btn-compact">${esc(pCopy.saveBtn || "Save")}</button>
                            </div>
                          </form>
                        `;
                      }
                      return `
                        <div class="peer-device-row is-card" data-web-peer-row="${esc(devId)}">
                          <div class="peer-device-top">
                            <div class="peer-device-main">
                              <span class="peer-device-alias" title="${esc(alias)}">${esc(alias)}</span>
                              <button type="button" class="btn btn-icon btn-compact" data-action="peer-start-rename" data-device-id="${esc(devId)}" data-alias="${esc(alias)}" title="${esc(pCopy.editAliasTitle || "Rename")}" aria-label="${esc(pCopy.editAliasTitle || "Rename")}">${ICONS.pencil}</button>
                            </div>
                            <div class="peer-device-actions">
                              <span class="peer-status-inline">
                                <span class="status-dot ${isOnline ? "is-online" : "is-reconnecting"}" aria-hidden="true"></span>
                                ${
                                  isOnline
                                    ? rttMs !== null
                                      ? `<span class="peer-rtt-text">${esc(`${rttMs} ms`)}</span>`
                                      : `<span class="device-switcher-status-txt">${esc(pCopy.statusOnline || "Online")}</span>`
                                    : `<span class="device-switcher-status-txt">${esc(pCopy.statusReconnecting || "Waiting")}</span>`
                                }
                              </span>
                              <div class="peer-perm-seg">
                                <button type="button" class="peer-perm-btn${peer.permission !== "readonly" ? " is-active" : ""}" data-action="peer-set-perm" data-device-id="${esc(devId)}" data-perm="full">${esc(pCopy.permFull || "Full")}</button>
                                <button type="button" class="peer-perm-btn${peer.permission === "readonly" ? " is-active" : ""}" data-action="peer-set-perm" data-device-id="${esc(devId)}" data-perm="readonly">${esc(pCopy.permReadonly || "Read-only")}</button>
                              </div>
                              <button type="button" class="btn btn-icon btn-compact peer-remove-icon-btn" data-action="peer-remove" data-device-id="${esc(devId)}" title="${esc(pCopy.removeBtn || "Remove")}" aria-label="${esc(pCopy.removeBtn || "Remove")}">${ICONS.trash}</button>
                            </div>
                          </div>
                          ${metaParts.length > 0 ? `<div class="peer-device-meta">${esc(metaParts.join(" · "))}</div>` : ""}
                        </div>
                      `;
                    })
                    .join("")}
                </div>`
              : ""
          }

          <div class="peer-section">
            <div class="peer-section-head">
              <span class="peer-section-title">${esc(pCopy.nearbyTitle || "Nearby LAN Devices")}</span>
              <span class="device-switcher-status-txt"><span class="status-dot ${disc.active ? "is-online" : "is-reconnecting"}" style="display:inline-block;margin-right:5px;"></span>${esc(pCopy.nearbyScanning || "Discovering…")}</span>
            </div>
            ${
              nearbyList.length > 0
                ? nearbyList
                    .map((dev) => {
                      const devId = dev.deviceId || dev.hubId;
                      const devName = dev.displayName || dev.hostname || devId;
                      const paired = Boolean(dev.paired || pairedIdSet.has(devId));
                      const sent = state.peersRequestedIds.has(devId);
                      return `
                        <div class="peer-device-row">
                          <div class="peer-device-main">
                            <span class="peer-device-alias" title="${esc(devName)}">${esc(devName)}</span>
                          </div>
                          <button type="button" class="btn btn-compact" data-action="peer-lan-request" data-device-id="${esc(devId)}" ${paired || sent ? "disabled" : ""}>${esc(
                            paired ? pCopy.pairedBadge || "Paired" : sent ? pCopy.requestedBtn || "Requested" : pCopy.requestPairBtn || "Pair"
                          )}</button>
                        </div>
                      `;
                    })
                    .join("")
                : ""
            }
          </div>

          <div class="peer-section">
            <span class="peer-section-title">${esc(pCopy.inviteTitle || "Cross-Network Pairing")}</span>
            <div class="peer-section-head">
              <button type="button" class="btn" id="web-peer-copy-invite-btn" data-action="peer-copy-invite" ${state.peersCreatingInvite ? "disabled" : ""}>
                ${state.peersCopiedInvite ? ICONS.check : ICONS.copy}
                <span>${esc(state.peersCopiedInvite ? pCopy.copiedInviteBtn || "Copied" : pCopy.copyInviteBtn || "Copy Pairing Link")}</span>
              </button>
              <div class="peer-perm-seg">
                <button type="button" class="peer-perm-btn${state.peersInvitePerm !== "readonly" ? " is-active" : ""}" data-action="peer-set-invite-perm" data-perm="full">${esc(pCopy.permFull || "Full Control")}</button>
                <button type="button" class="peer-perm-btn${state.peersInvitePerm === "readonly" ? " is-active" : ""}" data-action="peer-set-invite-perm" data-perm="readonly">${esc(pCopy.permReadonly || "Read-only")}</button>
              </div>
            </div>
            ${state.peersIsTempTunnel ? `<p class="peer-temp-hint" id="web-peer-temp-hint">${esc(pCopy.tempDomainHint || "")}</p>` : ""}
            <form id="web-peer-join-form" class="peer-join-row">
              <input id="web-peer-join-input" type="text" class="field-input" data-protocol-paste-ignore="1" value="${esc(state.peersJoinInput)}" placeholder="${esc(pCopy.joinPlaceholder || "Paste pairing link...")}" />
              <button type="submit" class="btn btn-gold" ${state.peersJoining ? "disabled" : ""}>${esc(state.peersJoining ? pCopy.joiningBtn || "Joining…" : pCopy.joinBtn || "Join")}</button>
            </form>
          </div>
        </div>
      </div>
    </div>
  `;
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    if (state.showPeersModal) {
      stopWebPeersDiscoveryLoop({ sendStop: true });
    }
  });
}

function renderModalsMarkup() {
  if (state.roomModal) {
    return renderRoomModalsMarkup({ state, copy: roomCopy(), wbCopy: wbCopy(), icons: ICONS, engineLabel });
  }
  if (state.showAppInstallModal) {
    const wb = wbCopy();
    const inAppBrowser = isAndroidInAppBrowser();
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card app-install-modal" data-stop-prop="1" role="dialog" aria-modal="true" aria-label="${esc(wb.openInAppInstallTitle || "Install LocalMCP Android")}">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.openInAppInstallTag || "APP // ANDROID")} ]</span>
              <h3 class="modal-title">${esc(wb.openInAppInstallTitle || "Install LocalMCP Android")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(wb.openInAppInstallContinueWeb || "Continue on Web")}">${ICONS.close}</button>
          </div>
          <div class="modal-body app-install-body">
            ${
              inAppBrowser
                ? `<div class="app-install-inapp-hint">${esc(wb.openInAppWechatGuide || "In-app browser detected — tap the top-right menu to open in system browser")}</div>`
                : ""
            }
            <a class="btn btn-gold app-install-download-btn" href="${esc(ANDROID_PREVIEW_APK_URL)}" target="_blank" rel="noopener noreferrer" data-action="download-android-apk">
              ${ICONS.download}
              <span>${esc(wb.openInAppInstallDownloadBtn || "Download Android App (~480 KB)")}</span>
            </a>
            <div class="app-install-secondary-row">
              <button type="button" class="btn" data-action="copy-app-session-url">
                ${ICONS.copy}
                <span>${esc(wb.openInAppInstallCopyBtn || "Copy Session URL")}</span>
              </button>
              <button type="button" class="btn btn-ghost" data-action="close-modals">
                <span>${esc(wb.openInAppInstallContinueWeb || "Continue on Web")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  if (state.showCreateModal) {
    const launchable = state.engines.filter((e) => e.available);
    const allEngineHints = state.engines.filter((e) => e.issue && e.nextStep);
    const selectedEngMeta = state.engines.find((e) => e.engine === state.createEngine);
    const visibleHints =
      launchable.length === 0
        ? allEngineHints
        : selectedEngMeta?.issue && selectedEngMeta?.nextStep
        ? [selectedEngMeta]
        : [];
    const issueLabels = UI_COPY.createModal.issueLabels || {};
    const hintsHtml = visibleHints.length
      ? `
        <div class="field-group">
          <label class="field-label">${esc(UI_COPY.createModal.engineHintsTitle || "Engine Setup Hints")}</label>
          <div class="engine-hint-stack">
            ${visibleHints
              .map(
                (e) => `
                  <div class="engine-hint-card">
                    <div class="engine-hint-head">
                      <strong>${esc(engineLabel(e.engine))}</strong>
                      <span class="status-pill">${esc(issueLabels[e.issue] || e.issue)}</span>
                    </div>
                    <div class="engine-hint-body">${esc(resolveAgentAvailabilityHint(e, UI_COPY))}</div>
                  </div>
                `
              )
              .join("")}
          </div>
        </div>
      `
      : "";

    const projOpts = getCreateProjectOptions();
    const curProjOpt = projOpts.find((p) => p.path === state.createCwd);
    const curProjLabel = curProjOpt ? curProjOpt.name : state.createCwd ? shortPath(state.createCwd) : UI_COPY.createModal.cwdLabel;
    const curProjSub = curProjOpt?.sub || (state.createCwd ? shortPath(state.createCwd) : "");

    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card create-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(UI_COPY.createModal.tag)} ]</span>
              <h3 class="modal-title">${esc(UI_COPY.createModal.title)}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.createModal.cancel)}">${ICONS.close}</button>
          </div>
          <form id="create-session-form" class="modal-form">
            <div class="modal-body">
              ${
                launchable.length === 0
                  ? `<div class="auth-error">${esc(UI_COPY.createModal.noEngineAvailable)}</div>${hintsHtml}`
                  : `
                    <div class="field-group">
                      <label class="field-label">${esc(UI_COPY.createModal.engineLabel)}</label>
                      <div class="combo-wrap is-modal-combo" data-combo-root="create-engine">
                        <button
                          type="button"
                          class="combo-trigger is-modal-trigger${state.openCombo === "create-engine" ? " is-open" : ""}"
                          data-action="toggle-combo"
                          data-combo="create-engine"
                        >
                          <span class="combo-trigger-text">
                            <span>${esc(engineLabel(state.createEngine))}</span>
                            ${selectedEngMeta?.transport ? `<span class="combo-trigger-count">${esc(selectedEngMeta.transport)}</span>` : ""}
                          </span>
                          <span class="combo-caret">${ICONS.chevronDown}</span>
                        </button>
                        ${
                          state.openCombo === "create-engine"
                            ? `<div class="combo-popover combo-popover-modal" data-combo-popover="create-engine">
                                <div class="combo-search-wrap">
                                  <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().selectEnginePlaceholder || "Search engine...")}" autocomplete="off" />
                                </div>
                                <div class="combo-list" id="combo-list-region">${renderComboListMarkup("create-engine")}</div>
                              </div>`
                            : ""
                        }
                      </div>
                    </div>
                    ${hintsHtml}
                    <div class="field-group">
                      <div class="field-label-row">
                        <label class="field-label">${esc(UI_COPY.createModal.cwdLabel)}</label>
                        <button type="button" class="btn btn-ghost btn-compact" data-action="open-project-modal">${esc(UI_COPY.createModal.newProjectBtn || "+ New Project")}</button>
                      </div>
                      <div class="combo-wrap is-modal-combo" data-combo-root="create-project">
                        <button
                          type="button"
                          class="combo-trigger is-modal-trigger${state.openCombo === "create-project" ? " is-open" : ""}"
                          data-action="toggle-combo"
                          data-combo="create-project"
                          title="${esc(state.createCwd || "")}"
                        >
                          <span class="combo-trigger-text">
                            <span>${esc(curProjLabel)}</span>
                            ${curProjSub && curProjSub !== curProjLabel ? `<span class="combo-trigger-path">${esc(curProjSub)}</span>` : ""}
                          </span>
                          <span class="combo-caret">${ICONS.chevronDown}</span>
                        </button>
                        ${
                          state.openCombo === "create-project"
                            ? `<div class="combo-popover combo-popover-modal" data-combo-popover="create-project">
                                <div class="combo-search-wrap">
                                  <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().selectProjectPlaceholder || "Search project or path...")}" autocomplete="off" />
                                </div>
                                <div class="combo-list" id="combo-list-region">${renderComboListMarkup("create-project")}</div>
                              </div>`
                            : ""
                        }
                      </div>
                    </div>
                    ${renderCreateModelFieldsMarkup()}
                    <div class="field-group">
                      <label class="field-label" for="create-prompt">${esc(UI_COPY.createModal.promptLabel)}</label>
                      <textarea
                        id="create-prompt"
                        class="field-textarea"
                        rows="3"
                        required
                        placeholder="${esc(UI_COPY.createModal.promptPlaceholder)}"
                      >${esc(state.createPrompt)}</textarea>
                    </div>
                  `
              }
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(UI_COPY.createModal.cancel)}</button>
              <button type="submit" class="btn btn-gold" ${
                launchable.length === 0 || state.creating ? "disabled" : ""
              }>${esc(state.creating ? UI_COPY.createModal.creating : UI_COPY.createModal.submit)}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (state.showProjectModal) {
    const pm = UI_COPY.projectModal || {};
    const parentCandidates = (state.allowedRoots || []).filter((r) => {
      const clean = String(r || "").replace(/[\\/]+$/, "");
      return clean && !/^[a-zA-Z]:$/.test(clean) && clean !== "/";
    });
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(pm.tag || "NEW // PROJECT")} ]</span>
              <h3 class="modal-title">${esc(pm.title || "Create Project")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(pm.cancel || "Cancel")}">${ICONS.close}</button>
          </div>
          <form id="create-project-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="project-name-input">${esc(pm.nameLabel || "Project Name or Path")}</label>
                <input
                  id="project-name-input"
                  type="text"
                  class="field-input"
                  required
                  value="${esc(state.projectNameInput)}"
                  placeholder="${esc(pm.namePlaceholder || "my-new-app")}"
                />
              </div>
              ${
                parentCandidates.length > 0
                  ? `<div class="field-group">
                      <label class="field-label" for="project-parent-select">${esc(pm.parentLabel || "Parent Directory")}</label>
                      <select id="project-parent-select" class="field-select">
                        <option value="">${esc(pm.autoParentOpt || "Auto-select")}</option>
                        ${parentCandidates
                          .map(
                            (r) =>
                              `<option value="${esc(r)}" ${r === state.projectParentDir ? "selected" : ""}>${esc(r)}</option>`
                          )
                          .join("")}
                      </select>
                    </div>`
                  : ""
              }
              <label class="toggle-filter">
                <input type="checkbox" id="project-git-init" ${state.projectGitInit ? "checked" : ""} />
                <span>${esc(pm.gitInitLabel || "git init")}</span>
              </label>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(pm.cancel || "Cancel")}</button>
              <button type="submit" class="btn btn-gold" ${state.creatingProject ? "disabled" : ""}>${esc(
      state.creatingProject ? pm.creating || "Creating..." : pm.submit || "Create & Sync"
    )}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (state.showQuotaModal) {
    return renderQuotaModalMarkup();
  }

  if (state.showEnvSecretModal) {
    const wb = wbCopy();
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card env-secret-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.envSecretModalTag || "ENV // SECRET")} ]</span>
              <h3 class="modal-title">${esc(wb.envSecretModalTitle || "Save Secret to .env")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(wb.envSecretCancel || "Cancel")}">${ICONS.close}</button>
          </div>
          <form id="env-secret-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="env-secret-key-input">${esc(wb.envSecretKeyLabel || "Variable Name")}</label>
                <input
                  id="env-secret-key-input"
                  type="text"
                  class="field-input env-secret-mono"
                  required
                  autocomplete="off"
                  spellcheck="false"
                  pattern="[A-Za-z_][A-Za-z0-9_]*"
                  value="${esc(state.envSecretKey)}"
                  placeholder="OPENAI_API_KEY"
                />
              </div>
              <div class="field-group">
                <label class="field-label" for="env-secret-value-input">${esc(wb.envSecretValueLabel || "Secret Value")}</label>
                <div class="env-secret-input-wrap">
                  <input
                    id="env-secret-value-input"
                    type="${state.envSecretVisible ? "text" : "password"}"
                    class="field-input env-secret-mono"
                    required
                    autocomplete="new-password"
                    spellcheck="false"
                    value="${esc(state.envSecretValue)}"
                    placeholder="${esc(wb.envSecretValuePlaceholder || "Enter or paste secret value...")}"
                  />
                  <button
                    type="button"
                    class="btn btn-icon btn-compact env-secret-eye-btn"
                    data-action="toggle-env-secret-visibility"
                    aria-label="${esc(state.envSecretVisible ? (wb.envSecretHide || "Hide secret") : (wb.envSecretShow || "Show secret"))}"
                    title="${esc(state.envSecretVisible ? (wb.envSecretHide || "Hide secret") : (wb.envSecretShow || "Show secret"))}"
                  >${state.envSecretVisible ? ICONS.eyeOff : ICONS.eye}</button>
                </div>
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(wb.envSecretCancel || "Cancel")}</button>
              <button type="submit" class="btn btn-gold" ${state.envSecretSaving ? "disabled" : ""}>${esc(
      state.envSecretSaving ? wb.envSecretSaving || "Saving..." : wb.envSecretSubmit || "Save to .env"
    )}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (state.showPermsModal) {
    const caps = state.capabilities || {};
    const rows = [
      ["writes", UI_COPY.permsModal.writes, caps.writes],
      ["shell", UI_COPY.permsModal.shell, caps.shell],
      ["screenshot", UI_COPY.permsModal.screenshot, caps.screenshot],
      ["open", UI_COPY.permsModal.open, caps.open],
      ["gui", UI_COPY.permsModal.gui, caps.gui],
      ["agents", UI_COPY.permsModal.agents, caps.agents],
    ];
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card perms-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(UI_COPY.permsModal.tag)} ]</span>
              <h3 class="modal-title">${esc(UI_COPY.permsModal.title)}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <div>
              <div class="perm-row is-lang-row">
                <span>${esc(UI_COPY.lang.label)}</span>
                ${renderLangSegmented()}
              </div>
              <div class="perm-row is-lang-row">
                <span>${esc(UI_COPY.theme.label)}</span>
                ${renderThemeSegmented()}
              </div>
              ${rows
                .map(([key, label, on]) => {
                  const desc = localizePermDescription(key, UI_COPY);
                  return `
                    <div class="perm-row" title="${esc(desc || label)}">
                      <div class="perm-row-info">
                        <span class="perm-row-label">${esc(label)}</span>
                        ${desc ? `<span class="perm-row-desc">${esc(desc)}</span>` : ""}
                      </div>
                      <span class="perm-state ${on ? "is-on" : "is-off"}">${esc(
                    on ? UI_COPY.permsModal.enabled : UI_COPY.permsModal.disabled
                  )}</span>
                    </div>
                  `;
                })
                .join("")}
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-action="close-modals">${esc(UI_COPY.permsModal.close)}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (state.filesDeleteModal) {
    const wb = wbCopy();
    const modal = state.filesDeleteModal;
    const items = modal.items || [];
    const hasDir = items.some((it) => it.kind === "dir");
    const shown = items.slice(0, 8);
    const remain = Math.max(0, items.length - shown.length);
    const hintText =
      items.length === 1
        ? wb.filesDeleteOneHint || "Permanently delete this item:"
        : (wb.filesDeleteManyHint || "Permanently delete {count} selected items:").replace("{count}", String(items.length));
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.filesDeleteModalTag || "FILES // DELETE")} ]</span>
              <h3 class="modal-title">${esc(wb.filesDeleteModalTitle || "Confirm Delete")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(wb.filesCancel || "Cancel")}" ${modal.deleting ? "disabled" : ""}>${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <div class="field-hint">${esc(hintText)}</div>
            <div class="wb-delete-list">
              ${shown
                .map(
                  (it) => `
                    <div class="wb-delete-item" title="${esc(it.relPath || it.path)}">
                      <span style="color:${it.kind === "dir" ? "var(--gold)" : "var(--muted)"};display:inline-flex;flex-shrink:0;">${it.kind === "dir" ? ICONS.folder : ICONS.fileRead}</span>
                      <span class="wb-delete-item-path">${esc(it.relPath || it.name)}${it.kind === "dir" ? "/" : ""}</span>
                    </div>
                  `
                )
                .join("")}
              ${
                remain > 0
                  ? `<div class="wb-delete-item"><span class="field-hint">${esc((wb.filesDeleteMoreCount || "+{count} more...").replace("{count}", String(remain)))}</span></div>`
                  : ""
              }
            </div>
            ${hasDir ? `<div class="wb-delete-warn">${esc(wb.filesDeleteDirWarn || "Includes folder(s); all nested contents will be permanently removed.")}</div>` : ""}
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-action="close-modals" ${modal.deleting ? "disabled" : ""}>${esc(wb.filesCancel || "Cancel")}</button>
            <button type="button" class="btn btn-danger" data-action="files-confirm-delete" ${modal.deleting ? "disabled" : ""}>${esc(
      modal.deleting ? wb.filesDeleting || "Deleting..." : wb.filesDelete || "Delete"
    )}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (state.lightboxImage) {
    const wb = wbCopy();
    const img = state.lightboxImage;
    return `
      <div class="modal-backdrop is-lightbox-backdrop" data-action="close-modals">
        <div class="modal-card lightbox-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.lightboxTag || "MEDIA // PREVIEW")} ]</span>
              <h3 class="modal-title">${esc(img.alt || wb.lightboxTitle || "Image Preview")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body lightbox-modal-body">
            <img class="lightbox-img" src="${esc(img.src)}" alt="${esc(img.alt || "")}" />
          </div>
        </div>
      </div>
    `;
  }

  if (state.showPeersModal) {
    return renderPeersModalMarkup();
  }

  if (state.shareModal) {
    const sh = UI_COPY.share || {};
    const sm = state.shareModal;
    const active = sm.activeShare || null;
    const fmtSize = (b) => {
      const n = Number(b || 0);
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    };
    const fmtExp = (iso) => {
      if (!iso) return sh.metaNeverExpires || "No expiration";
      try {
        return String(sh.metaExpires || "Expires {time}").replace(
          "{time}",
          new Date(iso).toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
        );
      } catch {
        return iso;
      }
    };
    const ttlChoices = [
      { key: "3d", label: sh.ttl3d || "3 Days" },
      { key: "7d", label: sh.ttl7d || "7 Days" },
      { key: "30d", label: sh.ttl30d || "30 Days" },
      { key: "never", label: sh.ttlNever || "Never" },
    ];
    const exportHref = active
      ? resolveApiUrl(toActiveDeviceUiUrl(`/api/ui/shares/export?shareId=${encodeURIComponent(active.shareId)}`))
      : resolveApiUrl(toActiveDeviceUiUrl(`/api/ui/shares/export?sessionId=${encodeURIComponent(sm.sessionId)}`));

    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card share-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(sh.modalKicker || "SYS // SHARE")} ]</span>
              <h3 class="modal-title">${esc(sh.modalTitle || "Public Read-Only Share")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(sh.closeBtn || "Close")}" ${sm.busy ? "disabled" : ""}>${ICONS.close}</button>
          </div>
          <div class="modal-body share-modal-body">
            ${
              sm.loading
                ? `<div class="share-modal-loading"><span class="status-dot" style="background:var(--gold)"></span><span>${esc(UI_COPY.session?.loadingDetail || "Loading...")}</span></div>`
                : !sm.enabled
                  ? `<div class="share-disabled-banner">${esc(sh.disabledHint || "Public sharing is disabled in desktop settings")}</div>`
                  : `
                    ${
                      active
                        ? `
                          <div class="share-active-box">
                            <div class="share-active-head">
                              <span class="share-active-label">${esc(sh.linkLabel || "Public Read-Only Link")}</span>
                              <span class="share-active-pill">${esc(sh.activeBadge || "ACTIVE")}</span>
                            </div>
                            <div class="share-link-row">
                              <input type="text" class="share-link-input" readonly value="${esc(active.url || "")}" />
                              <button type="button" class="btn btn-gold btn-compact" data-action="share-copy-link">${ICONS.copy}<span>${esc(sh.copyLinkBtn || "Copy")}</span></button>
                              <a class="btn btn-icon btn-compact" href="${esc(active.url || "#")}" target="_blank" rel="noopener noreferrer" title="${esc(sh.openLinkBtn || "Preview")}" aria-label="${esc(sh.openLinkBtn || "Preview")}">${ICONS.externalLink}</a>
                            </div>
                            <div class="share-meta-chips">
                              <span>${esc(String(sh.metaArtifacts || "{n} artifacts").replace("{n}", String(active.artifactCount || 0)))}</span>
                              <span>${esc(String(sh.metaSnapshotSize || "Snapshot {size} / 10 MB").replace("{size}", fmtSize(active.snapshotArtifactBytes || 0)))}</span>
                              <span>${esc(fmtExp(active.expiresAt))}</span>
                            </div>
                          </div>
                        `
                        : ""
                    }
                    <div class="share-form-row">
                      <span class="share-form-label">${esc(sh.modeLabel || "Sync Mode")}</span>
                      <div class="share-seg-group">
                        <button type="button" class="share-seg-btn${sm.mode === "snapshot" ? " is-active" : ""}" data-action="share-set-mode" data-mode="snapshot" ${sm.busy ? "disabled" : ""}>${esc(sh.modeSnapshot || "Snapshot")}</button>
                        <button type="button" class="share-seg-btn${sm.mode === "live" ? " is-active" : ""}" data-action="share-set-mode" data-mode="live" ${sm.busy ? "disabled" : ""}>${esc(sh.modeLive || "Live Sync")}</button>
                      </div>
                    </div>
                    <div class="share-form-row">
                      <span class="share-form-label">${esc(sh.ttlLabel || "Expiration")}</span>
                      <div class="share-seg-group share-seg-4">
                        ${ttlChoices
                          .map(
                            (opt) =>
                              `<button type="button" class="share-seg-btn${sm.ttlKey === opt.key ? " is-active" : ""}" data-action="share-set-ttl" data-ttl="${esc(opt.key)}" ${sm.busy ? "disabled" : ""}>${esc(opt.label)}</button>`
                          )
                          .join("")}
                      </div>
                    </div>
                    <label class="share-check-row">
                      <input type="checkbox" id="share-allow-download" ${sm.allowDownload ? "checked" : ""} ${sm.busy ? "disabled" : ""} />
                      <span>${esc(sh.allowDownloadLabel || "Allow Artifact Downloads")}</span>
                    </label>
                  `
            }
          </div>
          <div class="modal-foot share-modal-foot">
            <a class="btn btn-compact" href="${esc(exportHref)}" download>${ICONS.download}<span>${esc(sh.exportHtmlBtn || "Export Offline HTML")}</span></a>
            <div class="share-modal-foot-right">
              ${
                sm.enabled && active
                  ? `
                    <button type="button" class="btn btn-danger btn-compact" data-action="share-revoke" ${sm.busy ? "disabled" : ""}>${ICONS.trash}<span>${esc(sh.revokeBtn || "Revoke")}</span></button>
                    <button type="button" class="btn btn-gold btn-compact" data-action="share-refresh" ${sm.busy ? "disabled" : ""}>${ICONS.refresh}<span>${esc(sm.busy ? sh.updatingBtn || "Updating..." : sh.updateSnapshotBtn || "Update Snapshot")}</span></button>
                  `
                  : sm.enabled
                    ? `<button type="button" class="btn btn-gold btn-compact" data-action="share-create" ${sm.busy || sm.loading ? "disabled" : ""}>${ICONS.share}<span>${esc(sm.busy ? sh.creatingBtn || "Creating..." : sh.createBtn || "Create Share Link")}</span></button>`
                    : `<button type="button" class="btn btn-compact" data-action="close-modals">${esc(sh.closeBtn || "Close")}</button>`
              }
            </div>
          </div>
        </div>
      </div>
    `;
  }

  return "";
}

function renderToasts() {
  let stack = document.getElementById("toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "toast-stack";
    stack.className = "toast-stack";
    document.body.appendChild(stack);
  }
  const items = [];
  if (state.uiUpdatePending) {
    const uCopy = UI_COPY.uiUpdate || {};
    const text = state.uiUpdateAutoReloading
      ? (uCopy.autoReloading || "UI updated, refreshing")
      : (uCopy.ready || "UI update ready");
    const btnLabel = uCopy.reloadNow || "Refresh now";
    items.push(
      `<div class="toast-item is-update" role="status" aria-live="polite"><span class="toast-dot"></span><span class="toast-msg">${esc(text)}</span><button type="button" class="toast-action-btn" data-action="reload-ui-version">${esc(btnLabel)}</button></div>`
    );
  }
  const maxRegular = Math.max(0, MAX_TOAST_COUNT - (state.uiUpdatePending ? 1 : 0));
  const visibleToasts = state.toasts.slice(-maxRegular);
  for (const t of visibleToasts) {
    items.push(
      `<button type="button" class="toast-item${t.isError ? " is-error" : ""}${t.leaving ? " is-leaving" : ""}" data-action="dismiss-toast" data-toast-id="${esc(t.id)}" role="${t.isError ? "alert" : "status"}" aria-live="${t.isError ? "assertive" : "polite"}"><span class="toast-dot" aria-hidden="true"></span><span class="toast-msg">${esc(t.message)}</span><span class="toast-close" aria-hidden="true">${ICONS.close}</span></button>`
    );
  }
  stack.innerHTML = items.join("");
}

function renderTopbarMorePopoverMarkup() {
  if (!state.mobileTopMenuOpen) return "";
  const wb = wbCopy();
  return `<div class="combo-popover topbar-more-popover" role="menu">
    ${
      isAndroidExternalBrowser()
        ? `<a class="topbar-more-item" href="${esc(buildOpenInAppLaunchUrl(window.location.href))}" data-action="open-in-app">
            <span class="topbar-more-item-main">${ICONS.smartphone}<span>${esc(wb.openInAppContinue || wb.openInApp || "Continue in App")}</span></span>
          </a>
          <button type="button" class="topbar-more-item" data-action="toggle-prefer-native-app">
            <span class="topbar-more-item-main">${ICONS.target}<span>${esc(wb.openInAppAutoLabel || "Auto-open App")}</span></span>
            <span class="topbar-more-item-meta">${esc(preferNativeAppState ? wb.openInAppAutoOn || "On" : wb.openInAppAutoOff || "Off")}</span>
          </button>
          <div class="topbar-more-divider"></div>`
        : ""
    }
    <button type="button" class="topbar-more-item" data-action="open-quota">
      <span class="topbar-more-item-main">${ICONS.gauge}<span>${esc(UI_COPY.session.quotaBtn || "Quota")}</span></span>
    </button>
    <button type="button" class="topbar-more-item" data-action="open-perms">
      <span class="topbar-more-item-main">${ICONS.shield}<span>${esc(UI_COPY.nav.permissions)}</span></span>
    </button>
    ${
      isEmbeddedAndroidShell()
        ? `<button type="button" class="topbar-more-item" data-action="open-mobile-connect">
            <span class="topbar-more-item-main">${ICONS.laptop}<span>${esc(wb.peers?.manageBtn || "Devices")}</span></span>
          </button>
          <div id="topbar-more-update-slot">${renderMobileMoreUpdateItemsMarkup()}</div>`
        : ""
    }
    ${renderThemeToggleButton({ variant: "menu" })}
    <div class="topbar-more-divider"></div>
    ${renderMobileMoreNetCardMarkup()}
    ${
      state.connectionMode !== "local"
        ? `<div class="topbar-more-divider"></div>
          <button type="button" class="topbar-more-item is-danger" data-action="logout">
            <span class="topbar-more-item-main">${ICONS.logout}<span>${esc(UI_COPY.auth.logout)}</span></span>
          </button>`
        : ""
    }
  </div>`;
}

function patchTopbarMenuOnly({ skipHistorySync = false } = {}) {
  const wrap = document.querySelector('[data-combo-root="topbar-more"]');
  if (!wrap) return false;
  for (const el of wrap.querySelectorAll(".topbar-more-popover")) el.remove();
  const btn = wrap.querySelector('[data-action="toggle-topbar-menu"]');
  if (btn) {
    btn.classList.toggle("is-open", Boolean(state.mobileTopMenuOpen));
    btn.setAttribute("aria-expanded", state.mobileTopMenuOpen ? "true" : "false");
  }
  if (state.mobileTopMenuOpen) {
    wrap.insertAdjacentHTML("beforeend", renderTopbarMorePopoverMarkup());
  }
  if (!skipHistorySync) mobileHistory.scheduleSync();
  return true;
}

function patchMobileQuickAddOnly({ skipHistorySync = false } = {}) {
  const wrap = document.querySelector('[data-combo-root="mobile-quick-add"]');
  if (!wrap) return false;
  for (const el of wrap.querySelectorAll(".mobile-quick-add-popover")) el.remove();
  const btn = wrap.querySelector('[data-action="toggle-mobile-quick-add"]');
  if (btn) {
    btn.classList.toggle("is-open", Boolean(state.mobileQuickAddOpen));
    btn.setAttribute("aria-expanded", state.mobileQuickAddOpen ? "true" : "false");
  }
  if (state.mobileQuickAddOpen) {
    wrap.insertAdjacentHTML(
      "beforeend",
      renderMobileQuickAddPopoverMarkup({
        open: true,
        isAndroid: isEmbeddedAndroidShell(),
        batchMode: state.batchMode,
        copy: roomCopy(),
        icons: ICONS,
      })
    );
  }
  if (!skipHistorySync) mobileHistory.scheduleSync();
  return true;
}

function render({ skipHistorySync = false } = {}) {
  const root = document.getElementById("app");
  if (!root) return;

  if (root.querySelector("#cockpit-shell")) {
    const prevListEl = document.getElementById("session-list-region");
    if (prevListEl && isElementLaidOut(prevListEl)) {
      state.sessionListScrollTop = prevListEl.scrollTop || 0;
    }
    if (!(isOverlayDrawerActive() && state.drawerTimelineLock?.sessionId === state.selectedId)) {
      captureAndPersistActiveTimelineAnchor();
    }
    persistActiveRightTabScroll();
  }

  if (state.booting) {
    root.innerHTML = `
      <div class="skel-boot-wrap">
        <header class="skel-boot-top">
          <div style="display:flex;align-items:center;gap:10px;">
            <span class="lmcp-skel" style="width:26px;height:26px;"></span>
            <span class="lmcp-skel" style="width:140px;height:18px;"></span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="lmcp-skel" style="width:76px;height:30px;"></span>
            <span class="lmcp-skel" style="width:76px;height:30px;"></span>
          </div>
        </header>
        <div class="skel-boot-body">
          <aside class="skel-boot-side">${renderSessionListSkeletonMarkup(6)}</aside>
          <main style="padding:20px;">${renderTimelineSkeletonMarkup()}</main>
        </div>
      </div>
    `;
    return;
  }

  if (!state.authenticated) {
    root.innerHTML = "";
    return;
  }

  const modeCode = isDarkTheme() ? UI_COPY.brand.darkCode : UI_COPY.brand.lightCode;
  const filteredCount = getFilteredSessions().length;
  const bodyClasses = [
    "cockpit-body",
    state.mobileDetailOpen ? "mobile-detail-open" : "",
    state.tabletDrawerOpen ? "tablet-drawer-open" : "",
    state.pcSidebarCollapsed ? "pc-sidebar-collapsed" : "",
    state.rightPanelOpen ? "right-panel-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const wb = wbCopy();
  const activeFilterCount =
    state.engineFilters.length + state.projectFilters.length + (state.batchMode ? 1 : 0) + (state.hiddenSessionIds.size > 0 ? 1 : 0);

  root.innerHTML = `
    <div id="cockpit-shell" class="cockpit-shell${state.mobileDetailOpen ? " is-mobile-detail" : ""}">
      <header class="topbar">
        <div class="brand-group">
          <button
            type="button"
            class="btn btn-icon pc-collapse-btn"
            data-action="toggle-pc-sidebar"
            data-tip="${esc(state.pcSidebarCollapsed ? UI_COPY.nav.expandSidebar : UI_COPY.nav.collapseSidebar)}"
            aria-label="${esc(state.pcSidebarCollapsed ? UI_COPY.nav.expandSidebar : UI_COPY.nav.collapseSidebar)}"
          >${ICONS.sidebar}</button>
          <a class="brand-home-link" href="/" data-tip="${esc(`${UI_COPY.brand.name} · ${UI_COPY.brand.cockpitTitle} (${UI_COPY.nav.portalHome || "Service Portal"})`)}" aria-label="${esc(UI_COPY.nav.portalHome || "Service Portal")}">
            <span class="brand-mark">${ICONS.terminal}</span>
            <span class="brand-title">${esc(UI_COPY.brand.name)}</span>
          </a>
          <span class="brand-code" data-tip="${esc(`LocalMCP · ${modeCode}`)}">// ${esc(modeCode)}</span>
          ${(() => {
            const rawHost = String(state.serverName || "").trim();
            if (!rawHost) return "";
            const stripped = rawHost.replace(/^LocalMCP\s*\(([^)]+)\)$/i, "$1").trim() || rawHost;
            const tip = state.deviceId ? `${rawHost} (${state.deviceId})` : rawHost;
            return `<span class="server-name" data-tip="${esc(tip)}">· ${esc(stripped)}</span>`;
          })()}
        </div>
        <div class="topbar-actions">
          ${renderNetAlertPillMarkup("topbar-net-alert", "topbar-net-alert")}
          ${renderOpenInAppButtonMarkup("topbar-open-app-btn")}
          ${
            state.capabilities?.agents
              ? `<button type="button" class="btn btn-gold desktop-only-create-btn" data-action="open-create">
                  ${ICONS.plus}
                  <span class="btn-label-desktop">${esc(UI_COPY.nav.newSession)}</span>
                  <span class="mobile-only-btn">${esc(UI_COPY.nav.newSessionShort)}</span>
                </button>`
              : ""
          }
          <div class="mobile-quick-add-wrap" data-combo-root="mobile-quick-add">
            <button
              type="button"
              class="btn btn-icon btn-gold mobile-quick-add-btn${state.mobileQuickAddOpen ? " is-open" : ""}"
              data-action="toggle-mobile-quick-add"
              data-tip="${esc(roomCopy().quickAddTitle || "Quick Actions")}"
              aria-label="${esc(roomCopy().quickAddTitle || "Quick Actions")}"
              aria-expanded="${state.mobileQuickAddOpen ? "true" : "false"}"
            >${ICONS.plus}</button>
            ${renderMobileQuickAddPopoverMarkup({
              open: state.mobileQuickAddOpen,
              isAndroid: isEmbeddedAndroidShell(),
              batchMode: state.batchMode,
              copy: roomCopy(),
              icons: ICONS,
            })}
          </div>
          <div class="topbar-menu-wrap" data-combo-root="topbar-more">
            <button
              type="button"
              class="btn btn-icon topbar-more-btn${state.mobileTopMenuOpen ? " is-open" : ""}${isEmbeddedAndroidShell() && hasNativeAppUpdateAvailable() ? " has-update-dot" : ""}"
              data-action="toggle-topbar-menu"
              title="${esc(wb.moreMenuLabel || "More")}"
              aria-label="${esc(wb.moreMenuLabel || "More")}"
              aria-expanded="${state.mobileTopMenuOpen ? "true" : "false"}"
            >${ICONS.moreHorizontal}</button>
            ${renderTopbarMorePopoverMarkup()}
          </div>
        </div>
      </header>
      <div id="mobile-app-update-slot">${renderMobileAppUpdateBannerMarkup()}</div>

      <div id="cockpit-body" class="${bodyClasses}" style="--left-w:${getEffectivePaneWidths().left}px;--right-w:${getEffectivePaneWidths().right}px;">
        <div class="drawer-backdrop" data-action="close-drawers"></div>
        <aside class="session-pane${state.listLoading || state.listFetching || state.loadingMore || state.loadingProjectKey ? " is-top-loading" : ""}${state.mobileTab !== "messages" ? " is-mobile-non-messages-tab" : ""}${state.batchMode ? " is-batch-mode" : ""}">
          <div class="lmcp-top-progress" aria-hidden="true"></div>
          <div class="session-pane-layout">
            ${renderDesktopLeftRailMarkup({
              activeTab: state.mobileTab,
              pendingQuestionCount: state.pendingQuestionCount,
              hasUpdateAvailable: hasAnyUpdateAvailable(),
              copy: roomCopy(),
              icons: ICONS,
            })}
            <div class="session-pane-body">
              <div class="pane-kicker hg-hatch">
                <span class="pane-kicker-tag">[ ${esc(UI_COPY.nav.sessionsTag)} ]</span>
                <div class="pane-kicker-right">
                  <span id="session-count-region" class="pane-kicker-count">${esc(getSessionCountLabel())}</span>
                  <button
                    type="button"
                    id="list-pause-btn"
                    class="pane-kicker-btn pane-kicker-icon-btn${state.listRefreshPaused ? " is-active" : ""}"
                    data-action="toggle-list-pause"
                    data-tip="${esc(state.listRefreshPaused ? UI_COPY.session.resumeRefresh || "Resume refresh" : UI_COPY.session.pauseRefresh || "Pause refresh")}"
                    aria-label="${esc(state.listRefreshPaused ? UI_COPY.session.resumeRefresh || "Resume refresh" : UI_COPY.session.pauseRefresh || "Pause refresh")}"
                  >${state.listRefreshPaused ? ICONS.play : ICONS.pause}</button>
                  <button
                    type="button"
                    class="pane-kicker-btn pane-kicker-icon-btn desktop-only-batch-btn${state.batchMode ? " is-active" : ""}"
                    data-action="toggle-batch-mode"
                    data-tip="${esc(state.batchMode ? UI_COPY.session.batchDone || "Done" : UI_COPY.session.batchSelect || "Select")}"
                    aria-label="${esc(state.batchMode ? UI_COPY.session.batchDone || "Done" : UI_COPY.session.batchSelect || "Select")}"
                  >${state.batchMode ? ICONS.check : ICONS.checkSquare}</button>
                </div>
              </div>
              <div id="device-switcher-slot">${renderDeviceSwitcherMarkup()}</div>
              <div id="peer-status-banner-slot">${renderActivePeerBannerMarkup()}</div>
              <div id="mobile-active-return-slot">${renderMobileActiveReturnBarMarkup()}</div>
              <div class="filter-bar">
                <div id="room-scope-slot">${renderRoomScopeBarMarkup({ scope: state.listScope, roomCount: state.rooms.length, copy: roomCopy(), icons: ICONS })}</div>
                <div class="search-filter-row">
                  <div class="search-box">
                    <span class="search-icon">${ICONS.search}</span>
                    <input
                      type="search"
                      id="session-search-input"
                      class="search-input"
                      value="${esc(state.searchQuery)}"
                      placeholder="${esc(UI_COPY.nav.searchPlaceholder)}"
                      autocomplete="off"
                    />
                    <button
                      type="button"
                      id="session-search-clear"
                      class="search-clear"
                      data-action="clear-search"
                      aria-label="${esc(UI_COPY.nav.clearSearch)}"
                      ${state.searchQuery ? "" : "hidden"}
                    >${ICONS.close}</button>
                  </div>
                  <button
                    type="button"
                    class="btn mobile-filter-toggle-btn${state.mobileFilterExpanded || activeFilterCount > 0 ? " is-active" : ""}"
                    data-action="toggle-mobile-filters"
                    title="${esc(wb.filterToggleLabel || "Filters")}"
                    aria-expanded="${state.mobileFilterExpanded ? "true" : "false"}"
                  >
                    ${ICONS.sliders}
                    ${activeFilterCount > 0 ? `<span class="mobile-filter-badge">${activeFilterCount}</span>` : ""}
                  </button>
                </div>
                <div class="mobile-filter-drawer${state.mobileFilterExpanded ? " is-open" : ""}" id="mobile-filter-drawer">
                  <div id="filter-combos-region">
                    ${renderFilterCombosMarkup()}
                  </div>
                  <div class="mobile-filter-drawer-actions">
                    <label class="toggle-filter">
                      <input type="checkbox" data-action="toggle-running-only-mobile" ${state.runningOnly ? "checked" : ""} />
                      <span>${esc(wb.runningShort || UI_COPY.nav.runningOnly)}</span>
                    </label>
                    <div class="view-switch" role="group">
                      <button type="button" class="view-switch-btn${state.sessionView === "projects" ? " is-active" : ""}" data-action="set-session-view" data-view="projects">${esc(wbCopy().viewByProject || "Projects")}</button>
                      <button type="button" class="view-switch-btn${state.sessionView === "recent" ? " is-active" : ""}" data-action="set-session-view" data-view="recent">${esc(wbCopy().viewByRecent || "Recent")}</button>
                    </div>
                    <button
                      type="button"
                      class="pane-kicker-btn${state.batchMode ? " is-active" : ""}"
                      data-action="toggle-batch-mode"
                    >${esc(state.batchMode ? UI_COPY.session.batchDone || "Done" : UI_COPY.session.batchSelect || "Select")}</button>
                    ${
                      state.hiddenSessionIds.size > 0
                        ? `<button type="button" class="btn btn-ghost restore-hidden-btn" data-action="batch-unhide-all">${esc(
                            (UI_COPY.session.batchUnhideAll || "Restore ({count})").replace("{count}", String(state.hiddenSessionIds.size))
                          )}</button>`
                        : ""
                    }
                  </div>
                </div>
                <div class="filter-subrow">
                  <label class="toggle-filter">
                    <input type="checkbox" id="running-only-toggle" ${state.runningOnly ? "checked" : ""} />
                    <span class="toggle-filter-label-desktop">${esc(UI_COPY.nav.runningOnly)}</span>
                    <span class="toggle-filter-label-mobile">${esc(wb.runningShort || UI_COPY.nav.runningOnly)}</span>
                  </label>
                  ${
                    state.hiddenSessionIds.size > 0
                      ? `<button type="button" class="btn btn-ghost restore-hidden-btn desktop-only-restore-btn" data-action="batch-unhide-all">${esc(
                          (UI_COPY.session.batchUnhideAll || "Restore ({count})").replace("{count}", String(state.hiddenSessionIds.size))
                        )}</button>`
                      : ""
                  }
                  <div class="view-switch" role="group">
                    <button
                      type="button"
                      class="view-switch-btn${state.sessionView === "projects" ? " is-active" : ""}"
                      data-action="set-session-view"
                      data-view="projects"
                    >${esc(wbCopy().viewByProject || "Projects")}</button>
                    <button
                      type="button"
                      class="view-switch-btn${state.sessionView === "recent" ? " is-active" : ""}"
                      data-action="set-session-view"
                      data-view="recent"
                    >${esc(wbCopy().viewByRecent || "Recent")}</button>
                  </div>
                </div>
              </div>
              <div class="session-list" id="session-list-region">
                ${renderSessionListMarkup()}
              </div>
              ${renderBatchBarMarkup()}
            </div>
          </div>
        </aside>

        <div class="pane-resizer pane-resizer-left" data-resizer="left" role="separator" aria-orientation="vertical"></div>

        <main class="detail-pane hg-stage${state.loadingDetailFor || state.loadingOlderFor ? " is-top-loading" : ""}" id="detail-pane-region">
          ${renderDetailPaneMarkup()}
        </main>

        <div class="pane-resizer pane-resizer-right" data-resizer="right" role="separator" aria-orientation="vertical"></div>

        <aside class="right-pane" id="right-pane-region">
          ${state.rightPanelOpen ? renderRightPaneMarkup() : ""}
        </aside>
      </div>
      ${renderMobileBottomNavMarkup({
        activeTab: state.mobileTab,
        pendingQuestionCount: state.pendingQuestionCount,
        hasUpdateAvailable: hasAnyUpdateAvailable(),
        copy: roomCopy(),
        icons: ICONS,
      })}
      ${renderMobileAppHandoffBarMarkup()}
    </div>
    <button type="button" id="quote-float-btn" class="quote-float-btn" data-action="quote-selection" hidden>
      ${ICONS.quote}
      <span>${esc(wbCopy().quoteAppend || "Quote")}</span>
    </button>
    ${renderModalsMarkup()}
  `;

  bindTimelineScrollTracker();
  bindPaneResizers();
  const sessPaneEl = document.querySelector(".session-pane");
  if (sessPaneEl && !sessPaneEl.dataset.freezeBound) {
    sessPaneEl.dataset.freezeBound = "1";
    sessPaneEl.addEventListener("pointerenter", () => {
      state.listHovering = true;
    });
    sessPaneEl.addEventListener("pointerleave", () => {
      state.listHovering = false;
      if (!state.listPointerDown && !state.listTouchActive && !state.listRefreshPaused) {
        scheduleDeferredListFlush(120);
      }
    });
    sessPaneEl.addEventListener("pointerdown", () => {
      state.listPointerDown = true;
      state.listTouchFrozenUntil = Math.max(state.listTouchFrozenUntil, Date.now() + 350);
    });
    sessPaneEl.addEventListener(
      "touchstart",
      () => {
        state.listTouchActive = true;
        state.listTouchFrozenUntil = Date.now() + 400;
      },
      { passive: true }
    );
    sessPaneEl.addEventListener(
      "touchmove",
      () => {
        state.listTouchFrozenUntil = Date.now() + 400;
      },
      { passive: true }
    );
    const onTouchRelease = () => {
      state.listTouchActive = false;
      state.listTouchFrozenUntil = Math.max(state.listTouchFrozenUntil, Date.now() + 280);
      scheduleDeferredListFlush(300);
    };
    sessPaneEl.addEventListener("touchend", onTouchRelease, { passive: true });
    sessPaneEl.addEventListener("touchcancel", onTouchRelease, { passive: true });
  }
  if (!document.documentElement.dataset.listPointerUpBound) {
    document.documentElement.dataset.listPointerUpBound = "1";
    const clearPointerDown = () => {
      if (!state.listPointerDown) return;
      state.listPointerDown = false;
      state.listTouchFrozenUntil = Math.max(state.listTouchFrozenUntil, Date.now() + 280);
      scheduleDeferredListFlush(300);
    };
    window.addEventListener("pointerup", clearPointerDown);
    window.addEventListener("pointercancel", clearPointerDown);
  }
  const sessListEl = document.getElementById("session-list-region");
  if (sessListEl && !sessListEl.dataset.scrollBound) {
    sessListEl.dataset.scrollBound = "1";
    let pointerPrefetchState = null;
    sessListEl.addEventListener(
      "pointerdown",
      (ev) => {
        if (state.batchMode) return;
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target || target.closest(".session-inline-action-btn, input, .session-rename-box")) return;
        const rowBtn = target.closest('.session-item[data-action="select-session"]');
        const sid = rowBtn?.dataset?.id || "";
        if (!sid || sid === state.selectedId || getDetailCache(sid)?.session) return;
        const startX = ev.clientX || 0;
        const startY = ev.clientY || 0;
        const timer = setTimeout(() => {
          if (pointerPrefetchState && pointerPrefetchState.id === sid) {
            void prefetchSessionDetail(sid);
          }
        }, 20);
        pointerPrefetchState = { id: sid, startX, startY, timer };
      },
      { passive: true }
    );
    sessListEl.addEventListener(
      "pointermove",
      (ev) => {
        if (!pointerPrefetchState) return;
        const dx = Math.abs((ev.clientX || 0) - pointerPrefetchState.startX);
        const dy = Math.abs((ev.clientY || 0) - pointerPrefetchState.startY);
        if (dx > 10 || dy > 10) {
          clearTimeout(pointerPrefetchState.timer);
          pointerPrefetchState = null;
        }
      },
      { passive: true }
    );
    const clearTouchPrefetch = () => {
      if (!pointerPrefetchState) return;
      clearTimeout(pointerPrefetchState.timer);
      pointerPrefetchState = null;
    };
    sessListEl.addEventListener("pointerup", clearTouchPrefetch, { passive: true });
    sessListEl.addEventListener("pointercancel", clearTouchPrefetch, { passive: true });

    let lastListScrollTop = sessListEl.scrollTop || 0;
    sessListEl.addEventListener(
      "scroll",
      () => {
        const curTop = sessListEl.scrollTop;
        state.sessionListScrollTop = curTop;
        state.listScrollFrozenUntil = Date.now() + 1200;
        scheduleDeferredListFlush(1250);
        if (state.mobileFilterExpanded && curTop > lastListScrollTop + 28 && curTop > 60 && !state.openCombo) {
          state.mobileFilterExpanded = false;
          const drawer = document.getElementById("mobile-filter-drawer");
          if (drawer) drawer.classList.remove("is-open");
          const togBtn = document.querySelector('[data-action="toggle-mobile-filters"]');
          if (togBtn) {
            togBtn.setAttribute("aria-expanded", "false");
            if (activeFilterCount === 0) togBtn.classList.remove("is-active");
          }
        }
        lastListScrollTop = curTop;
        const remainPx = sessListEl.scrollHeight - curTop - sessListEl.clientHeight;
        if (remainPx < 180) {
          advanceSessionListWindow(sessListEl);
        }
      },
      { passive: true }
    );
  }
  if (sessListEl) {
    sessListEl.dataset.listSig = hashTextFnv1a(sessListEl.innerHTML);
    if (state.sessionListScrollTop > 0 && sessListEl.scrollTop === 0) {
      sessListEl.scrollTop = state.sessionListScrollTop;
    }
  }
  bindSessionListSentinelObserver(sessListEl);
  const composerEl = document.getElementById("composer-input");
  if (composerEl) autoResizeComposer(composerEl);
  const createPromptEl = document.getElementById("create-prompt");
  if (createPromptEl) autoResizeFieldTextarea(createPromptEl);
  const tl = document.getElementById("timeline-region");
  if (tl && isOverlayDrawerActive() && state.drawerTimelineLock && state.drawerTimelineLock.sessionId === state.selectedId) {
    restoreTimelineToSnapshot(tl, state.drawerTimelineLock, { forceAnchor: true });
  } else if (state.stickyBottom) {
    scheduleStickyBottomSettle({ persist: false, smooth: false, settleDelayMs: 160 });
  } else if (tl) {
    const anchor = getSessionReadingAnchor(state.selectedId);
    if (anchor) {
      restoreTimelineToSnapshot(tl, anchor, { forceAnchor: false });
    }
    updateScrollBottomPill();
  }
  hydrateLocalMarkdownImages(tl);
  bindRightPanePostRender();
  if (state.openCombo || state.ringPopoverOpen || state.rttPopoverOpen) {
    if (state.openCombo && !isPhoneViewport()) {
      document.getElementById("combo-search-input")?.focus();
    }
    positionComposerPopovers();
  }
  renderToasts();
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

function advanceSessionListWindow(sessListEl) {
  const useProjMode = state.sessionView === "projects" && isAllProjectsSelected() && !state.searchQuery.trim();
  if (useProjMode) {
    const totalGroups = Array.isArray(state.stats?.projectGroups) ? state.stats.projectGroups.length : 0;
    if (state.visibleProjectGroupLimit < totalGroups) {
      state.visibleProjectGroupLimit += 20;
      patchSessionListOnly({ force: true });
      bindSessionListSentinelObserver(sessListEl);
    }
    return;
  }
  const filteredLen = getFilteredSessions().length;
  if (state.visibleRecentLimit < filteredLen) {
    state.visibleRecentLimit += 40;
    patchSessionListOnly({ force: true });
    bindSessionListSentinelObserver(sessListEl);
    return;
  }
  if (state.hasMore && !state.loadingMore) {
    void loadMoreRecentSessions();
  }
}

function bindSessionListSentinelObserver(sessListEl) {
  if (listSentinelObserver) {
    try { listSentinelObserver.disconnect(); } catch {}
    listSentinelObserver = null;
  }
  const sentinel = document.getElementById("session-list-sentinel");
  if (!sessListEl || !sentinel || typeof IntersectionObserver !== "function") return;
  listSentinelObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((ent) => ent.isIntersecting)) {
        advanceSessionListWindow(sessListEl);
      }
    },
    { root: sessListEl, rootMargin: "160px 0px" }
  );
  listSentinelObserver.observe(sentinel);
}

function dismissOpenComboInPlace({ skipHistorySync = false } = {}) {
  if (!state.openCombo) return;
  const closedCombo = state.openCombo;
  state.openCombo = "";
  state.openComboFromPlus = false;
  state.comboQuery = "";
  document.querySelectorAll("[data-combo-popover]").forEach((el) => el.remove());
  document.querySelectorAll(".combo-trigger.is-open").forEach((el) => el.classList.remove("is-open"));
  if ((closedCombo === "engine" || closedCombo === "project") && !isLeftListRefreshFrozen()) {
    scheduleDeferredListFlush(60);
  }
  const sid = state.activeDetail?.id || "";
  const plusBtn = document.querySelector(".composer-plus-btn");
  if (plusBtn) {
    const hasPicked =
      (state.selectedSkillsBySession.get(sid) || []).length > 0 ||
      (state.selectedCapabilitiesBySession.get(sid) || []).length > 0 ||
      (state.selectedPresetsBySession.get(sid) || []).length > 0 ||
      getSessionAttachments(sid).length > 0 ||
      getSessionSnippets(sid).length > 0;
    plusBtn.classList.toggle("is-active", hasPicked);
  }
  const modelBtn = document.querySelector('[data-combo="composer-model"]');
  if (modelBtn && state.activeDetail) {
    const ms = resolveComposerModelState(state.activeDetail);
    modelBtn.classList.toggle("is-active", Boolean(ms.savedModel || ms.curEffort));
  }
  if (!skipHistorySync) mobileHistory.scheduleSync();
}

// Prevent collapsing text selection before quote pill click fires
document.addEventListener("mousedown", (e) => {
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest("#quote-float-btn")) {
    e.preventDefault();
    return;
  }
  if (
    isPhoneViewport() &&
    e.button === 0 &&
    e.target instanceof HTMLTextAreaElement &&
    e.target.id === "composer-input" &&
    document.activeElement !== e.target
  ) {
    e.preventDefault();
    e.target.focus({ preventScroll: true });
  }
});

document.addEventListener("pointerover", (e) => {
  if (state.batchMode) return;
  const itemEl = e.target instanceof Element ? e.target.closest('[data-action="select-session"]') : null;
  if (!itemEl) return;
  const id = itemEl.dataset.id || "";
  if (!id || id === state.selectedId || getDetailCache(id)?.session) return;
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    void prefetchSessionDetail(id);
  }, 120);
});

document.addEventListener("focusin", (e) => {
  if (state.batchMode) return;
  const itemEl = e.target instanceof Element ? e.target.closest('[data-action="select-session"]') : null;
  if (!itemEl) return;
  const id = itemEl.dataset.id || "";
  if (!id || id === state.selectedId || getDetailCache(id)?.session) return;
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    void prefetchSessionDetail(id);
  }, 120);
});

// Event delegation
document.addEventListener("click", async (e) => {
  const clickTarget = e.target instanceof Element ? e.target : null;
  const brandHomeEl = clickTarget?.closest?.("a.brand-home-link");
  if (brandHomeEl && (isEmbeddedAndroidShell() || isPhoneViewport())) {
    e.preventDefault();
    handleBrandHomeTap();
    return;
  }
  const rawAnchor = clickTarget?.closest?.("a.md-link");
  if (rawAnchor) {
    const hrefAttr = rawAnchor.getAttribute("href") || "";
    const parsedFile = parseFileLink(hrefAttr);
    if (parsedFile) {
      e.preventDefault();
      await openWorkspaceFile(parsedFile.path, "", {
        line: parsedFile.line || 0,
        endLine: parsedFile.endLine || 0,
        openRightPanel: true,
      });
      return;
    }
  }
  if (
    state.openCombo &&
    !clickTarget?.closest("[data-combo-popover]") &&
    !clickTarget?.closest('[data-action="toggle-combo"]')
  ) {
    dismissOpenComboInPlace();
  }
  if (state.ringPopoverOpen && !clickTarget?.closest("#composer-ring-wrap")) {
    state.ringPopoverOpen = false;
    state.ringPopoverPinned = false;
    patchRingWrapOnly();
  }
  if (state.deviceSelectorOpen && !clickTarget?.closest('[data-combo-root="device-switcher"]')) {
    state.deviceSelectorOpen = false;
    patchDeviceSwitcherOnly();
  }
  if (state.mobileQuickAddOpen && !clickTarget?.closest('[data-combo-root="mobile-quick-add"]')) {
    state.mobileQuickAddOpen = false;
    document.querySelector(".mobile-quick-add-popover")?.remove();
    const qaBtn = document.querySelector('[data-action="toggle-mobile-quick-add"]');
    if (qaBtn) {
      qaBtn.classList.remove("is-open");
      qaBtn.setAttribute("aria-expanded", "false");
    }
  }
  if (state.mobileTopMenuOpen && !clickTarget?.closest('[data-combo-root="topbar-more"]')) {
    state.mobileTopMenuOpen = false;
    const menuEl = document.querySelector(".topbar-more-popover");
    if (menuEl) menuEl.remove();
    const menuBtn = document.querySelector('[data-action="toggle-topbar-menu"]');
    if (menuBtn) {
      menuBtn.classList.remove("is-open");
      menuBtn.setAttribute("aria-expanded", "false");
    }
    mobileHistory.scheduleSync();
  }
  if (state.rttPopoverOpen && !clickTarget?.closest(".rtt-wrap")) {
    state.rttPopoverOpen = false;
    state.rttPopoverOrigin = "";
    if (!patchRttPopoverOnly()) {
      for (const pop of document.querySelectorAll("#rtt-popover")) pop.remove();
      mobileHistory.scheduleSync();
    }
  }
  if (
    state.sessionMenuId &&
    !clickTarget?.closest("#session-action-menu-portal") &&
    !clickTarget?.closest('[data-action="toggle-session-menu"]')
  ) {
    closeSessionActionMenu();
  }
  const previewImgEl =
    !clickTarget?.closest("[data-action], a") &&
    clickTarget?.closest?.("img.md-img, img.composer-att-thumb, img.turn-user-att-thumb, .wb-image-checker img");
  if (
    previewImgEl instanceof HTMLImageElement &&
    previewImgEl.dataset.localFailed !== "1" &&
    (previewImgEl.currentSrc || previewImgEl.src)
  ) {
    const lightboxSrc =
      !isMobileContainerEnv() && previewImgEl.dataset.rawSrc
        ? previewImgEl.dataset.rawSrc
        : previewImgEl.currentSrc || previewImgEl.src;
    state.lightboxImage = {
      src: lightboxSrc,
      alt: previewImgEl.alt || "",
    };
    render();
    return;
  }
  const stopProp = e.target.closest("[data-stop-prop]");
  const actionEl = e.target.closest("[data-action]");
  if (!actionEl) return;
  if (
    stopProp &&
    actionEl.dataset.action === "close-modals" &&
    actionEl !== e.target &&
    !actionEl.closest(".modal-head, .modal-foot")
  ) {
    return;
  }

  const action = actionEl.dataset.action;

  if (state.mobileTopMenuOpen && action !== "toggle-topbar-menu" && action !== "probe-link-rtt") {
    state.mobileTopMenuOpen = false;
  }
  if (state.deviceSelectorOpen && action !== "toggle-device-switcher") {
    state.deviceSelectorOpen = false;
  }
  if (state.mobileQuickAddOpen && action !== "toggle-mobile-quick-add") {
    state.mobileQuickAddOpen = false;
  }
  if (state.roomMasterMenuOpen && !action.startsWith("room-")) {
    state.roomMasterMenuOpen = false;
  }

  if (action === "toggle-mobile-quick-add") {
    state.mobileQuickAddOpen = !state.mobileQuickAddOpen;
    state.mobileTopMenuOpen = false;
    patchTopbarMenuOnly({ skipHistorySync: true });
    if (!patchMobileQuickAddOnly()) render();
    return;
  }

  if (action === "toggle-running-only-mobile") {
    state.runningOnly = Boolean(actionEl.checked);
    localStorage.setItem("lmcp_ui_running_only", state.runningOnly ? "1" : "0");
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "mobile-switch-tab") {
    const rawTab = String(actionEl.dataset.mobileTab || "messages");
    if (!["messages", "contacts", "automation", "me"].includes(rawTab)) return;
    const nextTab = rawTab === "automation" ? "me" : rawTab;
    state.mobileTab = nextTab;
    state.meSubView = rawTab === "automation" ? "automation" : "";
    state.mobileQuickAddOpen = false;
    if (isPhoneViewport() && state.mobileDetailOpen) {
      enterBackToListState({ useRender: false });
    }
    render();
    if (rawTab === "automation") {
      void refreshPendingQuestions({ silent: true });
      void loadAllRoomTriggersForAutomation();
    } else if (nextTab === "me" && !state.globalPolicy) {
      const pRes = await apiFetch("/api/ui/policy");
      if (pRes.ok && pRes.data?.policy) {
        state.globalPolicy = pRes.data.policy;
        patchSessionListOnly({ force: true });
      }
    }
    return;
  }

  if (action === "me-open-subview") {
    const nextSub = String(actionEl.dataset.meSubview || "").trim();
    if (!["policy", "language", "automation", "network"].includes(nextSub)) return;
    state.meSubView = nextSub;
    patchSessionListOnly({ force: true });
    if (nextSub === "automation") {
      void refreshPendingQuestions({ silent: true });
      void loadAllRoomTriggersForAutomation();
    } else if (nextSub === "policy" && !state.globalPolicy) {
      const pRes = await apiFetch("/api/ui/policy");
      if (pRes.ok && pRes.data?.policy) {
        state.globalPolicy = pRes.data.policy;
        patchSessionListOnly({ force: true });
      }
    }
    return;
  }

  if (action === "me-set-route-pref") {
    const nextPref = normalizeRoutePref(actionEl.dataset.routePref || "auto");
    state.routePref = nextPref;
    try {
      localStorage.setItem("lmcp_ui_route_pref", nextPref);
    } catch {}
    if (nextPref === "relay_only") {
      clearTimeout(liveWebRtcUpgradeTimer);
      liveWebRtcUpgradeTimer = null;
      liveP2p.resetRetries();
      if (liveP2p.isActive() || liveP2p.getStatus().state === "connecting") {
        liveP2p.downgrade("route_pref_relay_only", { notifyServer: true, scheduleRetry: false });
      }
    } else {
      liveP2p.resetRetries();
      if (!liveP2p.isActive() && liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
        scheduleWebRtcUpgrade(50);
      }
    }
    syncNetMetricsSnapshot();
    patchNetworkStatusPill();
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "force-reconnect-p2p") {
    if (state.routePref === "relay_only") return;
    liveP2p.resetRetries();
    if (liveP2p.isActive() || liveP2p.getStatus().state === "connecting") {
      liveP2p.downgrade("manual_reconnect", { notifyServer: true, scheduleRetry: false });
    }
    if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
      scheduleWebRtcUpgrade(50);
    }
    pushToast(wbCopy().netReconnectP2pToast || "Reconnecting P2P direct link…");
    patchNetworkStatusPill();
    return;
  }

  if (action === "me-subview-back") {
    state.meSubView = "";
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "contacts-start-engine") {
    const eng = String(actionEl.dataset.engine || "").trim();
    state.createEngine = eng || state.createEngine || "auto";
    syncCreateModelSelection(state.createEngine, { resetFromSaved: true });
    state.openCombo = "";
    state.comboQuery = "";
    state.showCreateModal = true;
    render();
    const cat = resolveEngineCatalog(state.createEngine);
    if (!cat || !Array.isArray(cat.models) || cat.models.length === 0 || cat.modelsIncomplete) {
      void refreshModelsCatalog({ refresh: false });
    }
    return;
  }

  if (action === "me-open-connect") {
    const bridge = getMobileBridge();
    if (bridge && typeof bridge.openConnectScreen === "function") {
      bridge.openConnectScreen("");
    } else {
      state.showPeersModal = true;
      render();
    }
    return;
  }

  if (action === "me-set-lang") {
    const nextLang = String(actionEl.dataset.lang || "auto");
    try {
      localStorage.setItem("lmcp_ui_lang", nextLang);
    } catch {}
    UI_COPY = getUiCopy(nextLang);
    render();
    return;
  }

  if (action === "me-save-policy" || action === "me-rotate-policy-token") {
    const mdEl = document.getElementById("me-policy-md-input");
    const chkEl = document.getElementById("me-restricted-sandbox-chk");
    const payload = {
      policyMd: mdEl ? mdEl.value : state.globalPolicy?.policyMd || "",
      defaultRestrictedSandbox: chkEl ? Boolean(chkEl.checked) : Boolean(state.globalPolicy?.defaultRestrictedSandbox),
      ...(action === "me-rotate-policy-token" ? { rotateToken: true } : {}),
    };
    const res = await apiFetch("/api/ui/policy", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    if (res.ok && res.data?.policy) {
      state.globalPolicy = res.data.policy;
      state.policyDraft = null;
      pushToast(roomCopy().mePolicySavedToast || "Global policy saved");
      patchSessionListOnly({ force: true });
    } else {
      pushToast(res.data?.error || "Failed to save policy", true);
    }
    return;
  }

  if (action === "ask-toggle-option") {
    const qid = String(actionEl.dataset.questionId || "");
    const opt = String(actionEl.dataset.option || "");
    const multi = actionEl.dataset.multi === "1";
    if (!qid || !opt) return;
    const cur = state.questionDrafts.get(qid) || { selected: new Set(), freeText: "", submitting: false };
    if (multi) {
      if (cur.selected.has(opt)) cur.selected.delete(opt);
      else cur.selected.add(opt);
    } else {
      const had = cur.selected.has(opt);
      cur.selected.clear();
      if (!had) cur.selected.add(opt);
    }
    state.questionDrafts.set(qid, cur);
    if (state.mobileTab === "me" && state.meSubView === "automation") {
      patchSessionListOnly({ force: true });
    }
    if (state.activeRoomId) {
      patchDetailPaneOnly();
    } else if (state.activeDetail) {
      const permEl = document.getElementById("permission-region");
      if (permEl) permEl.innerHTML = renderPermissionAndAskBannerMarkup(state.activeDetail);
    }
    return;
  }

  if (action === "ask-submit") {
    const qid = String(actionEl.dataset.questionId || "");
    if (!qid) return;
    const cur = state.questionDrafts.get(qid) || { selected: new Set(), freeText: "", submitting: false };
    const inputEl = document.querySelector(`.ask-freetext-input[data-question-id="${CSS.escape(qid)}"]`);
    if (inputEl instanceof HTMLInputElement) {
      cur.freeText = inputEl.value;
    }
    const selectedOptions = Array.from(cur.selected);
    const freeText = String(cur.freeText || "").trim();
    if (selectedOptions.length === 0 && !freeText) {
      pushToast(roomCopy().askFreeTextPlaceholder || "Select an option or type an answer", true);
      return;
    }
    cur.submitting = true;
    state.questionDrafts.set(qid, cur);
    const res = await apiFetch(`/api/ui/questions/${encodeURIComponent(qid)}/answer`, {
      method: "POST",
      body: JSON.stringify({ selectedOptions, freeText }),
    });
    state.questionDrafts.delete(qid);
    if (res.ok) {
      pushToast(roomCopy().askWokeToast || "Answer submitted and agent woken");
      await refreshPendingQuestions({ silent: true });
      if (state.activeRoomId) await loadRoomDetailById(state.activeRoomId, { silent: true });
    } else {
      pushToast(res.data?.error || "Failed to submit answer", true);
      await refreshPendingQuestions({ silent: true });
    }
    return;
  }

  if (action === "ask-dismiss") {
    const qid = String(actionEl.dataset.questionId || "");
    if (!qid) return;
    await apiFetch(`/api/ui/questions/${encodeURIComponent(qid)}/dismiss`, { method: "POST" });
    state.questionDrafts.delete(qid);
    await refreshPendingQuestions({ silent: true });
    return;
  }

  if (action === "room-set-scope") {
    const nextScope = String(actionEl.dataset.scope || "all");
    if (nextScope === "managed") return;
    state.listScope = nextScope;
    localStorage.setItem("lmcp_ui_list_scope", nextScope);
    const scopeSlot = document.getElementById("room-scope-slot");
    if (scopeSlot) {
      scopeSlot.innerHTML = renderRoomScopeBarMarkup({
        scope: state.listScope,
        roomCount: state.rooms.length,
        copy: roomCopy(),
        icons: ICONS,
      });
    }
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "room-select") {
    const rid = actionEl.dataset.roomId || "";
    if (rid) await selectRoomById(rid);
    return;
  }

  if (action === "room-return-from-drilldown") {
    const rid = state.returnToRoomId;
    state.returnToRoomId = "";
    if (rid) await selectRoomById(rid);
    return;
  }

  if (action === "room-drilldown-session") {
    const sk = actionEl.dataset.sessionKey || "";
    if (!sk) return;
    state.returnToRoomId = state.activeRoomId || state.returnToRoomId;
    state._keepingReturnToRoom = true;
    await selectSessionById(sk);
    return;
  }

  if (action === "room-toggle-master-menu") {
    state.roomMasterMenuOpen = !state.roomMasterMenuOpen;
    patchDetailPaneOnly();
    return;
  }

  if (action === "room-set-master") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    const mid = actionEl.dataset.memberId || "";
    state.roomMasterMenuOpen = false;
    if (!rid || !mid) return;
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}/members/${encodeURIComponent(mid)}`, {
      method: "PATCH",
      body: JSON.stringify({ setMaster: true }),
    });
    if (res.ok) {
      await loadRoomDetailById(rid);
    } else {
      pushToast(res.data?.error || "Failed to switch master", true);
    }
    return;
  }

  if (action === "room-toggle-orchestrator-only") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    const curVal = Boolean(state.activeRoomDetail?.room?.orchestratorOnly);
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}`, {
      method: "PATCH",
      body: JSON.stringify({ orchestratorOnly: !curVal }),
    });
    if (res.ok) {
      await loadRoomDetailById(rid);
    }
    return;
  }

  if (action === "room-kill") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    if (!rid || state.roomKilling) return;
    state.roomKilling = true;
    patchDetailPaneOnly();
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}/kill`, {
      method: "POST",
      body: JSON.stringify({ reason: "Room Kill-Switch triggered from UI" }),
    });
    state.roomKilling = false;
    if (res.ok) {
      pushToast(roomCopy().killConfirmToast || "Room emergency stop executed");
      await loadRoomDetailById(rid);
    } else {
      pushToast(res.data?.error || "Kill-Switch failed", true);
      patchDetailPaneOnly();
    }
    return;
  }

  if (action === "room-set-right-tab") {
    state.roomRightTab = actionEl.dataset.tab === "triggers" ? "triggers" : "nodes";
    patchRightPane();
    return;
  }

  if (action === "room-toggle-mention") {
    state.roomMentionOpen = !state.roomMentionOpen;
    state.roomMentionQuery = "";
    patchDetailPaneOnly();
    return;
  }

  if (action === "room-close-mention") {
    state.roomMentionOpen = false;
    state.roomMentionQuery = "";
    patchDetailPaneOnly();
    return;
  }

  if (action === "room-insert-mention") {
    insertRoomMentionToken(actionEl.dataset.mention || "");
    return;
  }

  if (action === "room-open-create-modal") {
    state.roomPickerActiveDeviceId = "";
    state.roomPickerSelected = new Map();
    state.roomPickerModels = new Map();
    state.roomPickerTitle = "";
    state.roomModal = "create-room";
    render();
    void refreshWebPeers({ silent: true, renderAfter: true });
    return;
  }

  if (action === "room-open-add-member-modal") {
    state.roomPickerActiveDeviceId = "";
    state.roomPickerSelected = new Map();
    state.roomPickerModels = new Map();
    state.roomPickerTitle = "";
    state.roomModal = "add-member";
    render();
    void refreshWebPeers({ silent: true, renderAfter: true });
    return;
  }

  if (action === "room-picker-select-device") {
    const devId = String(actionEl.dataset.deviceId || "").trim();
    if (devId && state.roomPickerActiveDeviceId !== devId) {
      const leftScroll = document.querySelector(".room-picker-left")?.scrollTop || 0;
      state.roomPickerActiveDeviceId = devId;
      render({ skipHistorySync: true });
      const nextLeft = document.querySelector(".room-picker-left");
      if (nextLeft) nextLeft.scrollTop = leftScroll;
    }
    return;
  }

  if (action === "room-start-rename") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    if (!rid) return;
    state.roomRenamingId = rid;
    patchRightPane();
    requestAnimationFrame(() => {
      const inp = document.getElementById("room-rename-input");
      if (inp) {
        inp.focus();
        inp.select();
      }
    });
    return;
  }

  if (action === "room-cancel-rename") {
    state.roomRenamingId = "";
    patchRightPane();
    return;
  }

  if (action === "room-delete-request") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    if (!rid) return;
    state.roomDeleteConfirmId = rid;
    patchRightPane();
    return;
  }

  if (action === "room-delete-cancel") {
    state.roomDeleteConfirmId = "";
    patchRightPane();
    return;
  }

  if (action === "room-delete-confirm") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    if (!rid) return;
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}`, {
      method: "DELETE",
    });
    if (res.ok) {
      state.rooms = (state.rooms || []).filter((r) => r.id !== rid);
      if (state.activeRoomId === rid) {
        state.activeRoomId = "";
        state.activeRoomDetail = null;
      }
      state.roomRenamingId = "";
      state.roomDeleteConfirmId = "";
      state.rightPanelOpen = false;
      state.mobileDetailOpen = false;
      pushToast(roomCopy().roomDeletedToast || "Group deleted");
      render();
      void refreshRoomsList({ silent: true });
    } else {
      pushToast(res.data?.error || "Failed to delete group", true);
    }
    return;
  }

  if (action === "room-open-templates-modal") {
    state.roomModal = "templates";
    render();
    void refreshRoomsList({ silent: false });
    return;
  }

  if (action === "room-open-bind-modal") {
    state.roomModal = "bind-member";
    render();
    return;
  }

  if (action === "room-open-template-member-modal") {
    state.roomModal = "template-member";
    render();
    return;
  }

  if (action === "room-open-trigger-modal") {
    state.roomModal = "create-trigger";
    render();
    return;
  }

  if (action === "room-remove-member") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    const mid = actionEl.dataset.memberId || "";
    if (!rid || !mid) return;
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}/members/${encodeURIComponent(mid)}`, {
      method: "DELETE",
    });
    if (res.ok) await loadRoomDetailById(rid);
    return;
  }

  if (action === "room-toggle-trigger") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    const tid = actionEl.dataset.triggerId || "";
    const curTrg = (state.activeRoomDetail?.triggers || []).find((t) => t.id === tid);
    if (!rid || !tid || !curTrg) return;
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}/triggers/${encodeURIComponent(tid)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !curTrg.enabled }),
    });
    if (res.ok) await loadRoomDetailById(rid);
    return;
  }

  if (action === "room-fire-trigger") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    const tid = actionEl.dataset.triggerId || "";
    if (!rid || !tid) return;
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}/triggers/${encodeURIComponent(tid)}/fire`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    if (res.ok) {
      pushToast(res.data?.skipped ? roomCopy().probeSkippedToast || "Probe unmatched (0 tokens)" : roomCopy().probeFiredToast || "Probe fired");
      await loadRoomDetailById(rid);
    }
    return;
  }

  if (action === "room-delete-trigger") {
    const rid = actionEl.dataset.roomId || state.activeRoomId;
    const tid = actionEl.dataset.triggerId || "";
    if (!rid || !tid) return;
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}/triggers/${encodeURIComponent(tid)}`, {
      method: "DELETE",
    });
    if (res.ok) await loadRoomDetailById(rid);
    return;
  }

  if (action === "room-delete-template") {
    const tid = actionEl.dataset.templateId || "";
    if (!tid) return;
    const res = await apiFetch(`/api/ui/bot-templates/${encodeURIComponent(tid)}`, { method: "DELETE" });
    if (res.ok) {
      await refreshRoomsList({ silent: false });
      render();
    }
    return;
  }

  if (action === "toggle-device-switcher") {
    state.deviceSelectorOpen = !state.deviceSelectorOpen;
    patchDeviceSwitcherOnly();
    if (state.deviceSelectorOpen) {
      void refreshWebPeers({ silent: true, renderAfter: true });
    }
    return;
  }

  if (action === "select-peer-device") {
    const devId = actionEl.dataset.deviceId || "";
    if (devId) {
      await switchActiveDevice(devId);
    }
    return;
  }

  if (action === "open-mobile-connect") {
    closeAllTransientMenus({ patch: true });
    openMobileConnectScreen("switch");
    return;
  }

  if (action === "check-app-update") {
    closeAllTransientMenus({ patch: true });
    const bridge = getMobileBridge();
    lastNativeUpdateToastKey = "";
    if (bridge && typeof bridge.checkForAppUpdate === "function") {
      bridge.checkForAppUpdate(true);
    }
    return;
  }

  if (action === "start-app-update") {
    closeAllTransientMenus({ patch: true });
    const bridge = getMobileBridge();
    lastNativeUpdateToastKey = "";
    if (bridge && typeof bridge.startAppUpdate === "function") {
      bridge.startAppUpdate();
    }
    return;
  }

  if (action === "dismiss-app-update") {
    const bridge = getMobileBridge();
    if (bridge && typeof bridge.dismissAppUpdate === "function") {
      bridge.dismissAppUpdate();
    } else if (nativeAppUpdateState) {
      nativeAppUpdateState = { ...nativeAppUpdateState, dismissed: true };
      patchMobileAppUpdateSlot();
    }
    return;
  }

  if (action === "toggle-app-update-channel") {
    closeAllTransientMenus({ patch: true });
    const bridge = getMobileBridge();
    const cur =
      String(nativeAppUpdateState?.channel || "").trim() ||
      (bridge && typeof bridge.getUpdateChannel === "function" ? String(bridge.getUpdateChannel() || "preview") : "preview");
    const next = cur === "stable" ? "preview" : "stable";
    lastNativeUpdateToastKey = "";
    if (bridge && typeof bridge.setUpdateChannel === "function") {
      bridge.setUpdateChannel(next);
    }
    const wb = wbCopy();
    const label = next === "stable" ? wb.appUpdateChannelStable || "Stable" : wb.appUpdateChannelPreview || "Preview";
    pushToast(`${wb.appUpdateChannelSwitched || "Update channel: "}${label}`);
    patchMobileAppUpdateSlot();
    return;
  }

  if (action === "open-peers-modal") {
    openWebPeersModal();
    return;
  }

  if (action === "peer-copy-invite") {
    await copyWebPeerInvite();
    return;
  }

  if (action === "peer-set-invite-perm") {
    state.peersInvitePerm = actionEl.dataset.perm === "readonly" ? "readonly" : "full";
    render();
    return;
  }

  if (action === "peer-lan-request") {
    const devId = actionEl.dataset.deviceId || "";
    if (devId) await requestWebLanPair(devId);
    return;
  }

  if (action === "peer-lan-approve") {
    const reqId = actionEl.dataset.requestId || "";
    const approve = actionEl.dataset.approve === "1";
    if (reqId) await approveWebLanPair(reqId, approve);
    return;
  }

  if (action === "peer-start-rename") {
    const devId = actionEl.dataset.deviceId || "";
    const curAlias = actionEl.dataset.alias || "";
    if (devId) {
      state.peersEditingId = devId;
      state.peersEditingAlias = curAlias;
      render();
      requestAnimationFrame(() => document.getElementById("web-peer-alias-input")?.focus());
    }
    return;
  }

  if (action === "peer-cancel-rename") {
    state.peersEditingId = "";
    state.peersEditingAlias = "";
    render();
    return;
  }

  if (action === "peer-save-rename") {
    await commitWebPeerRename();
    return;
  }

  if (action === "peer-set-perm") {
    const devId = actionEl.dataset.deviceId || "";
    const perm = actionEl.dataset.perm === "readonly" ? "readonly" : "full";
    if (devId) await updateWebPeer(devId, { permission: perm });
    return;
  }

  if (action === "peer-remove") {
    const devId = actionEl.dataset.deviceId || "";
    if (devId) await removeWebPeer(devId);
    return;
  }
  if (state.rttPopoverOpen && action !== "toggle-rtt-popover" && action !== "probe-link-rtt") {
    state.rttPopoverOpen = false;
    state.rttPopoverOrigin = "";
    patchRttPopoverOnly({ skipHistorySync: true });
  }

  if (action === "download-android-apk") {
    const cleanUrl = stripSensitiveAuthFromUrl(window.location.href);
    void copyPlainText(cleanUrl).then((ok) => {
      if (ok) {
        pushToast(wbCopy().openInAppCopiedDownloadToast || "Session URL copied — open after install to jump right in");
      }
    });
    return;
  }

  if (action === "copy-app-session-url") {
    const cleanUrl = stripSensitiveAuthFromUrl(window.location.href);
    const copied = await copyPlainText(cleanUrl);
    if (copied) {
      pushToast(wbCopy().openInAppCopiedDownloadToast || "Session URL copied — open after install to jump right in");
    }
    return;
  }

  if (action === "open-in-app") {
    e.preventDefault();
    const launchUrl = buildOpenInAppLaunchUrl(window.location.href);
    if (actionEl.tagName === "A") {
      actionEl.setAttribute("href", launchUrl);
    }
    triggerOpenInAppLaunch({ fromAuto: false, persistPref: true });
    return;
  }

  if (action === "toggle-prefer-native-app") {
    preferNativeAppState = !preferNativeAppState;
    nativeAppBarDismissed = !preferNativeAppState;
    writePreferNativeAppPref(preferNativeAppState);
    state.mobileTopMenuOpen = false;
    pushToast(
      preferNativeAppState
        ? wbCopy().openInAppAutoEnabledToast || "Remembered: auto-open App next time"
        : wbCopy().openInAppAutoDisabledToast || "Auto-open App disabled"
    );
    render({ skipHistorySync: true });
    return;
  }

  if (action === "dismiss-native-app-bar") {
    preferNativeAppState = false;
    nativeAppBarDismissed = true;
    writePreferNativeAppPref(false);
    pushToast(wbCopy().openInAppAutoDisabledToast || "Auto-open App disabled");
    render({ skipHistorySync: true });
    return;
  }

  if (action === "toggle-topbar-menu") {
    state.mobileTopMenuOpen = !state.mobileTopMenuOpen;
    state.mobileQuickAddOpen = false;
    patchMobileQuickAddOnly({ skipHistorySync: true });
    if (!patchTopbarMenuOnly()) render();
    if (
      state.mobileTopMenuOpen &&
      isLiveTransportOpen() &&
      !state.netStats.probing &&
      (state.netStats.lastRttMs === null || Date.now() - Number(state.netStats.lastMeasuredAt || 0) > 10000)
    ) {
      void measureQuietBaselinePing();
    }
    return;
  }

  if (action === "toggle-rtt-popover") {
    const wrap = actionEl.closest("[data-rtt-origin]");
    const originKey = wrap?.dataset?.rttOrigin || "desktop";
    if (state.rttPopoverOpen && state.rttPopoverOrigin === originKey) {
      state.rttPopoverOpen = false;
      state.rttPopoverOrigin = "";
    } else {
      state.rttPopoverOpen = true;
      state.rttPopoverOrigin = originKey;
    }
    if (!patchRttPopoverOnly()) render();
    if (state.rttPopoverOpen && !state.netStats.probing && Date.now() - Number(state.netStats.lastMeasuredAt || 0) > 4000) {
      void runActiveLinkProbe();
    }
    return;
  }

  if (action === "probe-link-rtt") {
    await runActiveLinkProbe();
    return;
  }

  if (action === "toggle-mobile-filters") {
    state.mobileFilterExpanded = !state.mobileFilterExpanded;
    const drawer = document.getElementById("mobile-filter-drawer");
    if (drawer) {
      drawer.classList.toggle("is-open", Boolean(state.mobileFilterExpanded));
      actionEl.setAttribute("aria-expanded", state.mobileFilterExpanded ? "true" : "false");
      const hasAny =
        state.engineFilters.length + state.projectFilters.length + (state.batchMode ? 1 : 0) + (state.hiddenSessionIds.size > 0 ? 1 : 0) > 0;
      actionEl.classList.toggle("is-active", Boolean(state.mobileFilterExpanded || hasAny));
    } else {
      render();
    }
    return;
  }

  if (action === "toggle-theme") {
    applyTheme(nextThemeMode(state.theme));
    render();
    return;
  }

  if (action === "set-theme") {
    applyTheme(actionEl.dataset.theme || "auto");
    render();
    return;
  }

  if (action === "set-lang") {
    const next = actionEl.dataset.lang || "auto";
    state.langPref = next;
    localStorage.setItem("lmcp_ui_lang", next);
    syncLanguage();
    render();
    return;
  }

  if (action === "toggle-pc-sidebar") {
    state.pcSidebarCollapsed = !state.pcSidebarCollapsed;
    render();
    return;
  }

  if (action === "toggle-tablet-drawer") {
    const willOpen = !state.tabletDrawerOpen;
    if (willOpen) {
      captureTimelineLockSnapshot({ force: true });
    } else {
      const listEl = document.getElementById("session-list-region");
      if (listEl && isElementLaidOut(listEl)) state.sessionListScrollTop = listEl.scrollTop || 0;
    }
    state.tabletDrawerOpen = willOpen;
    if (state.tabletDrawerOpen && isTabletViewport()) {
      if (state.rightPanelOpen) persistActiveRightTabScroll();
      state.rightPanelOpen = false;
      localStorage.setItem("lmcp_ui_right_open", "0");
    }
    patchDrawerClassesOnly();
    if (!willOpen && !isOverlayDrawerActive()) {
      restoreLockedTimelinePosition({ releaseLock: true });
    }
    return;
  }

  if (action === "close-drawers") {
    const hadOverlay = isOverlayDrawerActive();
    if (state.tabletDrawerOpen) {
      const listEl = document.getElementById("session-list-region");
      if (listEl && isElementLaidOut(listEl)) state.sessionListScrollTop = listEl.scrollTop || 0;
    }
    state.tabletDrawerOpen = false;
    if (isDrawerRightViewport()) {
      if (state.rightPanelOpen) persistActiveRightTabScroll();
      state.rightPanelOpen = false;
      localStorage.setItem("lmcp_ui_right_open", "0");
    }
    patchDrawerClassesOnly();
    if (hadOverlay && !isOverlayDrawerActive()) {
      restoreLockedTimelinePosition({ releaseLock: true });
    }
    return;
  }

  if (action === "toggle-right-panel") {
    const willOpen = !state.rightPanelOpen;
    const overlayMode = isDrawerRightViewport();
    const hadOverlay = isOverlayDrawerActive();
    const inlineSnap = captureTimelineLockSnapshot({ force: true, persistLock: willOpen && overlayMode });
    if (!willOpen) {
      persistActiveRightTabScroll();
    }
    state.rightPanelOpen = willOpen;
    localStorage.setItem("lmcp_ui_right_open", state.rightPanelOpen ? "1" : "0");
    if (state.rightPanelOpen && isTabletViewport()) state.tabletDrawerOpen = false;
    patchDrawerClassesOnly();
    if (state.rightPanelOpen) {
      if (!overlayMode && inlineSnap) {
        restoreTimelineToSnapshot(document.getElementById("timeline-region"), inlineSnap, { forceAnchor: !inlineSnap.stickyBottom });
      }
      await syncRightPanelForSession();
    } else if (hadOverlay && !isOverlayDrawerActive()) {
      restoreLockedTimelinePosition({ releaseLock: true });
    } else if (!overlayMode && inlineSnap) {
      state.drawerTimelineLock = null;
      restoreTimelineToSnapshot(document.getElementById("timeline-region"), inlineSnap, { forceAnchor: !inlineSnap.stickyBottom });
    }
    return;
  }

  if (action === "open-right-launcher") {
    persistActiveRightTabScroll();
    state.rightTab = "launcher";
    state.activeRightTabId = "";
    state.launcherQuery = "";
    if (state.filesEntries.length === 0 && !state.filesLoading) {
      const targetCwd = state.filesCwd || getActiveWorkspaceCwd();
      if (targetCwd) {
        void loadWorkspaceFiles(targetCwd, state.filesSub || "").then(() => {
          if (state.rightTab === "launcher") {
            const listEl = document.getElementById("wb-launcher-list");
            if (listEl) listEl.innerHTML = renderLauncherListInnerMarkup();
          }
        });
      }
    }
    patchRightPane();
    requestAnimationFrame(() => document.getElementById("wb-launcher-search")?.focus());
    return;
  }

  if (action === "launcher-clear-query") {
    state.launcherQuery = "";
    const inp = document.getElementById("wb-launcher-search");
    if (inp) {
      inp.value = "";
      inp.focus();
    }
    const listEl = document.getElementById("wb-launcher-list");
    if (listEl) listEl.innerHTML = renderLauncherListInnerMarkup();
    actionEl.remove();
    return;
  }

  if (action === "launcher-open-file" || action === "right-tab-select-file") {
    const filePath = actionEl.dataset.path || "";
    const rel = actionEl.dataset.rel || "";
    const cwd = actionEl.dataset.cwd || "";
    if (filePath) {
      state.rightTab = "files";
      localStorage.setItem("lmcp_ui_right_tab", "files");
      await openWorkspaceFile(filePath, rel, { cwdOverride: cwd });
    }
    return;
  }

  if (action === "launcher-open-dir") {
    const rel = actionEl.dataset.rel || "";
    const targetCwd = actionEl.dataset.cwd || state.filesCwd || getActiveWorkspaceCwd();
    cancelPendingWorkspaceFileLoad();
    wkDisposeMedia(state.openFile);
    state.openFile = null;
    state.openFileHighlight = null;
    state.fileEditing = false;
    ensureRightPanelTab("files", { activate: true });
    localStorage.setItem("lmcp_ui_right_tab", "files");
    if (targetCwd) {
      await loadWorkspaceFiles(targetCwd, rel);
    } else {
      patchRightPane();
    }
    return;
  }

  if (action === "right-tab-close") {
    const tabId = actionEl.dataset.tabId || "";
    const idx = (state.rightTabs || []).findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    const closed = state.rightTabs[idx];
    const wasActive = state.rightTab !== "launcher" && state.activeRightTabId === tabId;
    state.rightTabs.splice(idx, 1);
    if (closed.kind === "file" && state.openFile?.path === closed.path) {
      cancelPendingWorkspaceFileLoad();
      wkDisposeMedia(state.openFile);
      state.openFile = null;
      state.openFileHighlight = null;
      state.fileEditing = false;
    }
    if (!wasActive) {
      patchRightPane();
      return;
    }
    if (state.rightTabs.length === 0) {
      state.activeRightTabId = "";
      state.rightTab = "launcher";
      state.launcherQuery = "";
      patchRightPane();
      requestAnimationFrame(() => document.getElementById("wb-launcher-search")?.focus());
      return;
    }
    const nextTab = state.rightTabs[Math.min(idx, state.rightTabs.length - 1)];
    if (nextTab.kind === "file") {
      state.activeRightTabId = nextTab.id;
      state.rightTab = "files";
      localStorage.setItem("lmcp_ui_right_tab", "files");
      await openWorkspaceFile(nextTab.path, nextTab.relPath, { cwdOverride: nextTab.cwd });
      return;
    }
    state.activeRightTabId = nextTab.id;
    state.rightTab = nextTab.panel;
    localStorage.setItem("lmcp_ui_right_tab", nextTab.panel);
    patchRightPane();
    await syncRightPanelForSession();
    syncLiveSubscription();
    if (nextTab.panel === "shell") focusShellTerminalInput();
    return;
  }

  if (action === "set-right-tab") {
    const tab = normalizePersistedRightTab(actionEl.dataset.tab || "files");
    if (state.rightTab !== tab) {
      persistActiveRightTabScroll();
    }
    if (tab === "files") {
      cancelPendingWorkspaceFileLoad();
      wkDisposeMedia(state.openFile);
      state.openFile = null;
      state.openFileHighlight = null;
      state.fileEditing = false;
    }
    ensureRightPanelTab(tab, { activate: true });
    localStorage.setItem("lmcp_ui_right_tab", tab);
    patchRightPane();
    await syncRightPanelForSession();
    syncLiveSubscription();
    if (tab === "shell") {
      focusShellTerminalInput();
    }
    return;
  }

  if (action === "toggle-combo") {
    const combo = actionEl.dataset.combo || "";
    const isPlusGroup = combo === "plus" && (state.openCombo === "plus" || state.openCombo === "mention" || state.openCombo === "skills");
    if (state.openCombo === combo || isPlusGroup) {
      state.openCombo = "";
      state.openComboFromPlus = false;
      state.comboQuery = "";
      render();
      return;
    }
    state.openCombo = combo;
    state.openComboFromPlus = false;
    state.comboQuery = "";
    state.ringPopoverOpen = false;
    state.ringPopoverPinned = false;
    if (combo === "skills" && !state.skillsLoaded) {
      await ensureSkillsLoaded();
    }
    if (combo === "composer-ag-perm") {
      void ensureAntigravityPermissionsLoaded({ force: true });
    }
    if (combo === "composer-model" && state.activeDetail?.engine) {
      const cat = resolveEngineCatalog(state.activeDetail.engine);
      if (
        state.activeDetail.engine === "antigravity" &&
        !state.modelsLoading &&
        (!cat?.models || cat.models.length === 0 || Boolean(cat.modelsIncomplete))
      ) {
        state.modelsAutoRefreshed = true;
        void refreshModelsCatalog({ refresh: false });
      }
    }
    if (combo === "create-model" && state.createEngine) {
      const cat = resolveEngineCatalog(state.createEngine);
      if (
        !state.modelsLoading &&
        (!cat?.models || cat.models.length === 0 || Boolean(cat.modelsIncomplete))
      ) {
        void refreshModelsCatalog({ refresh: false });
      }
    }
    render();
    return;
  }

  if (action === "pick-ag-perm-preset") {
    const preset = String(actionEl.dataset.preset || "").trim();
    const detail = state.activeDetail;
    if (!preset || !detail?.engine || state.agPermSaving) return;
    state.agPermSaving = true;
    state.openCombo = "";
    render();
    const res = await apiFetch("/api/ui/sessions/permission-mode", {
      method: "POST",
      body: JSON.stringify({
        id: detail.id || "",
        engine: detail.engine || "",
        mode: preset,
      }),
    });
    state.agPermSaving = false;
    if (res.ok && res.data?.ok) {
      const eng = String(detail.engine || "").trim().toLowerCase();
      const key = detail.transport === "acp" ? detail.id || eng : eng;
      const prev = getEffectivePermModeState(detail);
      const nextMode = String(res.data.mode || preset);
      state.permModeByKey.set(key, { ...prev, available: true, mode: nextMode, loadedAt: Date.now() });
      if (eng === "antigravity") {
        state.agPermPreset = nextMode;
        state.agPermAvailable = true;
        state.agPermLoadedAt = Date.now();
      }
      const matchedOpt = (prev.options || []).find((o) => o.id === nextMode) || null;
      const tpl = UI_COPY.session.permModeUpdated || UI_COPY.session.agPermUpdated || "Permission mode set to {preset}";
      pushToast(tpl.replace("{preset}", resolvePermOptionLabel(matchedOpt, nextMode)));
    } else {
      pushToast(res.data?.error || UI_COPY.session.permModeFailed || UI_COPY.session.agPermFailed || "Failed to update permission mode", true);
    }
    render();
    return;
  }

  if (action === "plus-upload-file") {
    dismissOpenComboInPlace();
    const inp = document.getElementById("composer-file-input");
    if (inp) {
      inp.value = "";
      inp.click();
    }
    return;
  }

  if (action === "plus-open-mention") {
    state.openCombo = "mention";
    state.openComboFromPlus = true;
    state.comboQuery = "";
    render();
    await loadMentionFiles(getActiveWorkspaceCwd(), "");
    return;
  }

  if (action === "plus-open-skills") {
    state.openCombo = "skills";
    state.openComboFromPlus = true;
    state.comboQuery = "";
    if (!state.skillsLoaded) await ensureSkillsLoaded();
    render();
    return;
  }

  if (action === "plus-open-env-secret" || action === "open-env-secret-from-sniff") {
    if (!getActiveWorkspaceCwd()) return;
    dismissOpenComboInPlace();
    openEnvSecretModal();
    return;
  }

  if (action === "dismiss-env-secret-sniff") {
    const sid = state.activeDetail?.id;
    if (sid) {
      const matched = resolveComposerSecretBannerState(state.activeDetail);
      if (matched?.secretHash) {
        let set = state.dismissedSecretHashesBySession.get(sid);
        if (!set) {
          set = new Set();
          state.dismissedSecretHashesBySession.set(sid, set);
        }
        set.add(matched.secretHash);
      }
      patchComposerSecretBanner();
    }
    return;
  }

  if (action === "toggle-env-secret-visibility") {
    state.envSecretVisible = !state.envSecretVisible;
    const inp = document.getElementById("env-secret-value-input");
    const wb = wbCopy();
    if (inp) {
      inp.type = state.envSecretVisible ? "text" : "password";
      inp.focus();
    }
    const label = state.envSecretVisible ? wb.envSecretHide || "Hide secret" : wb.envSecretShow || "Show secret";
    actionEl.innerHTML = state.envSecretVisible ? ICONS.eyeOff : ICONS.eye;
    actionEl.setAttribute("aria-label", label);
    actionEl.title = label;
    return;
  }

  if (action === "plus-back-menu") {
    state.openCombo = "plus";
    state.openComboFromPlus = false;
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "mention-open-dir") {
    const rel = actionEl.dataset.rel || "";
    state.comboQuery = "";
    await loadMentionFiles(state.mentionCwd || getActiveWorkspaceCwd(), rel);
    return;
  }

  if (action === "mention-go-up") {
    const parts = String(state.mentionSub || "").split("/").filter(Boolean);
    parts.pop();
    state.comboQuery = "";
    await loadMentionFiles(state.mentionCwd || getActiveWorkspaceCwd(), parts.join("/"));
    return;
  }

  if (action === "pick-mention-file") {
    const rel = actionEl.dataset.rel || "";
    const sid = state.activeDetail?.id || "";
    if (rel && sid) {
      const cur = String(state.draftBySession.get(sid) || "");
      const trimmedTail = cur.replace(/(^|\s)@$/, "$1");
      state.draftBySession.set(sid, trimmedTail);
      appendToComposerDraft(`\`@${rel}\` `);
    }
    dismissOpenComboInPlace();
    return;
  }

  if (action === "remove-attachment") {
    const localId = actionEl.dataset.localId || "";
    const sid = state.activeDetail?.id || "";
    if (!localId || !sid) return;
    const prev = state.attachmentsBySession.get(sid) || [];
    const target = prev.find((a) => a.localId === localId);
    if (target?.localPreviewUrl) {
      try { URL.revokeObjectURL(target.localPreviewUrl); } catch {}
    }
    state.attachmentsBySession.set(sid, prev.filter((a) => a.localId !== localId));
    patchComposerAttachmentTray();
    patchComposerSendButton();
    return;
  }

  if (action === "remove-snippet") {
    const snipId = actionEl.dataset.snippetId || "";
    const sid = state.activeDetail?.id || "";
    if (!snipId || !sid) return;
    const prev = state.pastedSnippetsBySession.get(sid) || [];
    state.pastedSnippetsBySession.set(sid, prev.filter((s) => s.id !== snipId));
    patchComposerAttachmentTray();
    patchComposerSendButton();
    return;
  }

  if (action === "toggle-snippet-preview") {
    const snipId = actionEl.dataset.snippetId || "";
    const sid = state.activeDetail?.id || "";
    if (!snipId || !sid) return;
    const prev = state.pastedSnippetsBySession.get(sid) || [];
    state.pastedSnippetsBySession.set(
      sid,
      prev.map((s) => (s.id === snipId ? { ...s, expanded: !s.expanded } : { ...s, expanded: false }))
    );
    patchComposerAttachmentTray();
    return;
  }

  if (action === "toggle-ring-popover") {
    state.ringPopoverPinned = !state.ringPopoverPinned;
    state.ringPopoverOpen = state.ringPopoverPinned;
    if (state.ringPopoverOpen) {
      dismissOpenComboInPlace();
      if (!state.quotaData && !state.quotaLoading) {
        void loadQuotaOverview({ refresh: false });
      }
    }
    patchRingWrapOnly();
    return;
  }

  if (action === "close-composer-popover") {
    dismissOpenComboInPlace();
    return;
  }

  if (action === "filter-engine" || action === "filter-project") {
    const isEng = action === "filter-engine";
    const val = isEng ? actionEl.dataset.engine || "all" : actionEl.dataset.project || "all";
    const list = isEng ? [...state.engineFilters] : [...state.projectFilters];
    let next = [];
    if (val !== "all") {
      const idx = list.indexOf(val);
      next = idx >= 0 ? list.filter((x) => x !== val) : [...list, val];
    }
    if (isEng) state.engineFilters = next;
    else state.projectFilters = next;
    syncLegacyFilterMirrors();

    const rootCombo = document.querySelector(`[data-combo-root="${isEng ? "engine" : "project"}"]`);
    if (rootCombo) {
      const listEl = rootCombo.querySelector("#combo-list-region");
      if (listEl) listEl.innerHTML = renderComboListMarkup(isEng ? "engine" : "project");
      const trigText = rootCombo.querySelector(".combo-trigger-text");
      const summ = isEng ? getEngineTriggerSummary() : getProjectTriggerSummary();
      if (trigText) {
        trigText.innerHTML = `<span>${esc(summ.label)}</span>${Number(summ.count) > 0 || isEng ? `<span class="combo-trigger-count">${esc(summ.count)}</span>` : ""}`;
      }
      const pop = rootCombo.querySelector("[data-combo-popover]");
      if (pop) {
        const prevFoot = pop.querySelector(".combo-foot");
        if (next.length > 0) {
          const footHtml = `<div class="combo-foot"><span class="combo-foot-meta">${esc(summ.label)}</span><button type="button" class="btn btn-ghost btn-compact" data-action="clear-combo-filter" data-combo="${isEng ? "engine" : "project"}">${esc(UI_COPY.session.clearFilter || "Clear")}</button></div>`;
          if (prevFoot) prevFoot.outerHTML = footHtml;
          else pop.insertAdjacentHTML("beforeend", footHtml);
        } else if (prevFoot) {
          prevFoot.remove();
        }
      }
    }
    resetProjectOrderAnchor();
    patchSessionListOnly({ force: true });
    clearTimeout(filterRefreshTimer);
    filterRefreshTimer = setTimeout(() => {
      void refreshSessionsSlice();
    }, 90);
    return;
  }

  if (action === "clear-combo-filter") {
    const kind = actionEl.dataset.combo || "";
    if (kind === "engine") state.engineFilters = [];
    if (kind === "project") state.projectFilters = [];
    syncLegacyFilterMirrors();
    state.openCombo = "";
    state.comboQuery = "";
    resetProjectOrderAnchor();
    patchSessionListOnly({ force: true });
    const comboEl = document.getElementById("filter-combos-region");
    if (comboEl) comboEl.innerHTML = renderFilterCombosMarkup();
    await refreshSessionsSlice();
    return;
  }

  if (action === "toggle-list-pause") {
    state.listRefreshPaused = !state.listRefreshPaused;
    patchListPauseButtonOnly();
    if (!state.listRefreshPaused) {
      resetProjectOrderAnchor();
      flushPendingListUpdates({ force: true });
      void refreshSessionsSlice();
    }
    return;
  }

  if (action === "toggle-batch-mode") {
    state.batchMode = !state.batchMode;
    if (!state.batchMode) {
      state.selectedBatchIds.clear();
      state.lastBatchAnchorId = "";
    }
    render();
    return;
  }

  if (action === "batch-select-all") {
    for (const s of getFilteredSessions()) {
      state.selectedBatchIds.add(s.id);
    }
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "batch-clear") {
    state.selectedBatchIds.clear();
    state.lastBatchAnchorId = "";
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "batch-copy-links" || action === "batch-copy-summary") {
    const picked = state.sessions.filter((s) => state.selectedBatchIds.has(s.id));
    if (picked.length === 0) return;
    const text =
      action === "batch-copy-links"
        ? picked.map((s) => `${window.location.origin}${buildSessionUrl(s)}`).join("\n")
        : picked
            .map(
              (s) =>
                `- [${engineLabel(s.engine)}] ${s.title || UI_COPY.session.untitled}${s.cwd ? ` (${shortPath(s.cwd)})` : ""}\n  ${window.location.origin}${buildSessionUrl(s)}`
            )
            .join("\n");
    const ok = await copyPlainText(text);
    if (ok) {
      pushToast((UI_COPY.session.batchCopiedToast || "Copied {count} sessions").replace("{count}", String(picked.length)));
    }
    return;
  }

  if (action === "batch-hide") {
    const count = state.selectedBatchIds.size;
    if (count === 0) return;
    for (const id of state.selectedBatchIds) {
      state.hiddenSessionIds.add(id);
    }
    writeJsonStorage(HIDDEN_SESSIONS_KEY, Array.from(state.hiddenSessionIds));
    state.selectedBatchIds.clear();
    state.lastBatchAnchorId = "";
    state.batchMode = false;
    pushToast((UI_COPY.session.batchHiddenToast || "Hid {count} sessions").replace("{count}", String(count)));
    render();
    return;
  }

  if (action === "batch-unhide-all") {
    state.hiddenSessionIds.clear();
    writeJsonStorage(HIDDEN_SESSIONS_KEY, []);
    pushToast(UI_COPY.session.batchRestoredToast || "Restored all hidden sessions");
    render();
    return;
  }

  if (action === "load-older-turns") {
    if (state.selectedId) {
      await loadOlderTurns(state.selectedId, { manual: true });
    }
    return;
  }

  if (action === "set-session-view") {
    const nextView = actionEl.dataset.view === "recent" ? "recent" : "projects";
    if (state.sessionView !== nextView) {
      state.sessionView = nextView;
      state.visibleRecentLimit = 40;
      state.visibleProjectGroupLimit = 20;
      state.projectItemWindow.clear();
      localStorage.setItem("lmcp_ui_session_view", nextView);
      resetProjectOrderAnchor();
      for (const b of document.querySelectorAll('[data-action="set-session-view"]')) {
        b.classList.toggle("is-active", b.dataset.view === nextView);
      }
      if (!patchSessionListOnly({ force: true })) {
        render();
      } else {
        bindSessionListSentinelObserver(document.getElementById("session-list-region"));
      }
      void refreshSessionsSlice().then(() => {
        patchSessionListOnly({ force: true });
        bindSessionListSentinelObserver(document.getElementById("session-list-region"));
      });
    }
    return;
  }

  if (action === "toggle-project-section") {
    const key = actionEl.dataset.projectKey || "";
    if (!key) return;
    const grp = state.stats?.projectGroups?.find((g) => g.key === key);
    const loadedItems = state.sessions.filter((s) => (s.projectKey || "__ungrouped__") === key);
    const currentlyOpen = state.expandedProjects.has(key)
      ? Boolean(state.expandedProjects.get(key))
      : loadedItems.length > 0 || Boolean(grp?.runningCount);
    const nextOpen = !currentlyOpen;
    state.expandedProjects.set(key, nextOpen);
    patchLiveRegions({ forceList: true });
    if (nextOpen && loadedItems.length === 0 && grp && grp.totalCount > 0) {
      await loadMoreProjectSessions(key, 10);
    }
    return;
  }

  if (action === "load-more-project") {
    const key = actionEl.dataset.projectKey || "";
    if (!key) return;
    const grp = state.stats?.projectGroups?.find((g) => g.key === key);
    const defaultCap = grp?.isUngrouped ? 20 : 12;
    const curCap = Math.max(defaultCap, Number(state.projectItemWindow.get(key) || defaultCap));
    const loadedInProj = state.sessions.filter((s) => (s.projectKey || "__ungrouped__") === key).length;
    state.projectItemWindow.set(key, curCap + 20);
    if (loadedInProj > curCap) {
      patchSessionListOnly({ force: true });
    } else {
      await loadMoreProjectSessions(key, 15);
    }
    return;
  }

  if (action === "load-more-recent") {
    await loadMoreRecentSessions();
    return;
  }

  if (action === "pick-create-engine") {
    state.createEngine = actionEl.dataset.engine || state.createEngine;
    syncCreateModelSelection(state.createEngine, { resetFromSaved: true });
    state.openCombo = "";
    state.comboQuery = "";
    render();
    const cat = resolveEngineCatalog(state.createEngine);
    if (!cat || !Array.isArray(cat.models) || cat.models.length === 0 || cat.modelsIncomplete) {
      void refreshModelsCatalog({ refresh: false });
    }
    return;
  }

  if (action === "refresh-create-models") {
    await refreshModelsCatalog({ refresh: true });
    return;
  }

  if (action === "pick-create-cwd") {
    state.createCwd = actionEl.dataset.path || state.createCwd;
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "pick-create-model") {
    const eng = state.createEngine;
    const nextModel = actionEl.dataset.model || "";
    state.createModel = nextModel;
    setSavedModelPref(eng, nextModel);
    if (eng === "antigravity") {
      state.createEffort = "";
      setSavedEffortPref(eng, "");
    }
    const cat = resolveEngineCatalog(eng);
    const efforts = resolveEffortOptionsForEngine(eng, nextModel || cat?.defaultModel || "");
    if (state.createEffort && !efforts.includes(state.createEffort)) {
      state.createEffort = "";
      setSavedEffortPref(eng, "");
    }
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "pick-create-effort") {
    const eng = state.createEngine;
    const nextEff = actionEl.dataset.effort || "";
    if (eng === "antigravity" && nextEff) {
      const cs = resolveCreateModelState(eng);
      const normId = normalizeModelIdForCatalog(eng, cs.activeModelId);
      const baseId = normId.replace(/-(max|xhigh|high|medium|low|none)$/i, "");
      const sibling = cs.models.find((m) => normalizeModelIdForCatalog(eng, m?.id) === `${baseId}-${nextEff}`);
      if (sibling) {
        state.createModel = sibling.id;
        state.createEffort = "";
        setSavedModelPref(eng, sibling.id);
        setSavedEffortPref(eng, "");
      } else {
        state.createEffort = nextEff;
        setSavedEffortPref(eng, nextEff);
      }
    } else {
      state.createEffort = nextEff;
      setSavedEffortPref(eng, nextEff);
    }
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "pick-composer-model" && state.activeDetail) {
    const eng = state.activeDetail.engine;
    const nextModel = actionEl.dataset.model || "";
    state.pendingHandoffTargetBySession.delete(state.activeDetail.id);
    setSavedModelPref(eng, nextModel);
    if (eng === "antigravity") setSavedEffortPref(eng, "");
    const efforts = resolveEffortOptionsForEngine(eng, nextModel);
    const curEff = getSavedEffortPref(eng);
    if (curEff && !efforts.includes(curEff)) {
      setSavedEffortPref(eng, "");
    }
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "pick-handoff-engine" && state.activeDetail) {
    const sid = state.activeDetail.id;
    const nextEng = String(actionEl.dataset.engine || "").trim().toLowerCase();
    const nextModel = String(actionEl.dataset.model || "").trim();
    if (nextEng && nextEng !== String(state.activeDetail.engine || "").toLowerCase()) {
      state.pendingHandoffTargetBySession.set(sid, {
        engine: nextEng,
        model: nextModel,
        effort: "",
      });
    } else {
      state.pendingHandoffTargetBySession.delete(sid);
    }
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "clear-handoff-target" && state.activeDetail) {
    state.pendingHandoffTargetBySession.delete(state.activeDetail.id);
    render();
    return;
  }

  if (action === "open-quota-handoff-picker" && state.activeDetail) {
    const sid = state.activeDetail.id;
    const restorePrompt = String(actionEl.dataset.restorePrompt || "").trim();
    if (restorePrompt && !String(state.draftBySession.get(sid) || "").trim()) {
      state.draftBySession.set(sid, restorePrompt);
    }
    state.openCombo = "composer-model";
    state.comboQuery = "";
    render();
    requestAnimationFrame(() => {
      const inp = document.getElementById("composer-input");
      if (inp && restorePrompt && !inp.value.trim()) {
        inp.value = restorePrompt;
        autoResizeComposer(inp);
      }
      const sec = document.querySelector('[data-combo-popover="composer-model"] .composer-cross-engine-section');
      if (sec) sec.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    return;
  }

  if (action === "inspect-handoff-segment") {
    const segKey = String(actionEl.dataset.segmentKey || "").trim();
    if (!segKey) return;
    const returnKey = state.selectedId || segKey;
    state.rawSegmentViewBySession.set(segKey, { segmentKey: segKey, returnKey });
    state.selectedId = segKey;
    void fetchSessionDetail(segKey, { forceFresh: true, rawSegment: true }).then(() => {
      render();
    });
    return;
  }

  if (action === "return-handoff-chain") {
    const curId = state.selectedId || state.activeDetail?.id || "";
    const meta = state.rawSegmentViewBySession.get(curId);
    state.rawSegmentViewBySession.delete(curId);
    const targetKey = meta?.returnKey || curId;
    if (targetKey) {
      state.selectedId = targetKey;
      void fetchSessionDetail(targetKey, { forceFresh: true, rawSegment: false }).then(() => {
        render();
      });
    } else {
      render();
    }
    return;
  }

  if (action === "pick-composer-effort" && state.activeDetail) {
    const eng = state.activeDetail.engine;
    const nextEff = actionEl.dataset.effort || "";
    if (eng === "antigravity" && nextEff) {
      const ms = resolveComposerModelState(state.activeDetail);
      const normId = normalizeModelIdForCatalog(eng, ms.activeModelId);
      const baseId = normId.replace(/-(max|xhigh|high|medium|low|none)$/i, "");
      const sibling = ms.models.find((m) => normalizeModelIdForCatalog(eng, m?.id) === `${baseId}-${nextEff}`);
      if (sibling) {
        setSavedModelPref(eng, sibling.id);
        setSavedEffortPref(eng, "");
      } else {
        setSavedEffortPref(eng, nextEff);
      }
    } else {
      setSavedEffortPref(eng, nextEff);
    }
    const pop = document.querySelector('[data-combo-popover="composer-model"]');
    if (pop) {
      const listEl = pop.querySelector("#combo-list-region");
      if (listEl && eng === "antigravity") {
        const prevTop = listEl.scrollTop;
        listEl.innerHTML = renderComboListMarkup("composer-model");
        listEl.scrollTop = prevTop;
      }
      const effWrap = pop.querySelector(".composer-effort-section");
      if (effWrap) effWrap.outerHTML = renderComposerEffortSegmentedMarkup(state.activeDetail);
      const modelBtn = document.querySelector('#composer-form [data-combo="composer-model"]');
      if (modelBtn) {
        const tmp = document.createElement("div");
        tmp.innerHTML = renderComposerModelSelectorsMarkup(state.activeDetail);
        const nextBtn = tmp.querySelector('[data-combo="composer-model"]');
        if (nextBtn) modelBtn.outerHTML = nextBtn.outerHTML;
      }
      positionComposerPopovers();
    } else {
      render();
    }
    return;
  }

  if (action === "toggle-skill-item") {
    const sk = actionEl.dataset.skill || "";
    const sid = state.activeDetail?.id || "";
    if (!sk || !sid) return;
    const prev = state.selectedSkillsBySession.get(sid) || [];
    const next = prev.includes(sk) ? prev.filter((x) => x !== sk) : [...prev, sk];
    state.selectedSkillsBySession.set(sid, next);
    if (String(state.draftBySession.get(sid) || "").trim() === "/") {
      state.draftBySession.set(sid, "");
    }
    const listEl = document.getElementById("combo-list-region");
    const prevTop = listEl ? listEl.scrollTop : 0;
    render();
    const nextList = document.getElementById("combo-list-region");
    if (nextList) nextList.scrollTop = prevTop;
    return;
  }

  if (action === "toggle-capability-item") {
    const capId = actionEl.dataset.cap || "";
    const sid = state.activeDetail?.id || "";
    if (!capId || !sid) return;
    const prev = state.selectedCapabilitiesBySession.get(sid) || [];
    const next = prev.includes(capId) ? prev.filter((x) => x !== capId) : [...prev, capId];
    state.selectedCapabilitiesBySession.set(sid, next);
    const listEl = document.getElementById("combo-list-region");
    const prevTop = listEl ? listEl.scrollTop : 0;
    render();
    const nextList = document.getElementById("combo-list-region");
    if (nextList) nextList.scrollTop = prevTop;
    return;
  }

  if (action === "remove-skill-chip") {
    const sk = actionEl.dataset.skill || "";
    const sid = state.activeDetail?.id || "";
    if (!sk || !sid) return;
    const prev = state.selectedSkillsBySession.get(sid) || [];
    state.selectedSkillsBySession.set(sid, prev.filter((x) => x !== sk));
    render();
    return;
  }

  if (action === "remove-capability-chip") {
    const capId = actionEl.dataset.cap || "";
    const sid = state.activeDetail?.id || "";
    if (!capId || !sid) return;
    const prev = state.selectedCapabilitiesBySession.get(sid) || [];
    state.selectedCapabilitiesBySession.set(sid, prev.filter((x) => x !== capId));
    render();
    return;
  }

  if (action === "toggle-preset-item") {
    const presetId = actionEl.dataset.preset || "";
    const sid = state.activeDetail?.id || "";
    if (!presetId || !sid) return;
    const prev = state.selectedPresetsBySession.get(sid) || [];
    const next = prev.includes(presetId) ? prev.filter((x) => x !== presetId) : [...prev, presetId];
    state.selectedPresetsBySession.set(sid, next);
    const listEl = document.getElementById("combo-list-region");
    const prevTop = listEl ? listEl.scrollTop : 0;
    render();
    const nextList = document.getElementById("combo-list-region");
    if (nextList) nextList.scrollTop = prevTop;
    return;
  }

  if (action === "remove-preset-chip") {
    const presetId = actionEl.dataset.preset || "";
    const sid = state.activeDetail?.id || "";
    if (!presetId || !sid) return;
    const prev = state.selectedPresetsBySession.get(sid) || [];
    state.selectedPresetsBySession.set(sid, prev.filter((x) => x !== presetId));
    render();
    return;
  }

  if (action === "quote-selection") {
    const quoted = state.quoteText;
    hideQuotePill();
    try { window.getSelection()?.removeAllRanges?.(); } catch {}
    if (!quoted) return;
    const block = quoted
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    appendToComposerDraft(`${block}\n\n`);
    pushToast(wbCopy().quotedToast || "Quoted");
    return;
  }

  if (action === "files-open-dir") {
    const rel = actionEl.dataset.rel || "";
    await loadWorkspaceFiles(state.filesCwd || getActiveWorkspaceCwd(), rel);
    return;
  }

  if (action === "files-go-up") {
    const parts = String(state.filesSub || "").split("/").filter(Boolean);
    parts.pop();
    await loadWorkspaceFiles(state.filesCwd || getActiveWorkspaceCwd(), parts.join("/"));
    return;
  }

  if (action === "files-refresh") {
    await loadWorkspaceFiles(state.filesCwd || getActiveWorkspaceCwd(), state.filesSub, { preserveScroll: true });
    return;
  }

  if (action === "files-start-create-file") {
    startWorkspaceCreate("file");
    return;
  }

  if (action === "files-start-create-dir") {
    startWorkspaceCreate("dir");
    return;
  }

  if (action === "files-cancel-create") {
    state.filesCreatingKind = "";
    state.filesCreateDraft = "";
    state.filesCreateError = "";
    state.filesCreateBusy = false;
    patchRightPane();
    return;
  }

  if (action === "files-toggle-select-mode") {
    state.filesCreatingKind = "";
    state.filesCreateDraft = "";
    state.filesCreateError = "";
    state.filesSelectMode = !state.filesSelectMode;
    state.filesSelectedPaths.clear();
    state.filesLastSelectAnchor = "";
    patchRightPane();
    return;
  }

  if (action === "files-toggle-select") {
    const targetPath = actionEl.dataset.path || "";
    if (!targetPath) return;
    if (e.shiftKey && state.filesLastSelectAnchor && state.filesLastSelectAnchor !== targetPath) {
      const paths = state.filesEntries.map((ent) => ent.path);
      const a = paths.indexOf(state.filesLastSelectAnchor);
      const b = paths.indexOf(targetPath);
      if (a >= 0 && b >= 0) {
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        const shouldSelect = !state.filesSelectedPaths.has(targetPath);
        for (let idx = start; idx <= end; idx += 1) {
          if (shouldSelect) state.filesSelectedPaths.add(paths[idx]);
          else state.filesSelectedPaths.delete(paths[idx]);
        }
        state.filesLastSelectAnchor = targetPath;
        patchRightPane();
        return;
      }
    }
    if (state.filesSelectedPaths.has(targetPath)) {
      state.filesSelectedPaths.delete(targetPath);
    } else {
      state.filesSelectedPaths.add(targetPath);
    }
    state.filesLastSelectAnchor = targetPath;
    patchRightPane();
    return;
  }

  if (action === "files-select-all") {
    for (const ent of state.filesEntries) {
      if (ent?.path) state.filesSelectedPaths.add(ent.path);
    }
    patchRightPane();
    return;
  }

  if (action === "files-select-clear") {
    state.filesSelectedPaths.clear();
    state.filesLastSelectAnchor = "";
    patchRightPane();
    return;
  }

  if (action === "files-batch-cite") {
    const selected = state.filesEntries.filter((ent) => state.filesSelectedPaths.has(ent.path) && ent.relPath);
    if (selected.length > 0) {
      const refs = selected.map((ent) => `\`@${ent.relPath}\``).join(" ");
      appendToComposerDraft(`${refs} `);
      pushToast(wbCopy().quotedToast || "Inserted");
    }
    return;
  }

  if (action === "files-delete-one") {
    const targetPath = actionEl.dataset.path || "";
    const relPath = actionEl.dataset.rel || "";
    const name = actionEl.dataset.name || "";
    const kind = actionEl.dataset.kind === "dir" ? "dir" : "file";
    if (targetPath) {
      openWorkspaceDeleteConfirm([{ path: targetPath, relPath: relPath || name, name: name || relPath, kind }]);
    }
    return;
  }

  if (action === "files-delete-open") {
    const f = state.openFile;
    if (f?.path) {
      openWorkspaceDeleteConfirm([{ path: f.path, relPath: f.relPath || f.name, name: f.name, kind: "file" }]);
    }
    return;
  }

  if (action === "files-delete-selected") {
    const selected = state.filesEntries
      .filter((ent) => state.filesSelectedPaths.has(ent.path))
      .map((ent) => ({ path: ent.path, relPath: ent.relPath || ent.name, name: ent.name, kind: ent.kind }));
    if (selected.length > 0) {
      openWorkspaceDeleteConfirm(selected);
    }
    return;
  }

  if (action === "files-confirm-delete") {
    await confirmWorkspaceDelete();
    return;
  }

  if (action === "open-file-link") {
    const filePath = actionEl.dataset.filePath || "";
    const line = Number(actionEl.dataset.fileLine || 0) || 0;
    const endLine = Number(actionEl.dataset.fileEndLine || 0) || 0;
    if (filePath) {
      const insideMdPreview = Boolean(actionEl.closest(".wb-md-preview"));
      const cwdOverride = insideMdPreview && state.openFile?.path ? parentDirOfPath(state.openFile.path) : "";
      await openWorkspaceFile(filePath, "", { line, endLine, openRightPanel: true, cwdOverride });
    }
    return;
  }

  if (action === "file-set-mode") {
    const mode = actionEl.dataset.mode === "source" ? "source" : "preview";
    if (state.openFile) {
      if (mode === "preview" && state.openFile.partial && state.openFile.fullPreviewAllowed) {
        await expandOpenWorkspaceFileFull({ preferredMode: "preview" });
        return;
      }
      state.fileEditing = false;
      state.fileViewMode = mode;
      persistActiveRightWorkspaceState();
      patchRightPane();
    }
    return;
  }

  if (action === "file-load-more") {
    const dir = actionEl.dataset.dir === "up" ? "up" : "down";
    await loadWorkspaceFileMore(dir);
    return;
  }

  if (action === "file-expand-full") {
    await expandOpenWorkspaceFileFull();
    return;
  }

  if (action === "file-jump-line") {
    const inputEl = document.getElementById("wb-file-jump-input");
    await jumpOpenWorkspaceFileToLine(inputEl?.value || "");
    return;
  }

  if (action === "files-open-file") {
    const filePath = actionEl.dataset.path || "";
    const rel = actionEl.dataset.rel || "";
    if (filePath) await openWorkspaceFile(filePath, rel);
    return;
  }

  if (action === "files-back-list") {
    cancelPendingWorkspaceFileLoad();
    state.filesLoading = false;
    wkDisposeMedia(state.openFile);
    state.openFile = null;
    state.openFileHighlight = null;
    state.pendingRightScroll = null;
    state.fileEditing = false;
    ensureRightPanelTab("files", { activate: true });
    const projKey = state.filesProjectKey || getActiveWorkspaceProjectContextKey();
    if (projKey) {
      updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
        openFilePath: "",
        openFileRelPath: "",
        previewScrollTop: 0,
        previewScrollLeft: 0,
      });
    }
    const sessionCwd = getActiveWorkspaceCwd();
    const targetCwd = sessionCwd || state.filesCwd;
    const cwdChanged = Boolean(sessionCwd && state.filesCwd && sessionCwd !== state.filesCwd);
    const targetSub = cwdChanged ? "" : state.filesSub || "";
    if (cwdChanged) {
      state.filesCwd = targetCwd;
      state.filesSub = "";
    }
    const entriesMatchTarget =
      state.filesEntries.length > 0 &&
      state.filesEntriesCwd === targetCwd &&
      state.filesEntriesSub === targetSub;
    if (targetCwd && (!entriesMatchTarget || state.filesError)) {
      await loadWorkspaceFiles(targetCwd, targetSub);
      return;
    }
    patchRightPane();
    return;
  }

  if (action === "file-toggle-raw") {
    const wk = await ensureWorkspaceKit();
    wk.toggleImagePreviewChannel(state.openFile, {
      onUpdate: () => patchRightPane(),
    });
    return;
  }

  if (action === "file-start-edit") {
    if (state.openFile?.kind === "text") {
      if (state.openFile.partial && state.openFile.canEditFull) {
        await expandOpenWorkspaceFileFull({ startEditing: true });
        return;
      }
      if (state.openFile.editable && !state.openFile.partial) {
        state.fileEditing = true;
        state.fileDraft = String(state.openFile.content || "");
        patchRightPane();
        document.getElementById("file-editor-input")?.focus();
      }
    }
    return;
  }

  if (action === "file-cancel-edit") {
    state.fileEditing = false;
    state.fileDraft = String(state.openFile?.content || "");
    patchRightPane();
    return;
  }

  if (action === "file-save") {
    await saveOpenWorkspaceFile();
    return;
  }

  if (action === "insert-file-ref") {
    const ref = actionEl.dataset.ref || "";
    if (ref) {
      appendToComposerDraft(`\`@${ref}\` `);
      pushToast(wbCopy().quotedToast || "Inserted");
    }
    return;
  }

  if (action === "diff-refresh") {
    await loadWorkspaceDiff(getActiveWorkspaceCwd());
    return;
  }

  if (action === "diff-open-file") {
    const rel = actionEl.dataset.rel || "";
    const baseCwd = state.diffCwd || getActiveWorkspaceCwd();
    if (!rel || !baseCwd) return;
    const sep = baseCwd.includes("\\") ? "\\" : "/";
    const fullPath = `${baseCwd.replace(/[\\/]+$/, "")}${sep}${rel.replace(/\//g, sep)}`;
    state.rightTab = "files";
    localStorage.setItem("lmcp_ui_right_tab", "files");
    await openWorkspaceFile(fullPath, rel);
    return;
  }

  if (action === "shell-new") {
    await openNewShell();
    syncLiveSubscription();
    return;
  }

  if (action === "shell-select") {
    const sid = actionEl.dataset.shellId || "";
    if (!sid) return;
    state.activeShellId = sid;
    state.shellCompletions = null;
    syncLiveSubscription();
    await fetchShellOutput(sid, { full: !state.shellChunksById.has(sid) });
    patchRightPane();
    focusShellTerminalInput();
    return;
  }

  if (action === "shell-interrupt" && state.activeShellId) {
    await interruptActiveShell();
    focusShellTerminalInput();
    return;
  }

  if (action === "shell-clear" && state.activeShellId) {
    await clearActiveShell();
    focusShellTerminalInput();
    return;
  }

  if (action === "shell-copy" && state.activeShellId) {
    const chunks = state.shellChunksById.get(state.activeShellId) || [];
    const plain = stripAnsiControls(chunks.map((c) => c.data).join(""));
    const ok = await copyPlainText(plain);
    if (ok) pushToast(wbCopy().shellCopied || "Copied");
    return;
  }

  if (action === "shell-apply-completion") {
    const idx = Number(actionEl.dataset.idx);
    if (Number.isInteger(idx)) applyShellCompletionCandidate(idx);
    return;
  }

  if (action === "shell-quick-key") {
    const key = actionEl.dataset.key || "";
    if (key === "tab") await handleActiveShellTabComplete();
    else if (key === "esc") {
      if (state.shellCompletions) {
        state.shellCompletions = null;
        patchShellLiveLineOnly();
      } else {
        setShellDraftAndCaret("", 0);
      }
    } else if (key === "up") navigateShellHistory(-1);
    else if (key === "down") navigateShellHistory(1);
    else if (key === "ctrl-c") await interruptActiveShell();
    else if (key === "ctrl-d") await sendActiveShellEof();
    else if (key === "ctrl-l") await clearActiveShell();
    else if (key === "paste") await pasteIntoActiveShell();
    focusShellTerminalInput();
    return;
  }

  if (action === "shell-close" && state.activeShellId) {
    const closingId = state.activeShellId;
    await apiFetch("/api/ui/shell/close", {
      method: "POST",
      body: JSON.stringify({ id: closingId }),
    });
    state.shellChunksById.delete(closingId);
    state.shellSeqById.delete(closingId);
    state.shellCompletions = null;
    state.shells = state.shells.filter((s) => s.id !== closingId);
    state.activeShellId = state.shells[0]?.id || "";
    syncLiveSubscription();
    patchRightPane();
    return;
  }

  if (action === "clear-search") {
    state.searchQuery = "";
    resetProjectOrderAnchor();
    await refreshSessionsSlice();
    render();
    return;
  }

  if (action === "scroll-bottom") {
    scrollTimelineToBottom({ persist: true, smooth: true });
    return;
  }

  if (action === "retry-optimistic-msg" && state.activeDetail) {
    const optId = actionEl.dataset.optId || "";
    const sid = state.activeDetail.id;
    const removed = removeOptimisticMessage(sid, optId);
    if (removed) {
      const payload = removed.rawPayload || { prompt: removed.text };
      state.activeDetail = reconcileOptimisticWithServer(sid, state.activeDetail);
      await sendSessionPrompt(sid, payload.prompt || removed.text, {
        includeComposerExtras: false,
        overrideExtras: payload,
      });
    }
    return;
  }

  if (action === "restore-optimistic-draft" && state.activeDetail) {
    const optId = actionEl.dataset.optId || "";
    const sid = state.activeDetail.id;
    const removed = removeOptimisticMessage(sid, optId);
    if (removed) {
      const snap = removed.rawPayload?.restoreSnapshot || null;
      const restoreText = String(removed.rawPayload?.prompt || removed.text || "").trim();
      const existingDraft = String(state.draftBySession.get(sid) || "").trim();
      const mergedDraft = existingDraft ? `${restoreText}\n${existingDraft}` : restoreText;
      state.draftBySession.set(sid, mergedDraft);
      if (snap) {
        if (Array.isArray(snap.skills)) state.selectedSkillsBySession.set(sid, [...snap.skills]);
        if (Array.isArray(snap.capabilities)) state.selectedCapabilitiesBySession.set(sid, [...snap.capabilities]);
        if (Array.isArray(snap.presets)) state.selectedPresetsBySession.set(sid, [...snap.presets]);
        if (Array.isArray(snap.attachments) && snap.attachments.length > 0) {
          const curAtts = getSessionAttachments(sid);
          const seenAtt = new Set(curAtts.map((a) => a.id).filter(Boolean));
          state.attachmentsBySession.set(sid, [
            ...curAtts,
            ...snap.attachments.filter((a) => !a.id || !seenAtt.has(a.id)),
          ]);
        }
        if (Array.isArray(snap.snippets) && snap.snippets.length > 0) {
          const curSnips = getSessionSnippets(sid);
          state.pastedSnippetsBySession.set(sid, [...curSnips, ...snap.snippets]);
        }
      }
      if (removed.rawPayload?.clientMsgId) {
        const nextSig = computeSendPayloadSig(
          mergedDraft,
          getSessionAttachments(sid),
          getSessionSnippets(sid),
          state.selectedSkillsBySession.get(sid) || [],
          state.selectedCapabilitiesBySession.get(sid) || [],
          state.selectedPresetsBySession.get(sid) || []
        );
        state.pendingClientMsgBySession.set(sid, {
          clientMsgId: removed.rawPayload.clientMsgId,
          sig: nextSig,
        });
      }
      state.activeDetail = reconcileOptimisticWithServer(sid, state.activeDetail);
      putDetailCache(sid, { session: state.activeDetail });
      const inp = document.getElementById("composer-input");
      if (inp) {
        inp.value = mergedDraft;
        autoResizeComposer(inp);
        inp.focus();
      }
      patchComposerAttachmentTray();
      patchLiveRegions({ timelineChanged: true });
      patchComposerSendButton();
    }
    return;
  }

  if (action === "dismiss-optimistic-msg" && state.activeDetail) {
    const optId = actionEl.dataset.optId || "";
    const sid = state.activeDetail.id;
    if (removeOptimisticMessage(sid, optId)) {
      state.activeDetail = reconcileOptimisticWithServer(sid, state.activeDetail);
      putDetailCache(sid, { session: state.activeDetail });
      patchLiveRegions({ timelineChanged: true });
    }
    return;
  }

  if (action === "dismiss-toast") {
    const tid = actionEl.dataset.toastId || "";
    if (tid) dismissToast(tid);
    return;
  }

  if (action === "reload-ui-version") {
    uiVersionReloading = true;
    window.location.reload();
    return;
  }

  if (action === "copy-raw") {
    const raw = actionEl.dataset.copy || "";
    const ok = await copyPlainText(raw);
    if (ok) pushToast(UI_COPY.session.copiedText);
    return;
  }

  if (action === "logout") {
    clearBootSnapshot(getSafeLocalStorage(), collectBootSnapshotHints());
    await apiFetch("/api/ui/logout", { method: "POST" });
    stopLiveTransport();
    abortOlderLoad();
    detailCache.clear();
    roomDetailCache.clear();
    markdownHtmlCache.clear();
    state.optimisticMessagesBySession.clear();
    state.openedSessions.clear();
    state.hasUnreadBelow = false;
    state.batchMode = false;
    state.selectedBatchIds.clear();
    state.authenticated = false;
    state.activeDetail = null;
    const bridge = getMobileBridge();
    if (bridge && typeof bridge.onLogout === "function") {
      try {
        bridge.onLogout();
        return;
      } catch {}
    }
    window.location.reload();
    return;
  }

  if (action === "toggle-session-menu") {
    const id = actionEl.dataset.id || "";
    if (!id) return;
    if (state.sessionMenuId === id) {
      closeSessionActionMenu();
    } else {
      openSessionActionMenu(id, actionEl);
    }
    return;
  }

  if (action === "toggle-session-menu-copy") {
    state.sessionMenuCopyOpen = !state.sessionMenuCopyOpen;
    syncSessionActionMenuPortal();
    return;
  }

  if (action === "session-menu-rename") {
    const id = actionEl.dataset.id || state.sessionMenuId || "";
    closeSessionActionMenu({ skipPatch: true });
    if (id) startRenameSession(id, "sidebar");
    return;
  }

  if (action === "session-menu-pin") {
    const id = actionEl.dataset.id || state.sessionMenuId || "";
    closeSessionActionMenu({ skipPatch: true });
    if (id) await togglePinSession(id);
    return;
  }

  if (action === "session-menu-stop") {
    const id = actionEl.dataset.id || state.sessionMenuId || "";
    closeSessionActionMenu();
    if (id) await stopSessionById(id);
    return;
  }

  if (action === "session-menu-copy") {
    const id = actionEl.dataset.id || state.sessionMenuId || "";
    const kind = actionEl.dataset.copyKind || "title";
    closeSessionActionMenu();
    if (id) await copySessionField(id, kind);
    return;
  }

  if (action === "session-menu-archive") {
    const id = actionEl.dataset.id || state.sessionMenuId || "";
    closeSessionActionMenu({ skipPatch: true });
    if (id) await toggleArchiveSession(id);
    return;
  }

  if (action === "toggle-archived-view") {
    closeSessionActionMenu({ skipPatch: true });
    state.showArchived = !state.showArchived;
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "noop-rename-box") {
    return;
  }

  if (action === "start-rename-session") {
    const id = actionEl.dataset.id || "";
    const scope = actionEl.dataset.scope || "sidebar";
    if (id) startRenameSession(id, scope);
    return;
  }

  if (action === "commit-rename-session") {
    await commitRenameSession();
    return;
  }

  if (action === "cancel-rename-session") {
    cancelRenameSession();
    return;
  }

  if (action === "copy-session-title") {
    const id = actionEl.dataset.id || "";
    await copySessionField(id, "title");
    return;
  }

  if (action === "select-session") {
    const id = actionEl.dataset.id || "";
    if (!id) return;
    if (state.batchMode) {
      const visible = getFilteredSessions();
      if (e.shiftKey && state.lastBatchAnchorId) {
        const aIdx = visible.findIndex((s) => s.id === state.lastBatchAnchorId);
        const bIdx = visible.findIndex((s) => s.id === id);
        if (aIdx >= 0 && bIdx >= 0) {
          const [lo, hi] = aIdx <= bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
          for (let i = lo; i <= hi; i++) {
            state.selectedBatchIds.add(visible[i].id);
          }
          state.lastBatchAnchorId = id;
          patchSessionListOnly();
          return;
        }
      }
      if (state.selectedBatchIds.has(id)) state.selectedBatchIds.delete(id);
      else state.selectedBatchIds.add(id);
      state.lastBatchAnchorId = id;
      patchSessionListOnly();
      return;
    }

    await selectSessionById(id);
    return;
  }

  if (action === "preview-user-image") {
    const imgPath = actionEl.dataset.path || "";
    if (!isDrawerRightViewport() && imgPath) {
      await openWorkspaceFile(imgPath, "", { openRightPanel: true });
      return;
    }
    const src = actionEl.dataset.src || "";
    const alt = actionEl.dataset.alt || "";
    if (src) {
      state.lightboxImage = { src, alt };
      render();
    }
    return;
  }

  if (action === "open-user-attachment") {
    const filePath = actionEl.dataset.path || "";
    const fileUrl = actionEl.dataset.url || "";
    if (filePath) {
      await openWorkspaceFile(filePath, "", { openRightPanel: true });
    } else if (fileUrl) {
      window.open(fileUrl, "_blank", "noopener,noreferrer");
    }
    return;
  }

  if (action === "open-subagents-drawer") {
    await openSubagentInDrawer();
    return;
  }

  if (action === "select-subagent-drawer") {
    const targetId = actionEl.dataset.sessionId || "";
    if (targetId) {
      state.subagentDraft = "";
      await loadSubagentDrawerDetail(targetId);
    }
    return;
  }

  if (action === "refresh-subagent-drawer") {
    if (state.subagentSelectedId) {
      await loadSubagentDrawerDetail(state.subagentSelectedId);
    }
    return;
  }

  if (action === "promote-subagent-main") {
    const targetId = actionEl.dataset.sessionId || state.subagentSelectedId || "";
    if (targetId) await selectSessionById(targetId);
    return;
  }

  if (action === "send-subagent-followup") {
    const targetId = actionEl.dataset.sessionId || state.subagentSelectedId || "";
    const prompt = String(state.subagentDraft || "").trim();
    if (!targetId || !prompt || state.subagentSending) return;
    const clientMsgId = createClientMsgId();
    state.subagentSending = true;
    patchRightPane();
    let res = { ok: false, error: "" };
    try {
      res = await apiFetch("/api/ui/sessions/send", {
        method: "POST",
        timeoutMs: HTTP_WRITE_TIMEOUT_MS,
        body: JSON.stringify({ id: targetId, prompt, clientMsgId }),
      });
    } catch (err) {
      res = { ok: false, error: err?.message || UI_COPY.session.sendFailed || "Send failed" };
    } finally {
      state.subagentSending = false;
    }
    if (res.ok) {
      state.subagentDraft = "";
      await loadSubagentDrawerDetail(targetId, { silent: true });
    } else {
      pushToast(res.data?.error || res.error || UI_COPY.session.sendFailed || "Send failed", true);
      patchRightPane();
    }
    return;
  }

  if (action === "jump-session") {
    const targetId = actionEl.dataset.sessionId || "";
    const preferDrawer =
      actionEl.dataset.subagentDrawer === "1" ||
      (Boolean(actionEl.closest(".process-collab-strip")) && isChildSubagentOfActive(targetId));
    if (targetId && preferDrawer) {
      await openSubagentInDrawer(targetId);
      return;
    }
    if (targetId) await selectSessionById(targetId);
    return;
  }

  if (action === "open-tool-file") {
    const filePath = actionEl.dataset.path || "";
    if (filePath) await openToolFileInRightPanel(filePath);
    return;
  }

  if (action === "back-list") {
    enterBackToListState({ useRender: true });
    return;
  }

  if (action === "resume-active-session") {
    resumeActiveSession();
    return;
  }

  if (action === "toggle-process") {
    const key = actionEl.dataset.key || "";
    const wrap = actionEl.closest(".process-group");
    const currentlyOpen = wrap ? wrap.classList.contains("is-open") : false;
    state.userToggledGroups.set(key, {
      open: !currentlyOpen,
      updatedAt: Date.now(),
    });
    saveUserToggledGroups(state.userToggledGroups);
    patchLiveRegions({ timelineChanged: true, preserveScroll: true });
    return;
  }

  if (action === "toggle-step") {
    const key = actionEl.dataset.key || "";
    const sessionId = actionEl.dataset.sessionId || state.activeDetail?.id || "";
    const stepId = actionEl.dataset.stepId || "";
    const needsFetch = actionEl.dataset.needsFetch !== "0";
    const willOpen = !state.expandedStepDetails.has(key);
    if (willOpen) state.expandedStepDetails.add(key);
    else state.expandedStepDetails.delete(key);
    patchLiveRegions({ timelineChanged: true, preserveScroll: true });
    if (willOpen && needsFetch && sessionId && stepId) {
      void fetchStepDetail(sessionId, stepId);
    }
    return;
  }

  if (action === "retry-step-detail") {
    const sessionId = actionEl.dataset.sessionId || state.activeDetail?.id || "";
    const stepId = actionEl.dataset.stepId || "";
    if (sessionId && stepId) {
      void fetchStepDetail(sessionId, stepId, { force: true });
    }
    return;
  }

  if (action === "toggle-code-fold") {
    const codeKey = actionEl.dataset.codeKey || "";
    if (!codeKey) return;
    if (state.expandedCodeBlocks.has(codeKey)) state.expandedCodeBlocks.delete(codeKey);
    else state.expandedCodeBlocks.add(codeKey);
    patchLiveRegions({ timelineChanged: true, preserveScroll: true });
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
          ? UI_COPY.session.collapseUserMessage || "Show less"
          : UI_COPY.session.expandUserMessage || "Show more"
      )}</span>${nowExpanded ? ICONS.chevronUp : ICONS.chevronDown}`;
    } else {
      patchLiveRegions({ forceTimeline: true });
    }
    return;
  }

  if (action === "toggle-ask-option" && state.activeDetail) {
    const sid = actionEl.dataset.sessionId || state.activeDetail.id;
    const qIdx = Number(actionEl.dataset.qIdx);
    const optIdx = Number(actionEl.dataset.optIdx);
    const questions = state.activeDetail.pendingQuestion?.questions;
    if (!sid || !Number.isInteger(qIdx) || !Number.isInteger(optIdx) || !Array.isArray(questions) || !questions[qIdx]) {
      return;
    }
    let sessionSel = state.selectedAskOptionsBySession.get(sid);
    if (!sessionSel) {
      sessionSel = new Map();
      state.selectedAskOptionsBySession.set(sid, sessionSel);
    }
    const q = questions[qIdx];
    const prevSet = sessionSel.get(qIdx) || new Set();
    const nextSet = new Set(prevSet);
    if (q.multiSelect) {
      if (nextSet.has(optIdx)) nextSet.delete(optIdx);
      else nextSet.add(optIdx);
    } else if (nextSet.has(optIdx) && nextSet.size === 1) {
      nextSet.clear();
    } else {
      nextSet.clear();
      nextSet.add(optIdx);
    }
    if (nextSet.size > 0) sessionSel.set(qIdx, nextSet);
    else sessionSel.delete(qIdx);
    const inner = document.querySelector("#timeline-region .timeline-inner");
    if (inner) {
      syncTimelineAskCard(inner, state.activeDetail);
    }
    return;
  }

  if (action === "fill-ask-reply" && state.activeDetail) {
    const sid = actionEl.dataset.sessionId || state.activeDetail.id;
    const questions = state.activeDetail.pendingQuestion?.questions || [];
    const replyText = formatAskReplyText(questions, state.selectedAskOptionsBySession.get(sid));
    if (replyText) {
      appendToComposerDraft(replyText);
    }
    return;
  }

  if (action === "send-ask-reply" && state.activeDetail) {
    const sid = actionEl.dataset.sessionId || state.activeDetail.id;
    const pq = state.activeDetail.pendingQuestion;
    const questions = pq?.questions || [];
    const selMap = state.selectedAskOptionsBySession.get(sid);
    const customInputEl = document.getElementById("ask-custom-input");
    const customText = customInputEl ? String(customInputEl.value || "").trim() : "";
    const isLiveStructuredAsk = Boolean(
      (state.activeDetail.engine === "antigravity" && pq?.trajectoryId) ||
        (state.activeDetail.engine === "codex" && pq?.requestId)
    );
    if (isLiveStructuredAsk) {
      const responses = questions.map((q, qIdx) => {
        const picked = selMap?.get(qIdx);
        const opts = Array.isArray(q.options) ? q.options : [];
        const selectedOptionIds = [];
        if (picked && picked.size > 0) {
          for (const oIdx of picked) {
            const opt = opts[oIdx];
            const optId = typeof opt === "object" && opt?.id !== undefined ? String(opt.id) : String(oIdx);
            selectedOptionIds.push(optId);
          }
        }
        const writeIn = qIdx === 0 ? customText : "";
        return {
          id: q.id || `q_${qIdx}`,
          question: q.question || "",
          options: opts.map((opt, oIdx) => ({
            id: typeof opt === "object" && opt?.id !== undefined ? String(opt.id) : String(oIdx),
            text: typeof opt === "string" ? opt : opt?.label || opt?.text || "",
          })),
          isMultiSelect: Boolean(q.multiSelect),
          selectedOptionIds,
          writeInResponse: writeIn,
          skipped: selectedOptionIds.length === 0 && !writeIn,
        };
      });
      const mySeq = ++sendInflightSeq;
      state.sending = true;
      state.sendingSessionId = sid;
      patchLiveRegions();
      let res = { ok: false, data: {} };
      try {
        res = await apiFetch("/api/ui/sessions/permission", {
          method: "POST",
          timeoutMs: HTTP_WRITE_TIMEOUT_MS,
          body: JSON.stringify({
            id: sid,
            taskId: pq.taskId || state.activeDetail.activeTaskId || "",
            requestId: pq.requestId || "",
            allow: true,
            interactionType: "ask_question",
            ...(pq.trajectoryId ? { trajectoryId: pq.trajectoryId } : {}),
            ...(pq.stepIndex !== undefined ? { stepIndex: pq.stepIndex } : {}),
            responses,
          }),
        });
      } catch (err) {
        res = { ok: false, data: { error: err?.message || UI_COPY.session.permissionFailed || "Failed to submit answer" } };
      } finally {
        if (sendInflightSeq === mySeq) {
          state.sending = false;
          state.sendingSessionId = "";
        }
      }
      if (res.ok) {
        state.selectedAskOptionsBySession.delete(sid);
        await loadCockpitData();
      } else {
        pushToast(res.data?.error || UI_COPY.session.permissionFailed || "Failed to submit answer", true);
      }
      render();
      return;
    }
    const baseReply = formatAskReplyText(questions, selMap);
    const replyText = [baseReply, customText].filter(Boolean).join("\n");
    if (replyText) {
      await sendSessionPrompt(sid, replyText, { includeComposerExtras: false });
    }
    return;
  }

  if (action === "stop-session" && state.activeDetail) {
    const sid = state.activeDetail.id;
    state.stopping = true;
    patchLiveRegions();
    let res = { ok: false, data: {} };
    try {
      res = await apiFetch("/api/ui/sessions/stop", {
        method: "POST",
        timeoutMs: HTTP_WRITE_TIMEOUT_MS,
        body: JSON.stringify({ id: sid }),
      });
    } catch (err) {
      res = { ok: false, data: { error: err?.message || UI_COPY.session.stopFailed } };
    } finally {
      state.stopping = false;
    }
    if (res.ok) {
      const data = res.data || {};
      const cleared = Number(data.clearedQueueCount || 0);
      if (data.stopped) {
        pushToast(UI_COPY.session.stoppedToast);
        if (state.activeDetail?.id === sid) {
          state.activeDetail = {
            ...state.activeDetail,
            status: "ready",
            canStop: false,
            queuedCount: 0,
            queuedItems: [],
          };
          putDetailCache(sid, { session: state.activeDetail });
        }
      } else if (cleared > 0) {
        pushToast(String(UI_COPY.session.stopQueueClearedToast || "Cleared {n} queued message(s)").replace("{n}", String(cleared)));
        if (state.activeDetail?.id === sid) {
          state.activeDetail = {
            ...state.activeDetail,
            queuedCount: 0,
            queuedItems: [],
            canStop: Boolean(data.remoteStopSupported && state.activeDetail.status === "running"),
            stopMode: data.remoteStopSupported ? "hard" : "unsupported",
            remoteStopSupported: Boolean(data.remoteStopSupported),
          };
          putDetailCache(sid, { session: state.activeDetail });
        }
      } else if (data.remoteStopSupported === false) {
        pushToast(UI_COPY.session.stopUnsupported || UI_COPY.session.stopFailed, true);
        if (state.activeDetail?.id === sid) {
          state.activeDetail = {
            ...state.activeDetail,
            canStop: false,
            stopMode: "unsupported",
            remoteStopSupported: false,
          };
          putDetailCache(sid, { session: state.activeDetail });
        }
      } else {
        pushToast(UI_COPY.session.stoppedToast);
      }
      patchLiveRegions({ timelineChanged: false, forceList: true });
      void fetchSessionDetail(sid, { silent: true, forceFresh: true }).then((dRes) => {
        if (dRes && !dRes.unchanged && !dRes.aborted && state.selectedId === sid) {
          patchLiveRegions({ timelineChanged: true });
        }
      });
      void refreshSessionsSlice({ background: true });
    } else {
      pushToast(res.data?.error || UI_COPY.session.stopFailed, true);
      patchLiveRegions();
    }
    return;
  }

  if (action === "clear-queue" && state.activeDetail) {
    await apiFetch("/api/ui/sessions/clear-queue", {
      method: "POST",
      body: JSON.stringify({ id: state.activeDetail.id }),
    });
    await loadCockpitData();
    render();
    return;
  }

  if (action === "acp-permission") {
    if (state.permissionBusy) return;
    const denyInputEl = document.getElementById("permission-deny-input");
    const denyInstruction = denyInputEl ? String(denyInputEl.value || "").trim() : "";
    const allowAttr = actionEl.dataset.allow;
    const allowVal = allowAttr === "1" ? true : allowAttr === "0" ? false : undefined;
    const stepIndexRaw = actionEl.dataset.stepIndex;
    const stepIndexVal = stepIndexRaw !== undefined && stepIndexRaw !== "" ? Number(stepIndexRaw) : undefined;
    state.permissionBusy = true;
    patchLiveRegions();
    const res = await apiFetch("/api/ui/sessions/permission", {
      method: "POST",
      body: JSON.stringify({
        id: actionEl.dataset.sessionId || state.activeDetail?.id || "",
        taskId: actionEl.dataset.taskId || "",
        requestId: actionEl.dataset.requestId || "",
        optionId: actionEl.dataset.optionId || "",
        ...(allowVal !== undefined ? { allow: allowVal } : {}),
        cancelled: actionEl.dataset.cancelled === "1",
        ...(actionEl.dataset.interactionType ? { interactionType: actionEl.dataset.interactionType } : {}),
        ...(actionEl.dataset.trajectoryId ? { trajectoryId: actionEl.dataset.trajectoryId } : {}),
        ...(Number.isInteger(stepIndexVal) ? { stepIndex: stepIndexVal } : {}),
        ...(actionEl.dataset.scope ? { scope: actionEl.dataset.scope } : {}),
        ...(actionEl.dataset.absUri ? { absolutePathUri: actionEl.dataset.absUri } : {}),
        ...(actionEl.dataset.proposedCmd ? { proposedCommandLine: actionEl.dataset.proposedCmd } : {}),
        ...(allowVal === false && denyInstruction ? { userDenyInstruction: denyInstruction } : {}),
      }),
    });
    state.permissionBusy = false;
    if (!res.ok) {
      pushToast(res.data?.error || UI_COPY.session.permissionFailed || "Permission failed", true);
    }
    await loadCockpitData();
    render();
    return;
  }

  if (action === "open-create") {
    resolveCreateModalDefaults(actionEl.dataset.projectPath || "");
    state.openCombo = "";
    state.comboQuery = "";
    state.showCreateModal = true;
    state.showProjectModal = false;
    state.showPermsModal = false;
    state.showQuotaModal = false;
    closeEnvSecretModalState();
    state.tabletDrawerOpen = false;
    render();
    void refreshModelsCatalog({ refresh: false });
    return;
  }

  if (action === "open-project-modal") {
    state.showProjectModal = true;
    state.showCreateModal = false;
    state.showPermsModal = false;
    state.showQuotaModal = false;
    closeEnvSecretModalState();
    state.tabletDrawerOpen = false;
    render();
    return;
  }

  if (action === "open-perms") {
    state.showPermsModal = true;
    state.showCreateModal = false;
    state.showProjectModal = false;
    state.showQuotaModal = false;
    closeEnvSecretModalState();
    render();
    return;
  }

  if (action === "open-quota") {
    state.openCombo = "";
    state.openComboFromPlus = false;
    state.comboQuery = "";
    state.ringPopoverOpen = false;
    state.ringPopoverPinned = false;
    state.showQuotaModal = true;
    state.showCreateModal = false;
    state.showProjectModal = false;
    state.showPermsModal = false;
    closeEnvSecretModalState();
    render();
    void loadQuotaOverview({ refresh: false });
    return;
  }

  if (action === "refresh-quota") {
    void loadQuotaOverview({ refresh: true });
    return;
  }

  if (action === "open-share-modal") {
    const sid = actionEl.dataset.id || state.activeDetail?.id || "";
    if (!sid) return;
    state.shareModal = {
      sessionId: sid,
      loading: true,
      busy: false,
      enabled: state.capabilities?.publicShare !== false,
      activeShare: null,
      mode: "snapshot",
      ttlKey: "7d",
      allowDownload: true,
    };
    render();
    try {
      const res = await apiFetch(`/api/ui/shares?sessionId=${encodeURIComponent(sid)}`);
      if (!state.shareModal || state.shareModal.sessionId !== sid) return;
      const bodyData = res?.data || {};
      const existing = res?.ok && Array.isArray(bodyData.shares) && bodyData.shares.length > 0 ? bodyData.shares[0] : null;
      state.shareModal.loading = false;
      state.shareModal.enabled = bodyData.enabled !== false;
      state.shareModal.activeShare = existing;
      if (existing) {
        state.shareModal.mode = existing.mode || "snapshot";
        state.shareModal.ttlKey = existing.ttlKey || "7d";
        state.shareModal.allowDownload = existing.allowDownload !== false;
      }
      render();
    } catch (err) {
      if (state.shareModal) {
        state.shareModal.loading = false;
        render();
      }
      pushToast(err?.message || "Failed to load share info", true);
    }
    return;
  }

  if (action === "share-set-mode" && state.shareModal) {
    state.shareModal.mode = actionEl.dataset.mode === "live" ? "live" : "snapshot";
    render();
    return;
  }

  if (action === "share-set-ttl" && state.shareModal) {
    const nextTtl = actionEl.dataset.ttl || "7d";
    state.shareModal.ttlKey = ["3d", "7d", "30d", "never"].includes(nextTtl) ? nextTtl : "7d";
    render();
    return;
  }

  if (action === "share-create" && state.shareModal && !state.shareModal.busy) {
    const sm = state.shareModal;
    sm.busy = true;
    render();
    try {
      const res = await apiFetch("/api/ui/shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: sm.sessionId,
          mode: sm.mode,
          ttlKey: sm.ttlKey,
          allowDownload: sm.allowDownload,
        }),
      });
      const bodyData = res?.data || {};
      if (!res?.ok || !bodyData.share) {
        throw new Error(bodyData.error || "Failed to create share");
      }
      if (state.shareModal) {
        state.shareModal.activeShare = bodyData.share;
        state.shareModal.busy = false;
        render();
        if (bodyData.share.url && navigator.clipboard) {
          navigator.clipboard.writeText(bodyData.share.url).catch(() => {});
        }
        pushToast(UI_COPY.share?.createdToast || "Share link created");
      }
    } catch (err) {
      if (state.shareModal) {
        state.shareModal.busy = false;
        render();
      }
      pushToast(err?.message || "Failed to create share", true);
    }
    return;
  }

  if (action === "share-refresh" && state.shareModal?.activeShare && !state.shareModal.busy) {
    const sm = state.shareModal;
    sm.busy = true;
    render();
    try {
      const res = await apiFetch("/api/ui/shares/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId: sm.activeShare.shareId,
          mode: sm.mode,
          ttlKey: sm.ttlKey,
          allowDownload: sm.allowDownload,
        }),
      });
      const bodyData = res?.data || {};
      if (!res?.ok || !bodyData.share) {
        throw new Error(bodyData.error || "Failed to update share");
      }
      if (state.shareModal) {
        state.shareModal.activeShare = bodyData.share;
        state.shareModal.busy = false;
        render();
        pushToast(UI_COPY.share?.updatedToast || "Share snapshot updated");
      }
    } catch (err) {
      if (state.shareModal) {
        state.shareModal.busy = false;
        render();
      }
      pushToast(err?.message || "Failed to update share", true);
    }
    return;
  }

  if (action === "share-revoke" && state.shareModal?.activeShare && !state.shareModal.busy) {
    const sm = state.shareModal;
    sm.busy = true;
    render();
    try {
      const res = await apiFetch("/api/ui/shares/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId: sm.activeShare.shareId }),
      });
      if (!res?.ok) {
        throw new Error(res?.data?.error || "Failed to revoke share");
      }
      if (state.shareModal) {
        state.shareModal.activeShare = null;
        state.shareModal.busy = false;
        render();
        pushToast(UI_COPY.share?.revokedToast || "Share link revoked");
      }
    } catch (err) {
      if (state.shareModal) {
        state.shareModal.busy = false;
        render();
      }
      pushToast(err?.message || "Failed to revoke share", true);
    }
    return;
  }

  if (action === "share-copy-link" && state.shareModal?.activeShare?.url) {
    const urlStr = state.shareModal.activeShare.url;
    try {
      await navigator.clipboard.writeText(urlStr);
      pushToast(UI_COPY.share?.copiedToast || "Share link copied");
    } catch {
      const inp = document.querySelector(".share-link-input");
      if (inp) {
        inp.focus();
        inp.select();
        document.execCommand?.("copy");
      }
      pushToast(UI_COPY.share?.copiedToast || "Share link copied");
    }
    return;
  }

  if (action === "close-modals") {
    if (state.filesDeleteModal?.deleting) return;
    if (state.shareModal?.busy) return;
    closeActiveModal({ patch: false });
    render();
  }
});

document.addEventListener("change", async (e) => {
  if (e.target.id === "composer-file-input" && state.activeDetail) {
    const files = e.target.files;
    if (files && files.length > 0) {
      await handleComposerFiles(files, state.activeDetail.id);
    }
    e.target.value = "";
  } else if (e.target.id === "running-only-toggle") {
    state.runningOnly = Boolean(e.target.checked);
    state.visibleRecentLimit = 40;
    state.visibleProjectGroupLimit = 20;
    resetProjectOrderAnchor();
    render();
    void refreshSessionsSlice().then(() => {
      patchSessionListOnly({ force: true });
      bindSessionListSentinelObserver(document.getElementById("session-list-region"));
    });
  } else if (e.target.id === "create-engine") {
    state.createEngine = e.target.value;
  } else if (e.target.id === "create-cwd") {
    state.createCwd = e.target.value;
  } else if (e.target.id === "project-parent-select") {
    state.projectParentDir = e.target.value;
  } else if (e.target.id === "project-git-init") {
    state.projectGitInit = Boolean(e.target.checked);
  } else if (e.target.id === "share-allow-download" && state.shareModal) {
    state.shareModal.allowDownload = Boolean(e.target.checked);
  } else if (e.target.dataset?.action === "room-change-member-model") {
    const rid = e.target.dataset.roomId || state.activeRoomId;
    const mid = e.target.dataset.memberId || "";
    const model = String(e.target.value || "").trim();
    if (!rid || !mid) return;
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}/members/${encodeURIComponent(mid)}`, {
      method: "PATCH",
      body: JSON.stringify({ model }),
    });
    if (res.ok) {
      pushToast(roomCopy().memberModelUpdatedToast || "Member model updated");
      await loadRoomDetailById(rid);
    } else {
      pushToast(res.data?.error || "Failed to update model", true);
    }
  } else if (
    e.target instanceof HTMLInputElement &&
    e.target.name === "memberKey" &&
    (state.roomModal === "create-room" || state.roomModal === "add-member")
  ) {
    const key = String(e.target.value || "").trim();
    if (!key) return;
    if (!(state.roomPickerSelected instanceof Map)) state.roomPickerSelected = new Map();
    if (!(state.roomPickerModels instanceof Map)) state.roomPickerModels = new Map();
    if (e.target.checked) {
      const form = e.target.closest("form");
      const modelSel = form
        ? Array.from(form.querySelectorAll("select[data-member-model]")).find((s) => s.dataset.memberModel === key)
        : null;
      const model = String(modelSel?.value || state.roomPickerModels.get(key) || "").trim();
      state.roomPickerSelected.set(key, {
        key,
        deviceId: e.target.dataset.deviceId || "",
        deviceLabel: e.target.dataset.deviceLabel || "",
        engine: e.target.dataset.engine || "auto",
        engineName: e.target.dataset.engineName || engineLabel(e.target.dataset.engine || "auto"),
        model,
      });
    } else {
      state.roomPickerSelected.delete(key);
    }
    const leftScroll = document.querySelector(".room-picker-left")?.scrollTop || 0;
    const rightScroll = document.querySelector(".room-picker-right")?.scrollTop || 0;
    render({ skipHistorySync: true });
    const nextLeft = document.querySelector(".room-picker-left");
    const nextRight = document.querySelector(".room-picker-right");
    if (nextLeft) nextLeft.scrollTop = leftScroll;
    if (nextRight) nextRight.scrollTop = rightScroll;
  } else if (
    e.target instanceof HTMLSelectElement &&
    e.target.dataset?.memberModel &&
    (state.roomModal === "create-room" || state.roomModal === "add-member")
  ) {
    const key = String(e.target.dataset.memberModel || "").trim();
    const model = String(e.target.value || "").trim();
    if (!key) return;
    if (!(state.roomPickerModels instanceof Map)) state.roomPickerModels = new Map();
    state.roomPickerModels.set(key, model);
    if (state.roomPickerSelected instanceof Map && state.roomPickerSelected.has(key)) {
      const prev = state.roomPickerSelected.get(key);
      state.roomPickerSelected.set(key, { ...prev, model });
    }
  }
});

document.addEventListener("input", async (e) => {
  if (e.target.id === "room-create-title") {
    state.roomPickerTitle = e.target.value;
    return;
  }
  if (e.target instanceof HTMLInputElement && e.target.classList.contains("ask-freetext-input")) {
    const qid = String(e.target.dataset.questionId || "");
    if (qid) {
      const cur = state.questionDrafts.get(qid) || { selected: new Set(), freeText: "", submitting: false };
      cur.freeText = e.target.value;
      state.questionDrafts.set(qid, cur);
    }
    return;
  }
  if (e.target.id === "room-composer-input" && state.activeRoomId) {
    const val = e.target.value;
    state.roomDraftById.set(state.activeRoomId, val);
    autoResizeComposer(e.target);
    const sendBtn = document.querySelector('#room-composer-form button[type="submit"]');
    if (sendBtn) sendBtn.disabled = state.roomSending || !val.trim();
    const caret = e.target.selectionStart ?? val.length;
    const before = val.slice(0, caret);
    const mentionMatch = before.match(/(?:^|\s)@([^\s]*)$/);
    if (mentionMatch) {
      state.roomMentionOpen = true;
      state.roomMentionQuery = mentionMatch[1] || "";
      patchDetailPaneOnly();
      const reopened = document.getElementById("room-composer-input");
      if (reopened) {
        reopened.focus();
        reopened.setSelectionRange(caret, caret);
      }
    } else if (state.roomMentionOpen) {
      state.roomMentionOpen = false;
      state.roomMentionQuery = "";
      patchDetailPaneOnly();
    }
    return;
  }
  if (e.target.id === "subagent-followup-input") {
    state.subagentDraft = e.target.value;
    return;
  }
  if (e.target.id === "composer-input" && state.activeDetail) {
    state.draftBySession.set(state.activeDetail.id, e.target.value);
    autoResizeComposer(e.target);
    patchComposerSendButton();
    patchComposerSecretBanner();
    const caret = e.target.selectionStart ?? e.target.value.length;
    const before = e.target.value.slice(0, caret);
    if (e.target.value === "/" && state.openCombo !== "skills") {
      state.openCombo = "skills";
      state.openComboFromPlus = false;
      state.comboQuery = "";
      if (!state.skillsLoaded) await ensureSkillsLoaded();
      render();
    } else if (/^\/[a-z0-9_-]{1,32}$/i.test(e.target.value)) {
      state.comboQuery = e.target.value.slice(1);
      if (state.openCombo !== "skills") {
        state.openCombo = "skills";
        state.openComboFromPlus = false;
        if (!state.skillsLoaded) await ensureSkillsLoaded();
        render();
      } else {
        const listEl = document.getElementById("combo-list-region");
        if (listEl) listEl.innerHTML = renderComboListMarkup("skills");
      }
    } else if (/(?:^|\s)@$/.test(before) && getActiveWorkspaceCwd() && state.openCombo !== "mention") {
      state.openCombo = "mention";
      state.openComboFromPlus = false;
      state.comboQuery = "";
      render();
      await loadMentionFiles(getActiveWorkspaceCwd(), "");
    }
  } else if (e.target.id === "combo-search-input") {
    state.comboQuery = e.target.value;
    const listEl = document.getElementById("combo-list-region");
    if (listEl && state.openCombo) {
      listEl.innerHTML = renderComboListMarkup(state.openCombo);
    }
  } else if (e.target.id === "file-editor-input") {
    state.fileDraft = e.target.value;
    syncCodeEditorPresentation(e.target);
    syncCodeEditorDirtyCrumb();
  } else if (e.target.id === "shell-cmd-input") {
    syncShellDraftFromElement(e.target);
  } else if (e.target.id === "wb-create-input") {
    state.filesCreateDraft = e.target.value;
    if (state.filesCreateError) {
      state.filesCreateError = "";
      const errEl = document.querySelector(".wb-create-error");
      if (errEl) errEl.remove();
    }
  } else if (e.target.id === "create-prompt") {
    state.createPrompt = e.target.value;
    autoResizeFieldTextarea(e.target);
  } else if (e.target.id === "project-name-input") {
    state.projectNameInput = e.target.value;
  } else if (e.target.id === "env-secret-key-input") {
    state.envSecretKey = e.target.value;
  } else if (e.target.id === "env-secret-value-input") {
    state.envSecretValue = e.target.value;
  } else if (e.target.id === "session-search-input") {
    state.searchQuery = e.target.value;
    const clearBtn = document.getElementById("session-search-clear");
    if (clearBtn) clearBtn.hidden = !state.searchQuery;
    resetProjectOrderAnchor();
    patchSessionListOnly({ force: true });
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(async () => {
      await refreshSessionsSlice();
      patchSessionListOnly({ force: true });
    }, 150);
  }
});

document.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229 || e.target?.dataset?.composing === "1") return;
  if (e.target.id === "wb-file-jump-input" && e.key === "Enter") {
    e.preventDefault();
    void jumpOpenWorkspaceFileToLine(e.target.value);
    return;
  }
  if (e.target.id === "file-editor-input") {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void saveOpenWorkspaceFile();
      return;
    }
    const wk = workspaceKitMod;
    if (!wk) return;
    if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const ta = e.target;
      const res = wk.applyEditorShiftTabOutdent(ta.value, ta.selectionStart, ta.selectionEnd);
      if (res.value !== ta.value || res.selectionStart !== ta.selectionStart || res.selectionEnd !== ta.selectionEnd) {
        ta.value = res.value;
        ta.selectionStart = res.selectionStart;
        ta.selectionEnd = res.selectionEnd;
        state.fileDraft = ta.value;
        syncCodeEditorPresentation(ta);
        syncCodeEditorDirtyCrumb();
      }
      return;
    }
    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const ta = e.target;
      const res = wk.applyEditorEnterIndent(ta.value, ta.selectionStart, ta.selectionEnd);
      ta.value = res.value;
      ta.selectionStart = res.selectionStart;
      ta.selectionEnd = res.selectionEnd;
      state.fileDraft = ta.value;
      syncCodeEditorPresentation(ta);
      syncCodeEditorDirtyCrumb();
      return;
    }
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const ta = e.target;
      let inserted = false;
      try {
        inserted = typeof document.execCommand === "function" && document.execCommand("insertText", false, "  ");
      } catch {
        inserted = false;
      }
      if (!inserted) {
        const res = wk.applyEditorTabIndent(ta.value, ta.selectionStart, ta.selectionEnd);
        ta.value = res.value;
        ta.selectionStart = res.selectionStart;
        ta.selectionEnd = res.selectionEnd;
      }
      state.fileDraft = ta.value;
      syncCodeEditorPresentation(ta);
      syncCodeEditorDirtyCrumb();
      return;
    }
  }
  if (e.target.id === "shell-cmd-input") {
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      void handleActiveShellTabComplete();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (state.shellCompletions) {
        state.shellCompletions = null;
        patchShellLiveLineOnly();
      } else {
        setShellDraftAndCaret("", 0);
      }
      return;
    }
    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      void submitActiveShellCommand();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      navigateShellHistory(-1);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      navigateShellHistory(1);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const low = e.key.toLowerCase();
      if (low === "c") {
        const sel = String(window.getSelection?.()?.toString() || "");
        if (!sel) {
          e.preventDefault();
          void interruptActiveShell();
        }
        return;
      }
      if (low === "l") {
        e.preventDefault();
        void clearActiveShell();
        return;
      }
      if (low === "d") {
        const draft = String(state.shellCmdDraft || "");
        const pos = Number(state.shellCursorPos) || 0;
        if (draft.length === 0) {
          e.preventDefault();
          void sendActiveShellEof();
        } else if (pos < draft.length) {
          e.preventDefault();
          setShellDraftAndCaret(draft.slice(0, pos) + draft.slice(pos + 1), pos);
        }
        return;
      }
      if (low === "u") {
        e.preventDefault();
        const draft = String(state.shellCmdDraft || "");
        const pos = Number(state.shellCursorPos) || 0;
        setShellDraftAndCaret(draft.slice(pos), 0);
        return;
      }
      if (low === "k") {
        e.preventDefault();
        const draft = String(state.shellCmdDraft || "");
        const pos = Number(state.shellCursorPos) || 0;
        setShellDraftAndCaret(draft.slice(0, pos), pos);
        return;
      }
      if (low === "w") {
        e.preventDefault();
        const draft = String(state.shellCmdDraft || "");
        const pos = Number(state.shellCursorPos) || 0;
        const left = draft.slice(0, pos).replace(/\S+\s*$/, "");
        setShellDraftAndCaret(left + draft.slice(pos), left.length);
        return;
      }
    }
  }
  if (
    e.target.id === "subagent-followup-input" &&
    e.key === "Enter" &&
    !e.shiftKey
  ) {
    e.preventDefault();
    const btn = document.querySelector('[data-action="send-subagent-followup"]');
    btn?.click();
    return;
  }
  if (
    (e.target.id === "composer-input" || e.target.id === "room-composer-input") &&
    e.key === "Enter" &&
    !e.shiftKey &&
    !isPhoneViewport() &&
    window.matchMedia("(hover: hover) and (pointer: fine)").matches
  ) {
    e.preventDefault();
    const form = document.getElementById(e.target.id === "room-composer-input" ? "room-composer-form" : "composer-form");
    form?.requestSubmit();
  } else if (e.key === "Escape") {
    if (state.ringPopoverOpen) {
      state.ringPopoverOpen = false;
      state.ringPopoverPinned = false;
      patchRingWrapOnly();
    } else if (state.openCombo) {
      dismissOpenComboInPlace();
    } else if (state.deviceSelectorOpen) {
      state.deviceSelectorOpen = false;
      patchDeviceSwitcherOnly();
    } else if (hasAnyOpenModal()) {
      if (state.filesDeleteModal?.deleting) return;
      closeActiveModal();
    } else if (state.filesCreatingKind) {
      state.filesCreatingKind = "";
      state.filesCreateDraft = "";
      state.filesCreateError = "";
      state.filesCreateBusy = false;
      patchRightPane();
    } else if (state.filesSelectMode) {
      state.filesSelectMode = false;
      state.filesSelectedPaths.clear();
      state.filesLastSelectAnchor = "";
      patchRightPane();
    } else if (state.batchMode) {
      state.batchMode = false;
      state.selectedBatchIds.clear();
      render();
    } else if (state.tabletDrawerOpen) {
      state.tabletDrawerOpen = false;
      patchDrawerClassesOnly();
    } else if (state.rightPanelOpen && isDrawerRightViewport()) {
      persistActiveRightWorkspaceState();
      state.rightPanelOpen = false;
      localStorage.setItem("lmcp_ui_right_open", "0");
      patchDrawerClassesOnly();
    }
  }
});

document.addEventListener(
  "error",
  (ev) => {
    const target = ev.target;
    if (target instanceof HTMLImageElement && target.dataset.localImage === "1") {
      markLocalMdImageFailed(target);
    }
  },
  true
);

function createClientMsgId() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `cmsg_${crypto.randomUUID()}`;
    }
  } catch {}
  return `cmsg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function computeSendPayloadSig(prompt, atts, snips, skills, capabilities, presets) {
  return JSON.stringify([
    String(prompt || "").trim(),
    (atts || []).map((a) => a?.id || a?.name || ""),
    (snips || []).map((s) => `${s?.title || ""}:${String(s?.content || "").slice(0, 64)}`),
    skills || [],
    capabilities || [],
    presets || [],
  ]);
}

function markOptimisticMessageFailed(sid, optId, errMsg, rawPayload = null) {
  if (!sid || !optId) return false;
  const list = [...getSessionOptimisticMessages(sid)];
  const idx = list.findIndex((it) => it && it.id === optId);
  if (idx < 0) return false;
  list[idx] = {
    ...list[idx],
    status: "failed",
    errorMessage: errMsg || wbCopy().taskInterruptedFallback || UI_COPY.session.sendFailed || "Send failed",
    ...(rawPayload ? { rawPayload } : {}),
  };
  setSessionOptimisticMessages(sid, list);
  return true;
}

async function sendSessionPrompt(sid, promptText, { includeComposerExtras = true, overrideExtras = null } = {}) {
  const detail = state.activeDetail;
  if (!detail || detail.id !== sid || state.sending) return false;
  const prompt = String(promptText || "").trim();
  const atts = overrideExtras?.attachments
    ? [...overrideExtras.attachments]
    : includeComposerExtras
    ? getSessionAttachments(sid)
    : [];
  const snips = overrideExtras?.snippets
    ? [...overrideExtras.snippets]
    : includeComposerExtras
    ? getSessionSnippets(sid)
    : [];
  const skills = overrideExtras?.skills
    ? [...overrideExtras.skills]
    : includeComposerExtras
    ? [...(state.selectedSkillsBySession.get(sid) || [])]
    : [];
  const capabilities = overrideExtras?.capabilities
    ? [...overrideExtras.capabilities]
    : includeComposerExtras
    ? [...(state.selectedCapabilitiesBySession.get(sid) || [])]
    : [];
  const presets = overrideExtras?.presets
    ? [...overrideExtras.presets]
    : includeComposerExtras
    ? [...(state.selectedPresetsBySession.get(sid) || [])]
    : [];
  if (includeComposerExtras && atts.some((a) => a.uploading)) {
    pushToast(wbCopy().uploadingFile || "Uploading...", false);
    return false;
  }
  if (!prompt && presets.length === 0 && atts.length === 0 && snips.length === 0) return false;
  const eng = detail.engine || "";
  const model = overrideExtras?.model !== undefined ? overrideExtras.model : getSavedModelPref(eng);
  const effOpts = resolveEffortOptionsForEngine(eng, model || detail?.usage?.model || resolveEngineCatalog(eng)?.defaultModel || "");
  const rawEffort = overrideExtras?.effort !== undefined ? overrideExtras.effort : getSavedEffortPref(eng);
  const effort = rawEffort && effOpts.includes(rawEffort) ? rawEffort : "";

  const prevDraft = state.draftBySession.get(sid) || "";
  const prevSkills = includeComposerExtras ? [...skills] : null;
  const prevCaps = includeComposerExtras ? [...capabilities] : null;
  const prevPresets = includeComposerExtras ? [...presets] : null;
  const prevAtts = includeComposerExtras ? [...atts] : null;
  const prevSnips = includeComposerExtras ? [...snips] : null;
  const prevDetail = { ...detail, timeline: Array.isArray(detail.timeline) ? [...detail.timeline] : [] };
  const prevVersion = String(detail.version || "");
  const listIdx = state.sessions.findIndex((s) => s.id === sid);
  const prevListRow = listIdx >= 0 ? { ...state.sessions[listIdx] } : null;

  const payloadSig = computeSendPayloadSig(prompt, atts, snips, skills, capabilities, presets);
  const pendingClientEntry = state.pendingClientMsgBySession.get(sid);
  const clientMsgId = String(
    overrideExtras?.clientMsgId ||
      (includeComposerExtras && pendingClientEntry?.sig === payloadSig ? pendingClientEntry.clientMsgId : "") ||
      createClientMsgId()
  ).trim();

  const isRunningOrWaiting = detail.status === "running" || detail.status === "waiting";
  const engMeta = (state.engines || []).find((e) => e.engine === eng);
  const likelyQueue = Boolean(
    isRunningOrWaiting &&
      detail.transport !== "acp" &&
      engMeta?.transport !== "acp" &&
      !(eng !== "antigravity" && (detail.foregroundPush || detail.queueSupported || engMeta?.foregroundPush || engMeta?.queueSupported))
  );
  const optimisticText =
    prompt || (presets.length > 0 ? presets.map((p) => `/${p}`).join(" ") : atts.length > 0 || snips.length > 0 ? "[附件]" : "");
  const fullRestoreAtts = overrideExtras?.restoreSnapshot?.attachments || atts;
  const fullRestoreSnips = overrideExtras?.restoreSnapshot?.snippets || snips;
  const rawSendPayload = {
    clientMsgId,
    prompt,
    skills: [...skills],
    capabilities: [...capabilities],
    presets: [...presets],
    model,
    effort,
    attachments: atts.filter((a) => a.id).map((a) => ({ id: a.id })),
    snippets: snips.map((s) => ({ title: s.title, content: s.content })),
    restoreSnapshot: {
      skills: [...skills],
      capabilities: [...capabilities],
      presets: [...presets],
      attachments: [...fullRestoreAtts],
      snippets: [...fullRestoreSnips],
    },
  };

  const pendingHandoff = getPendingHandoffTarget(detail);
  if (pendingHandoff && pendingHandoff.engine && pendingHandoff.engine !== eng) {
    const mySeq = ++sendInflightSeq;
    state.sending = true;
    state.sendingSessionId = sid;
    state.stickyBottom = true;
    state.hasUnreadBelow = false;
    if (state.openCombo) dismissOpenComboInPlace();
    state.openCombo = "";
    state.openComboFromPlus = false;
    if (includeComposerExtras) {
      state.draftBySession.set(sid, "");
      const inp = document.getElementById("composer-input");
      if (inp) {
        inp.value = "";
        autoResizeComposer(inp);
      }
    }
    patchComposerSendButton();
    let hRes = { ok: false, data: {} };
    try {
      hRes = await apiFetch("/api/ui/sessions/handoff", {
        method: "POST",
        timeoutMs: HTTP_WRITE_TIMEOUT_MS,
        body: JSON.stringify({
          fromSessionId: sid,
          targetEngine: pendingHandoff.engine,
          targetModel: pendingHandoff.model || "",
          targetEffort: pendingHandoff.effort || "",
          clientMsgId,
          prompt,
          skills,
          capabilities,
          presets,
          attachments: rawSendPayload.attachments,
          snippets: rawSendPayload.snippets,
        }),
      });
    } catch (err) {
      hRes = { ok: false, error: err?.message || UI_COPY.session.sendFailed || "Handoff failed", data: {} };
    } finally {
      if (sendInflightSeq === mySeq) {
        state.sending = false;
        state.sendingSessionId = "";
      }
    }
    if (hRes.ok) {
      state.pendingClientMsgBySession.delete(sid);
      state.pendingHandoffTargetBySession.delete(sid);
      state.rawSegmentViewBySession.delete(sid);
      const ack = hRes.data || {};
      const nextSid = String(ack.nextSessionKey || sid);
      const nextLabel = ack.nextModel
        ? `${engineLabel(ack.nextEngine || pendingHandoff.engine)} · ${modelDisplayLabel(ack.nextEngine || pendingHandoff.engine, ack.nextModel)}`
        : engineLabel(ack.nextEngine || pendingHandoff.engine);
      state.selectedId = nextSid;
      if (includeComposerExtras) {
        state.selectedSkillsBySession.set(sid, []);
        state.selectedCapabilitiesBySession.set(sid, []);
        state.selectedPresetsBySession.set(sid, []);
        state.attachmentsBySession.set(sid, []);
        state.pastedSnippetsBySession.set(sid, []);
      }
      await fetchSessionDetail(nextSid, { forceFresh: true });
      void refreshSessionsSlice({ background: true });
      render();
      scheduleStickyBottomSettle({ smooth: false, persist: true, settleDelayMs: 120 });
      pushToast(
        String(roomCopy().handoffSuccessToast || "Handed off to {target}").replace("{target}", nextLabel),
        true
      );
      return true;
    }
    if (includeComposerExtras) {
      state.draftBySession.set(sid, prevDraft);
      state.pendingClientMsgBySession.set(sid, { clientMsgId, sig: payloadSig });
      if (state.selectedId === sid) {
        const inp = document.getElementById("composer-input");
        if (inp) {
          inp.value = prevDraft;
          autoResizeComposer(inp);
        }
      }
    }
    patchComposerSendButton();
    pushToast(hRes.error || hRes.data?.error || UI_COPY.session.sendFailed || "Handoff failed", true);
    return false;
  }

  const mySeq = ++sendInflightSeq;
  state.sending = true;
  state.sendingSessionId = sid;
  state.stickyBottom = true;
  state.hasUnreadBelow = false;
  persistSessionReadingAnchor(sid, { stickyBottom: true, anchorKey: "", anchorOffset: 0 });
  if (state.openCombo) dismissOpenComboInPlace();
  state.openCombo = "";
  state.openComboFromPlus = false;
  state.ringPopoverOpen = false;
  state.ringPopoverPinned = false;

  if (includeComposerExtras) {
    state.draftBySession.set(sid, "");
    state.selectedSkillsBySession.set(sid, []);
    state.selectedCapabilitiesBySession.set(sid, []);
    state.selectedPresetsBySession.set(sid, []);
    state.attachmentsBySession.set(sid, []);
    state.pastedSnippetsBySession.set(sid, []);
    const inp = document.getElementById("composer-input");
    if (inp) {
      inp.value = "";
      autoResizeComposer(inp);
    }
    patchComposerAttachmentTray();
  }

  let createdOptId = "";
  if (likelyQueue) {
    state.activeDetail = {
      ...state.activeDetail,
      queuedCount: Number(state.activeDetail.queuedCount || 0) + 1,
    };
    patchLiveRegions({ timelineChanged: false });
  } else {
    createdOptId = applyOptimisticSendState(sid, optimisticText, null, rawSendPayload);
    patchLiveRegions({ timelineChanged: true });
    scheduleStickyBottomSettle({ smooth: false, persist: true, settleDelayMs: 120 });
  }
  patchComposerSendButton();

  let res = { ok: false, data: {} };
  try {
    res = await apiFetch("/api/ui/sessions/send", {
      method: "POST",
      timeoutMs: HTTP_WRITE_TIMEOUT_MS,
      body: JSON.stringify({
        id: sid,
        clientMsgId,
        prompt,
        skills,
        capabilities,
        presets,
        model,
        effort,
        attachments: rawSendPayload.attachments,
        snippets: rawSendPayload.snippets,
      }),
    });
  } catch (err) {
    res = { ok: false, data: { error: err?.message || UI_COPY.session.sendFailed || "Send failed" } };
  } finally {
    if (sendInflightSeq === mySeq) {
      state.sending = false;
      state.sendingSessionId = "";
    }
  }

  if (res.ok) {
    state.pendingClientMsgBySession.delete(sid);
    // Server acknowledged receipt: clear clientMsgId so any subsequent post-ACK task-failure retry runs as a new attempt.
    delete rawSendPayload.clientMsgId;
    if (includeComposerExtras && prevAtts) {
      for (const a of prevAtts) {
        if (a?.localPreviewUrl) {
          try { URL.revokeObjectURL(a.localPreviewUrl); } catch {}
        }
      }
    }
    const ack = res.data || {};
    if (state.activeDetail?.id === sid) {
      if (ack.queued) {
        if (createdOptId) removeOptimisticMessage(sid, createdOptId);
        const cleanTl = (state.activeDetail.timeline || []).filter((t) => !t?._optimistic);
        state.activeDetail = reconcileOptimisticWithServer(sid, {
          ...state.activeDetail,
          timeline: cleanTl,
          queuedCount: Number(ack.queuedCount || Math.max(1, Number(prevDetail.queuedCount || 0) + 1)),
          ...(ack.stopMode ? { stopMode: ack.stopMode } : {}),
          ...(typeof ack.remoteStopSupported === "boolean" ? { remoteStopSupported: ack.remoteStopSupported } : {}),
          ...(typeof ack.canStop === "boolean" ? { canStop: ack.canStop } : {}),
        });
        putDetailCache(sid, { session: state.activeDetail });
        patchLiveRegions({ timelineChanged: !likelyQueue });
      } else {
        applyOptimisticSendState(sid, optimisticText, ack, rawSendPayload);
        patchLiveRegions({ timelineChanged: false });
        if (state.stickyBottom) {
          scheduleStickyBottomSettle({ smooth: false, persist: false, settleDelayMs: 120 });
        }
      }
    }
    patchComposerSendButton();

    clearTimeout(postSendFallbackTimer);
    postSendFallbackTimer = setTimeout(() => {
      postSendFallbackTimer = null;
      if (state.selectedId === sid && String(state.activeDetail?.version || "") === prevVersion) {
        void fetchSessionDetail(sid, { silent: true, forceFresh: true }).then((dRes) => {
          if (dRes && !dRes.unchanged && !dRes.aborted && state.selectedId === sid) {
            patchLiveRegions({ timelineChanged: true });
          }
        });
      }
    }, 1200);
    return true;
  }

  const errMsg = String(res.data?.error || UI_COPY.session.sendFailed || "Send failed");
  state.pendingClientMsgBySession.set(sid, { clientMsgId, sig: payloadSig });

  if (includeComposerExtras) {
    if (createdOptId) {
      removeOptimisticMessage(sid, createdOptId);
    }
    state.draftBySession.set(sid, prevDraft);
    if (prevSkills) state.selectedSkillsBySession.set(sid, prevSkills);
    if (prevCaps) state.selectedCapabilitiesBySession.set(sid, prevCaps);
    if (prevPresets) state.selectedPresetsBySession.set(sid, prevPresets);
    if (prevAtts) state.attachmentsBySession.set(sid, prevAtts);
    if (prevSnips) state.pastedSnippetsBySession.set(sid, prevSnips);
    if (state.selectedId === sid) {
      const inp = document.getElementById("composer-input");
      if (inp) {
        inp.value = prevDraft;
        autoResizeComposer(inp);
      }
      patchComposerAttachmentTray();
    }
    if (state.activeDetail?.id === sid) {
      state.activeDetail = reconcileOptimisticWithServer(sid, prevDetail);
      putDetailCache(sid, { session: state.activeDetail });
    }
  } else {
    if (createdOptId) {
      markOptimisticMessageFailed(sid, createdOptId, errMsg, rawSendPayload);
    }
    if (state.activeDetail?.id === sid) {
      state.activeDetail = reconcileOptimisticWithServer(sid, prevDetail);
      putDetailCache(sid, { session: state.activeDetail });
    }
  }
  if (prevListRow && listIdx >= 0 && state.sessions[listIdx]?.id === sid) {
    state.sessions[listIdx] = prevListRow;
  }
  pushToast(errMsg, true);
  patchLiveRegions({ timelineChanged: true });
  patchComposerSendButton();
  return false;
}

document.addEventListener("submit", async (e) => {
  if (e.target.id === "web-peer-join-form") {
    e.preventDefault();
    await submitWebPeerJoin();
    return;
  }

  if (e.target.id === "web-peer-alias-form") {
    e.preventDefault();
    await commitWebPeerRename();
    return;
  }

  if (e.target.id === "wb-create-form") {
    e.preventDefault();
    await submitWorkspaceCreate();
    return;
  }

  if (e.target.id === "room-composer-form" && state.activeRoomId) {
    e.preventDefault();
    const rid = state.activeRoomId;
    const text = String(state.roomDraftById.get(rid) || "").trim();
    if (!text || state.roomSending) return;
    const pendingRoomEntry = state.pendingRoomClientMsgById.get(rid);
    const clientMsgId =
      pendingRoomEntry && pendingRoomEntry.text === text ? pendingRoomEntry.clientMsgId : createClientMsgId();
    const myRoomSeq = ++roomSendInflightSeq;
    state.roomSending = true;
    state.roomSendingId = rid;
    state.roomMentionOpen = false;
    patchDetailPaneOnly();
    let res = { ok: false, data: {} };
    try {
      res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}/messages`, {
        method: "POST",
        timeoutMs: HTTP_WRITE_TIMEOUT_MS,
        body: JSON.stringify({ content: text, clientMsgId }),
      });
    } catch (err) {
      res = { ok: false, data: { error: err?.message || "Failed to send room message" } };
    } finally {
      if (roomSendInflightSeq === myRoomSeq) {
        state.roomSending = false;
        state.roomSendingId = "";
      }
    }
    if (res.ok) {
      state.pendingRoomClientMsgById.delete(rid);
      state.roomDraftById.set(rid, "");
      await loadRoomDetailById(rid);
    } else {
      state.pendingRoomClientMsgById.set(rid, { clientMsgId, text });
      pushToast(res.data?.error || "Failed to send room message", true);
      patchDetailPaneOnly();
    }
    return;
  }

  if (e.target.id === "room-create-form") {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    const selectedFromDraft =
      state.roomPickerSelected instanceof Map && state.roomPickerSelected.size > 0
        ? Array.from(state.roomPickerSelected.values())
        : [];
    const checkedDomItems =
      selectedFromDraft.length > 0
        ? selectedFromDraft
        : Array.from(form.querySelectorAll('input[name="memberKey"]:checked')).map((cb) => {
            const key = cb.value;
            const modelSel = Array.from(form.querySelectorAll("select[data-member-model]")).find(
              (s) => s.dataset.memberModel === key
            );
            return {
              key,
              deviceId: cb.dataset.deviceId || "",
              deviceLabel: cb.dataset.deviceLabel || "",
              engine: cb.dataset.engine || "auto",
              engineName: cb.dataset.engineName || engineLabel(cb.dataset.engine || "auto"),
              model: String(modelSel?.value || "").trim(),
            };
          });
    const hasAnyPickable = form.querySelectorAll('input[name="memberKey"]').length > 0;
    if (hasAnyPickable && checkedDomItems.length === 0) {
      pushToast(roomCopy().selectMembersHint || "Please select at least 1 AI member", true);
      return;
    }
    const usedAliases = new Set();
    const members = checkedDomItems.map((item, idx) => {
      const engine = item.engine || "auto";
      const engineName = item.engineName || engineLabel(engine);
      let alias = engine;
      let suffix = 2;
      while (usedAliases.has(alias.toLowerCase())) {
        alias = `${engine}-${suffix++}`;
      }
      usedAliases.add(alias.toLowerCase());
      return {
        deviceId: item.deviceId || "",
        deviceLabel: item.deviceLabel || "",
        engine,
        model: String(item.model || "").trim(),
        alias,
        displayName: engineName,
        role: idx === 0 ? "master" : "worker",
        setAsMaster: idx === 0,
      };
    });
    let title = String(fd.get("title") || state.roomPickerTitle || "").trim();
    if (!title) {
      const names = members.map((m) => m.displayName || m.engine).filter(Boolean);
      title = names.length > 0 ? names.slice(0, 3).join(" + ") + (names.length > 3 ? " + ..." : "") : "New Group";
    }
    const res = await apiFetch("/api/ui/rooms", {
      method: "POST",
      body: JSON.stringify({ title, members }),
    });
    if (res.ok && res.data?.room) {
      state.roomModal = "";
      state.roomPickerActiveDeviceId = "";
      state.roomPickerSelected = new Map();
      state.roomPickerModels = new Map();
      state.roomPickerTitle = "";
      pushToast((roomCopy().roomCreatedToast || 'Room "{name}" created').replace("{name}", res.data.room.title));
      await refreshRoomsList({ silent: true });
      await selectRoomById(res.data.room.id);
    } else {
      pushToast(res.data?.error || "Failed to create room", true);
    }
    return;
  }

  if (e.target.id === "room-add-members-form" && state.activeRoomId) {
    e.preventDefault();
    const form = e.target;
    const selectedFromDraft =
      state.roomPickerSelected instanceof Map && state.roomPickerSelected.size > 0
        ? Array.from(state.roomPickerSelected.values())
        : [];
    const pickedItems =
      selectedFromDraft.length > 0
        ? selectedFromDraft
        : Array.from(form.querySelectorAll('input[name="memberKey"]:checked')).map((cb) => {
            const key = cb.value;
            const modelSel = Array.from(form.querySelectorAll("select[data-member-model]")).find(
              (s) => s.dataset.memberModel === key
            );
            return {
              key,
              deviceId: cb.dataset.deviceId || "",
              deviceLabel: cb.dataset.deviceLabel || "",
              engine: cb.dataset.engine || "auto",
              engineName: cb.dataset.engineName || engineLabel(cb.dataset.engine || "auto"),
              model: String(modelSel?.value || "").trim(),
            };
          });
    if (pickedItems.length === 0) {
      pushToast(roomCopy().selectMembersHint || "Please select at least 1 AI member", true);
      return;
    }
    const existingAliases = new Set(
      (state.activeRoomDetail?.members || []).map((m) => String(m.alias || "").toLowerCase())
    );
    let addedCount = 0;
    for (const item of pickedItems) {
      const engine = item.engine || "auto";
      const engineName = item.engineName || engineLabel(engine);
      let alias = engine;
      let suffix = 2;
      while (existingAliases.has(alias.toLowerCase())) {
        alias = `${engine}-${suffix++}`;
      }
      existingAliases.add(alias.toLowerCase());
      const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(state.activeRoomId)}/members`, {
        method: "POST",
        body: JSON.stringify({
          mode: "bind",
          deviceId: item.deviceId || "",
          deviceLabel: item.deviceLabel || "",
          engine,
          model: String(item.model || "").trim(),
          alias,
          displayName: engineName,
          role: "worker",
        }),
      });
      if (res.ok) addedCount += 1;
    }
    state.roomModal = "";
    state.roomPickerActiveDeviceId = "";
    state.roomPickerSelected = new Map();
    state.roomPickerModels = new Map();
    state.roomPickerTitle = "";
    if (addedCount > 0) {
      pushToast((roomCopy().memberAddedToast || "Added {n} member(s)").replace("{alias}", String(addedCount)));
      await loadRoomDetailById(state.activeRoomId);
      render();
    } else {
      pushToast("Failed to add members", true);
    }
    return;
  }

  if (e.target.id === "room-rename-form") {
    e.preventDefault();
    const rid = e.target.dataset.roomId || state.activeRoomId;
    const fd = new FormData(e.target);
    const title = String(fd.get("title") || "").trim();
    if (!rid || !title) return;
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(rid)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    });
    if (res.ok) {
      state.roomRenamingId = "";
      pushToast(roomCopy().roomRenamedToast || "Group renamed");
      await loadRoomDetailById(rid);
    } else {
      pushToast(res.data?.error || "Failed to rename group", true);
    }
    return;
  }

  if (e.target.id === "room-template-form") {
    e.preventDefault();
    const fd = new FormData(e.target);
    const mountsRaw = String(fd.get("mountBoundaries") || "").trim();
    const payload = {
      name: String(fd.get("name") || "").trim(),
      engine: String(fd.get("engine") || "auto").trim(),
      defaultModel: String(fd.get("defaultModel") || "").trim(),
      sandboxRoot: String(fd.get("sandboxRoot") || "").trim(),
      mountBoundaries: mountsRaw ? mountsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [],
      policyMd: String(fd.get("policyMd") || "").trim(),
      policyAckToken: String(fd.get("policyAckToken") || "").trim(),
      rolePrompt: String(fd.get("rolePrompt") || "").trim(),
    };
    const res = await apiFetch("/api/ui/bot-templates", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (res.ok && res.data?.template) {
      pushToast((roomCopy().templateSavedToast || 'Template "{name}" saved').replace("{name}", res.data.template.name));
      await refreshRoomsList({ silent: false });
      render();
    } else {
      pushToast(res.data?.error || "Failed to save template", true);
    }
    return;
  }

  if (e.target.id === "room-bind-member-form" && state.activeRoomId) {
    e.preventDefault();
    const fd = new FormData(e.target);
    const sessionKey = String(fd.get("sessionKey") || "").trim();
    const sess = state.sessions.find((s) => s.id === sessionKey) || null;
    const payload = {
      mode: "bind",
      deviceId: String(fd.get("deviceId") || "").trim(),
      sessionKey,
      engine: sess?.engine || "",
      sessionId: sess?.sessionId || "",
      cwd: sess?.cwd || "",
      alias: String(fd.get("alias") || "").trim(),
      role: String(fd.get("role") || "worker").trim(),
    };
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(state.activeRoomId)}/members`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      state.roomModal = "";
      pushToast((roomCopy().memberAddedToast || "Added node @{alias}").replace("{alias}", res.data?.member?.alias || payload.alias));
      await loadRoomDetailById(state.activeRoomId);
      render();
    } else {
      pushToast(res.data?.error || "Failed to bind member", true);
    }
    return;
  }

  if (e.target.id === "room-tpl-member-form" && state.activeRoomId) {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      mode: "template",
      templateId: String(fd.get("templateId") || "").trim(),
      alias: String(fd.get("alias") || "").trim(),
      role: String(fd.get("role") || "worker").trim(),
      instantiateNow: fd.get("instantiateNow") === "on",
    };
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(state.activeRoomId)}/members`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      state.roomModal = "";
      pushToast((roomCopy().memberAddedToast || "Added node @{alias}").replace("{alias}", res.data?.member?.alias || payload.alias || "bot"));
      await loadRoomDetailById(state.activeRoomId);
      render();
    } else {
      pushToast(res.data?.error || "Failed to add template node", true);
    }
    return;
  }

  if (e.target.id === "room-trigger-form" && state.activeRoomId) {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = String(fd.get("name") || "").trim();
    const triggerType = String(fd.get("triggerType") || "keyword_regex_slash").trim();
    const cond = String(fd.get("condition") || "").trim();
    const targetAlias = String(fd.get("targetAlias") || "").trim();
    const config = {};
    const action = { targetAlias };
    if (triggerType === "keyword_regex_slash") {
      if (cond.startsWith("/")) config.slash = cond;
      else config.keywords = cond ? cond.split(",").map((s) => s.trim()).filter(Boolean) : [];
    } else if (triggerType === "mention_or_master") {
      config.targetAlias = cond.replace(/^@+/, "") || targetAlias;
    } else if (triggerType === "task_lifecycle") {
      config.events = [cond || "on_task_completed"];
      action.kind = "wake_master_review";
    } else if (triggerType === "schedule_probe") {
      config.intervalSeconds = 60;
      config.probeCommand = cond;
      config.nonEmptyOutput = true;
    } else if (triggerType === "webhook") {
      config.direction = /^https?:\/\//i.test(cond) ? "outbound" : "inbound";
      if (/^https?:\/\//i.test(cond)) config.url = cond;
      else if (cond) config.secret = cond;
    }
    const res = await apiFetch(`/api/ui/rooms/${encodeURIComponent(state.activeRoomId)}/triggers`, {
      method: "POST",
      body: JSON.stringify({ name, triggerType, config, action }),
    });
    if (res.ok) {
      state.roomModal = "";
      pushToast((roomCopy().triggerSavedToast || 'Trigger "{name}" added').replace("{name}", name));
      await loadRoomDetailById(state.activeRoomId);
      render();
    } else {
      pushToast(res.data?.error || "Failed to add trigger", true);
    }
    return;
  }

  if (e.target.id === "composer-form" && state.activeDetail) {
    e.preventDefault();
    const sid = state.activeDetail.id;
    await sendSessionPrompt(sid, state.draftBySession.get(sid) || "", { includeComposerExtras: true });
    return;
  }

  if (e.target.id === "create-project-form") {
    e.preventDefault();
    const projectVal = String(state.projectNameInput || "").trim();
    if (!projectVal || state.creatingProject) return;
    state.creatingProject = true;
    render();
    const res = await apiFetch("/api/ui/projects/create", {
      method: "POST",
      body: JSON.stringify({
        project: projectVal,
        parent_dir: state.projectParentDir || "",
        git_init: Boolean(state.projectGitInit),
      }),
    });
    state.creatingProject = false;
    if (res.ok) {
      const createdPath = res.data?.project?.path || "";
      const createdName = res.data?.project?.name || projectVal;
      const syncedCount = Array.isArray(res.data?.registeredEngines) ? res.data.registeredEngines.length : 0;
      state.showProjectModal = false;
      state.projectNameInput = "";
      if (createdPath) {
        state.projectFilters = [createdPath];
        syncLegacyFilterMirrors();
        state.createCwd = createdPath;
      }
      const pm = UI_COPY.projectModal || {};
      const msg = String(pm.createdToast || "Project ready: {name} ({n} tools synced)")
        .replace(/\{name\}/g, createdName)
        .replace(/\{n\}/g, String(syncedCount));
      pushToast(msg);
      await loadCockpitData({ targetId: state.selectedId });
    } else {
      pushToast(res.data?.error || UI_COPY.projectModal?.createFailed || "Failed to create project", true);
    }
    render();
    return;
  }

  if (e.target.id === "create-session-form") {
    e.preventDefault();
    const prompt = String(state.createPrompt || "").trim();
    if (!prompt || state.creating) return;
    const chosenEngine = state.createEngine;
    const chosenCwd = state.createCwd;
    const chosenModel = String(state.createModel || "").trim();
    const effOpts = resolveEffortOptionsForEngine(chosenEngine, chosenModel || resolveEngineCatalog(chosenEngine)?.defaultModel || "");
    const effort = state.createEffort && effOpts.includes(state.createEffort) ? state.createEffort : "";
    setSavedModelPref(chosenEngine, chosenModel);
    setSavedEffortPref(chosenEngine, effort);

    const prevSessions = state.sessions;
    const prevSelectedId = state.selectedId;
    const prevActiveDetail = state.activeDetail;
    const prevMobileOpen = state.mobileDetailOpen;

    const tempId = `optimistic:${Date.now()}`;
    const optimisticSess = {
      id: tempId,
      engine: chosenEngine,
      cwd: chosenCwd,
      projectPath: chosenCwd,
      projectName: chosenCwd ? String(chosenCwd).split(/[\\/]/).filter(Boolean).pop() || "" : "",
      title: prompt.slice(0, 60),
      preview: prompt.slice(0, 140),
      status: "running",
      canReply: true,
      canStop: false,
      updatedAt: new Date().toISOString(),
      timeline: [
        {
          kind: "user",
          seq: 1,
          text: prompt,
          time: new Date().toISOString(),
          _optimistic: true,
        },
      ],
    };

    state.creating = true;
    state.showCreateModal = false;
    state.createPrompt = "";
    state.sessions = [optimisticSess, ...prevSessions];
    state.selectedId = tempId;
    state.activeDetail = optimisticSess;
    state.stickyBottom = true;
    state.mobileDetailOpen = true;
    state.tabletDrawerOpen = false;
    render();

    let res;
    try {
      res = await apiFetch("/api/ui/sessions/create", {
        method: "POST",
        body: JSON.stringify({
          engine: chosenEngine,
          cwd: chosenCwd,
          newSession: true,
          model: chosenModel,
          effort,
          prompt,
        }),
      });
    } catch (err) {
      res = { ok: false, data: { error: err?.message || UI_COPY.session.createFailed } };
    }
    state.creating = false;
    if (res.ok) {
      if (res.data?.sessionKey) {
        const nextKey = res.data.sessionKey;
        const stillOnTemp = state.selectedId === tempId;
        state.sessions = state.sessions.map((s) => (s.id === tempId ? { ...s, id: nextKey } : s));
        if (stillOnTemp) {
          state.selectedId = nextKey;
          state.stickyBottom = true;
          persistSessionReadingAnchor(nextKey, { stickyBottom: true, anchorKey: "", anchorOffset: 0 });
          if (state.activeDetail?.id === tempId) {
            state.activeDetail = { ...state.activeDetail, id: nextKey };
          }
          syncSessionUrl({ id: nextKey, engine: chosenEngine, sessionId: nextKey.split(":").slice(1).join(":") }, { replace: true });
          const dRes = await fetchSessionDetail(nextKey, { silent: true });
          if (dRes && !dRes.unchanged && !dRes.aborted && state.selectedId === nextKey) {
            patchLiveRegions({ timelineChanged: true });
          }
        }
        void refreshSessionsSlice({ background: true });
        return;
      }
      state.sessions = state.sessions.filter((s) => s.id !== tempId);
      await loadCockpitData({ targetId: prevSelectedId });
      if (state.activeDetail) syncSessionUrl(state.activeDetail);
      render();
      return;
    }

    state.sessions = prevSessions;
    state.selectedId = prevSelectedId;
    state.activeDetail = prevActiveDetail;
    state.mobileDetailOpen = prevMobileOpen;
    state.createPrompt = prompt;
    state.showCreateModal = true;
    pushToast(res.data?.error || UI_COPY.session.createFailed, true);
    render();
    return;
  }

  if (e.target.id === "env-secret-form") {
    e.preventDefault();
    const wb = wbCopy();
    const key = String(state.envSecretKey || "").trim();
    const value = String(state.envSecretValue || "");
    const cwd = getActiveWorkspaceCwd();
    if (!cwd || state.envSecretSaving) return;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      pushToast(wb.envSecretInvalidKey || "Invalid environment variable name", true);
      document.getElementById("env-secret-key-input")?.focus();
      return;
    }
    if (!value) {
      document.getElementById("env-secret-value-input")?.focus();
      return;
    }

    state.envSecretSaving = true;
    render();
    const res = await apiFetch("/api/ui/workspace/env-secret", {
      method: "POST",
      body: JSON.stringify({ cwd, key, value }),
    });
    state.envSecretSaving = false;

    if (res.ok) {
      const savedKey = res.data?.key || key;
      const envFile = res.data?.envFile || ".env";
      const detectedSnap = state.envSecretDetected;
      const sid = state.activeDetail?.id;
      const wholeTemplate = String(
        wb.envSecretWholePrompt || "Please use {key} from project {file} (saved securely to {file})."
      )
        .replace(/\{key\}/g, savedKey)
        .replace(/\{file\}/g, envFile);
      const inlineTemplate = String(wb.envSecretInlineRef || "{key} (saved to {file})")
        .replace(/\{key\}/g, savedKey)
        .replace(/\{file\}/g, envFile);

      if (sid) {
        const curDraft = String(state.draftBySession.get(sid) || "");
        let match = detectedSnap;
        if (!match || !match.detected) {
          const fresh = detectPotentialSecret(curDraft);
          if (fresh.detected) {
            match = fresh;
          } else if (value && curDraft.includes(value)) {
            const idx = curDraft.indexOf(value);
            match = {
              detected: true,
              suggestedKey: savedKey,
              extractedValue: value,
              matchStart: idx,
              matchEnd: idx + value.length,
            };
          }
        }
        const nextDraft = buildEnvSafeReplacement(curDraft, match, savedKey, envFile, {
          wholeText: wholeTemplate,
          inlineRef: inlineTemplate,
        });
        state.draftBySession.set(sid, nextDraft);
      }

      closeEnvSecretModalState();
      render();
      const inp = document.getElementById("composer-input");
      if (inp) {
        autoResizeComposer(inp);
        inp.focus();
      }
      const baseToast = String(
        res.data?.updated
          ? wb.envSecretUpdatedToast || "Updated .env ({key})"
          : wb.envSecretSavedToast || "Saved to .env ({key})"
      ).replace(/\{key\}/g, savedKey);
      const toastMsg = res.data?.gitignoreUpdated
        ? `${baseToast} · ${wb.envSecretGitignoreNote || "added .env to .gitignore"}`
        : baseToast;
      pushToast(toastMsg);
    } else {
      pushToast(res.data?.error || wb.envSecretSaveFailed || "Failed to save .env", true);
      render();
    }
  }
});

document.addEventListener(
  "error",
  (e) => {
    const target = e.target;
    if (!(target instanceof HTMLMediaElement)) return;
    if (!target.dataset?.mediaPlayer) return;
    if (state.openFile && (state.openFile.kind === "video" || state.openFile.kind === "audio")) {
      state.openFile.mediaState = { ...(state.openFile.mediaState || {}), playbackError: true };
      patchRightPane();
    }
  },
  true
);

document.addEventListener("mouseover", (e) => {
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  const ringWrap = e.target instanceof Element ? e.target.closest("#composer-ring-wrap") : null;
  if (!ringWrap || !state.activeDetail) return;
  clearTimeout(ringHoverTimer);
  if (!state.ringPopoverOpen) {
    ringHoverTimer = setTimeout(() => {
      if (!state.ringPopoverOpen && state.activeDetail) {
        state.ringPopoverOpen = true;
        if (!state.quotaData && !state.quotaLoading) {
          void loadQuotaOverview({ refresh: false });
        }
        patchRingWrapOnly();
      }
    }, 90);
  }
});

document.addEventListener("mouseout", (e) => {
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  const ringWrap = e.target instanceof Element ? e.target.closest("#composer-ring-wrap") : null;
  if (!ringWrap) return;
  const nextEl = e.relatedTarget instanceof Element ? e.relatedTarget : null;
  if (nextEl && ringWrap.contains(nextEl)) return;
  clearTimeout(ringHoverTimer);
  if (state.ringPopoverOpen && !state.ringPopoverPinned) {
    ringHoverTimer = setTimeout(() => {
      if (state.ringPopoverOpen && !state.ringPopoverPinned) {
        state.ringPopoverOpen = false;
        patchRingWrapOnly();
      }
    }, 140);
  }
});

document.addEventListener("paste", (e) => {
  if (e.target?.id !== "composer-input" || !state.activeDetail?.canReply || !state.capabilities?.agents) return;
  const sid = state.activeDetail.id;
  const files = extractClipboardFiles(e.clipboardData);
  const plainText = e.clipboardData?.getData?.("text/plain") || "";
  if (files.length > 0 && !plainText) {
    e.preventDefault();
    void handleComposerFiles(files, sid);
    return;
  }
  if (shouldCollapsePastedText(plainText)) {
    e.preventDefault();
    const list = [...getSessionSnippets(sid)];
    list.push(buildPastedSnippet(plainText, list.length + 1));
    state.pastedSnippetsBySession.set(sid, list);
    patchComposerAttachmentTray();
    patchComposerSendButton();
  }
});

document.addEventListener("dragenter", (e) => {
  const card = e.target instanceof Element ? e.target.closest("#composer-form") : null;
  if (!card || !e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  composerDragDepth += 1;
  card.classList.add("is-drag-over");
});

document.addEventListener("dragover", (e) => {
  const card = e.target instanceof Element ? e.target.closest("#composer-form") : null;
  if (!card || !e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  card.classList.add("is-drag-over");
});

document.addEventListener("dragleave", (e) => {
  const card = e.target instanceof Element ? e.target.closest("#composer-form") : null;
  if (!card) return;
  const rel = e.relatedTarget instanceof Element ? e.relatedTarget : null;
  if (rel && card.contains(rel)) return;
  composerDragDepth = Math.max(0, composerDragDepth - 1);
  if (composerDragDepth === 0) {
    card.classList.remove("is-drag-over");
  }
});

document.addEventListener("drop", (e) => {
  const card = e.target instanceof Element ? e.target.closest("#composer-form") : null;
  composerDragDepth = 0;
  document.getElementById("composer-form")?.classList.remove("is-drag-over");
  if (!card || !state.activeDetail?.canReply || !state.capabilities?.agents) return;
  const files = e.dataTransfer?.files;
  if (!files || files.length === 0) return;
  e.preventDefault();
  void handleComposerFiles(files, state.activeDetail.id);
});

// ---- Session Title Hover Tooltip & Inline Rename ----
let titleTooltipEl = null;
let titleTooltipTimer = null;
let titleTooltipTarget = null;

function hideTitleTooltip() {
  if (titleTooltipTimer) {
    clearTimeout(titleTooltipTimer);
    titleTooltipTimer = null;
  }
  titleTooltipTarget = null;
  if (titleTooltipEl) {
    titleTooltipEl.classList.remove("is-visible");
  }
}

function ensureTitleTooltipEl() {
  if (titleTooltipEl && document.body.contains(titleTooltipEl)) return titleTooltipEl;
  const el = document.createElement("div");
  el.id = "lmcp-title-tooltip";
  el.className = "lmcp-title-tooltip";
  el.setAttribute("role", "tooltip");
  document.body.appendChild(el);
  titleTooltipEl = el;
  return el;
}

function isTitleOverflowing(el) {
  if (!el) return false;
  return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
}

function showTitleTooltipFor(el) {
  if (!el || !document.body.contains(el)) return;
  const full = String(el.dataset.fullTitle || "").trim();
  const orig = String(el.dataset.originalTitle || "").trim();
  const hasOrigDiff = Boolean(orig && orig !== full);
  if (!full || (!isTitleOverflowing(el) && !hasOrigDiff)) return;

  const tip = ensureTitleTooltipEl();
  tip.innerHTML = hasOrigDiff
    ? `<div class="lmcp-title-tooltip-main">${esc(full)}</div><div class="lmcp-title-tooltip-orig">${esc(UI_COPY.session.originalTitlePrefix)}${esc(orig)}</div>`
    : `<div class="lmcp-title-tooltip-main">${esc(full)}</div>`;
  tip.style.left = "-9999px";
  tip.style.top = "-9999px";
  tip.classList.add("is-visible");

  const rect = el.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const margin = 10;
  let left = rect.left;
  if (left + tipRect.width > window.innerWidth - margin) {
    left = Math.max(margin, window.innerWidth - tipRect.width - margin);
  }
  left = Math.max(margin, left);
  let top = rect.bottom + 8;
  if (top + tipRect.height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - tipRect.height - 8);
  }
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

document.addEventListener("mouseover", (e) => {
  const el = e.target instanceof Element ? e.target.closest(".session-title[data-full-title], .detail-title[data-full-title]") : null;
  if (!el) return;
  if (titleTooltipTarget === el) return;
  hideTitleTooltip();
  titleTooltipTarget = el;
  titleTooltipTimer = setTimeout(() => {
    if (titleTooltipTarget === el) showTitleTooltipFor(el);
  }, 180);
});

document.addEventListener("mouseout", (e) => {
  if (!titleTooltipTarget) return;
  const rel = e.relatedTarget instanceof Element ? e.relatedTarget : null;
  if (rel && titleTooltipTarget.contains(rel)) return;
  if (e.target instanceof Element && titleTooltipTarget.contains(e.target)) {
    hideTitleTooltip();
  }
});

document.addEventListener("scroll", hideTitleTooltip, true);
document.addEventListener("pointerdown", hideTitleTooltip, true);

function findSessionTitleTarget(id) {
  if (state.activeDetail && state.activeDetail.id === id) return state.activeDetail;
  return state.sessions.find((s) => s.id === id) || null;
}

function rerenderRenameRegion(scope) {
  if (scope === "header") {
    const hdr = document.getElementById("detail-header-region");
    if (hdr && state.activeDetail) {
      const next = htmlToElement(renderDetailPanelMarkup());
      const nextHdr = next?.querySelector?.("#detail-header-region") || (next?.id === "detail-header-region" ? next : null);
      if (nextHdr) {
        hdr.replaceWith(nextHdr);
        return;
      }
    }
    render();
    return;
  }
  patchSessionListOnly({ force: true });
}

function buildSessionShareUrls(session) {
  const deviceId = String(state.activeDeviceId || state.deviceId || "").trim();
  const engine = String(session?.engine || "").trim();
  const sid = String(session?.sessionId || session?.id || "").trim();
  const routePath = buildRemoteChatRoutePath({ deviceId, engine, sessionId: sid });
  let webUrl = routePath;
  try {
    webUrl = new URL(routePath, window.location.origin).toString();
  } catch {}
  const deepLink = buildOpenInAppDeepLink(webUrl);
  return { webUrl, deepLink };
}

async function copyTextWithFallback(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    pushToast(successMsg);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      pushToast(successMsg);
      return true;
    } catch {
      pushToast(text);
      return false;
    }
  }
}

async function copySessionField(id, kind = "title") {
  const target = findSessionTitleTarget(id);
  if (!target) return;
  if (kind === "id") {
    const sid = String(target.id || target.sessionId || "");
    await copyTextWithFallback(sid, UI_COPY.session.sessionIdCopied || "Session ID copied");
    return;
  }
  if (kind === "web" || kind === "deeplink") {
    const { webUrl, deepLink } = buildSessionShareUrls(target);
    if (kind === "deeplink") {
      await copyTextWithFallback(deepLink, UI_COPY.session.deepLinkCopied || "Deep link copied");
    } else {
      await copyTextWithFallback(webUrl, UI_COPY.session.webLinkCopied || "Web link copied");
    }
    return;
  }
  const text = String(target.title || UI_COPY.session.untitled);
  await copyTextWithFallback(text, UI_COPY.session.titleCopied || "Title copied");
}

function closeSessionActionMenu({ skipPatch = false } = {}) {
  if (!state.sessionMenuId) return;
  state.sessionMenuId = "";
  state.sessionMenuCopyOpen = false;
  state.sessionMenuAnchorRect = null;
  document.getElementById("session-action-menu-portal")?.remove();
  if (!skipPatch) {
    for (const btn of document.querySelectorAll('.session-inline-action-btn.is-open')) {
      btn.classList.remove("is-open");
      btn.setAttribute("aria-expanded", "false");
    }
    for (const item of document.querySelectorAll('.session-item.is-menu-open')) {
      item.classList.remove("is-menu-open");
    }
  }
}

function openSessionActionMenu(id, anchorEl) {
  const target = findSessionTitleTarget(id);
  if (!target) return;
  hideTitleTooltip();
  closeSessionActionMenu({ skipPatch: true });
  state.sessionMenuId = id;
  state.sessionMenuCopyOpen = false;
  if (anchorEl instanceof Element) {
    const r = anchorEl.getBoundingClientRect();
    state.sessionMenuAnchorRect = { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    anchorEl.classList.add("is-open");
    anchorEl.setAttribute("aria-expanded", "true");
    anchorEl.closest(".session-item")?.classList.add("is-menu-open");
  }
  syncSessionActionMenuPortal();
}

function syncSessionActionMenuPortal() {
  const id = state.sessionMenuId;
  const target = id ? findSessionTitleTarget(id) : null;
  if (!id || !target) {
    closeSessionActionMenu();
    return;
  }
  let portal = document.getElementById("session-action-menu-portal");
  if (!portal) {
    portal = document.createElement("div");
    portal.id = "session-action-menu-portal";
    portal.className = "session-action-menu-portal";
    document.body.appendChild(portal);
  }
  const isPinned = Boolean(target.pinned);
  const isArchived = Boolean(target.archived);
  const isRunning = target.status === "running";
  const copyOpen = Boolean(state.sessionMenuCopyOpen);
  portal.innerHTML = `
    <div class="session-action-menu" role="menu" data-session-menu-id="${esc(id)}">
      <button type="button" class="session-action-menu-item" role="menuitem" data-action="session-menu-rename" data-id="${esc(id)}">
        <span class="session-action-menu-ico">${ICONS.fileEdit}</span>
        <span class="session-action-menu-label">${esc(UI_COPY.session.rename || "Rename")}</span>
      </button>
      <button type="button" class="session-action-menu-item" role="menuitem" data-action="session-menu-pin" data-id="${esc(id)}">
        <span class="session-action-menu-ico">${isPinned ? ICONS.pinOff : ICONS.pin}</span>
        <span class="session-action-menu-label">${esc(isPinned ? UI_COPY.session.unpin || "Unpin" : UI_COPY.session.pin || "Pin")}</span>
      </button>
      ${
        isRunning
          ? `<button type="button" class="session-action-menu-item is-danger" role="menuitem" data-action="session-menu-stop" data-id="${esc(id)}">
              <span class="session-action-menu-ico">${ICONS.stop}</span>
              <span class="session-action-menu-label">${esc(UI_COPY.session.stop || "Stop")}</span>
            </button>`
          : ""
      }
      <div class="session-action-menu-sep" role="separator"></div>
      <button type="button" class="session-action-menu-item is-expandable${copyOpen ? " is-expanded" : ""}" role="menuitem" aria-expanded="${copyOpen ? "true" : "false"}" data-action="toggle-session-menu-copy" data-id="${esc(id)}">
        <span class="session-action-menu-ico">${ICONS.copy}</span>
        <span class="session-action-menu-label">${esc(UI_COPY.session.copyMenu || "Copy")}</span>
        <span class="session-action-menu-chev">${copyOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
      </button>
      ${
        copyOpen
          ? `<div class="session-action-menu-sub">
              <button type="button" class="session-action-menu-item is-sub" role="menuitem" data-action="session-menu-copy" data-copy-kind="title" data-id="${esc(id)}">
                <span class="session-action-menu-ico">${ICONS.fileText}</span>
                <span class="session-action-menu-label">${esc(UI_COPY.session.copyTitle || "Copy title")}</span>
              </button>
              <button type="button" class="session-action-menu-item is-sub" role="menuitem" data-action="session-menu-copy" data-copy-kind="id" data-id="${esc(id)}">
                <span class="session-action-menu-ico">${ICONS.hash}</span>
                <span class="session-action-menu-label">${esc(UI_COPY.session.copySessionId || "Copy session ID")}</span>
              </button>
              <button type="button" class="session-action-menu-item is-sub" role="menuitem" data-action="session-menu-copy" data-copy-kind="web" data-id="${esc(id)}">
                <span class="session-action-menu-ico">${ICONS.link}</span>
                <span class="session-action-menu-label">${esc(UI_COPY.session.copyWebLink || "Copy web link")}</span>
              </button>
              <button type="button" class="session-action-menu-item is-sub" role="menuitem" data-action="session-menu-copy" data-copy-kind="deeplink" data-id="${esc(id)}">
                <span class="session-action-menu-ico">${ICONS.smartphone}</span>
                <span class="session-action-menu-label">${esc(UI_COPY.session.copyDeepLink || "Copy deep link")}</span>
              </button>
            </div>`
          : ""
      }
      <div class="session-action-menu-sep" role="separator"></div>
      <button type="button" class="session-action-menu-item" role="menuitem" data-action="session-menu-archive" data-id="${esc(id)}">
        <span class="session-action-menu-ico">${isArchived ? ICONS.archiveRestore : ICONS.archive}</span>
        <span class="session-action-menu-label">${esc(isArchived ? UI_COPY.session.unarchive || "Unarchive" : UI_COPY.session.archive || "Archive")}</span>
      </button>
    </div>
  `;
  const menuEl = portal.querySelector(".session-action-menu");
  if (!menuEl) return;
  const pad = 8;
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const anchor = state.sessionMenuAnchorRect || { left: 16, right: 200, top: 64, bottom: 88 };
  const rect = menuEl.getBoundingClientRect();
  let left = anchor.right - rect.width;
  if (left < pad) left = Math.min(vw - rect.width - pad, Math.max(pad, anchor.left));
  if (left + rect.width > vw - pad) left = Math.max(pad, vw - rect.width - pad);
  let top = anchor.bottom + 4;
  if (top + rect.height > vh - pad) {
    const flipped = anchor.top - rect.height - 4;
    top = flipped >= pad ? flipped : Math.max(pad, vh - rect.height - pad);
  }
  menuEl.style.left = `${Math.round(left)}px`;
  menuEl.style.top = `${Math.round(top)}px`;
}

async function togglePinSession(id) {
  const target = findSessionTitleTarget(id);
  if (!target) return;
  const nextPinned = !Boolean(target.pinned);
  const nowTs = Date.now();
  const applyLocal = (obj, pinned, pinnedAt, archived) => {
    if (!obj) return;
    if (pinned) {
      obj.pinned = true;
      obj.pinnedAt = pinnedAt;
      if (archived === false) {
        delete obj.archived;
        delete obj.archivedAt;
      }
    } else {
      delete obj.pinned;
      delete obj.pinnedAt;
    }
  };
  const prevPinned = Boolean(target.pinned);
  const prevPinnedAt = target.pinnedAt || 0;
  const prevArchived = Boolean(target.archived);
  const prevArchivedAt = target.archivedAt || 0;

  for (const s of state.sessions) {
    if (s.id === id) applyLocal(s, nextPinned, nowTs, nextPinned ? false : undefined);
  }
  if (state.activeDetail && state.activeDetail.id === id) {
    applyLocal(state.activeDetail, nextPinned, nowTs, nextPinned ? false : undefined);
  }
  patchSessionListOnly({ force: true });

  try {
    const res = await apiFetch("/api/ui/sessions/pin", {
      method: "POST",
      body: JSON.stringify({ id, pinned: nextPinned }),
    });
    if (!res.ok) {
      throw new Error(res.data?.error || UI_COPY.session.pinFailed || "Failed to update pin");
    }
    const payload = res.data || {};
    for (const s of state.sessions) {
      if (s.id === id) applyLocal(s, Boolean(payload.pinned), Number(payload.pinnedAt) || nowTs, Boolean(payload.archived));
    }
    if (state.activeDetail && state.activeDetail.id === id) {
      applyLocal(state.activeDetail, Boolean(payload.pinned), Number(payload.pinnedAt) || nowTs, Boolean(payload.archived));
    }
    patchSessionListOnly({ force: true });
    pushToast(payload.pinned ? UI_COPY.session.pinnedToast || "Pinned" : UI_COPY.session.unpinnedToast || "Unpinned");
  } catch (err) {
    for (const s of state.sessions) {
      if (s.id === id) {
        applyLocal(s, prevPinned, prevPinnedAt);
        if (prevArchived) {
          s.archived = true;
          s.archivedAt = prevArchivedAt;
        }
      }
    }
    patchSessionListOnly({ force: true });
    pushToast(`${UI_COPY.session.pinFailed || "Pin failed"}: ${err?.message || String(err)}`, true);
  }
}

async function toggleArchiveSession(id) {
  const target = findSessionTitleTarget(id);
  if (!target) return;
  const nextArchived = !Boolean(target.archived);
  const nowTs = Date.now();
  const prevArchived = Boolean(target.archived);
  const prevArchivedAt = target.archivedAt || 0;
  const prevPinned = Boolean(target.pinned);
  const prevPinnedAt = target.pinnedAt || 0;

  const applyLocal = (obj, archived, archivedAt, pinned) => {
    if (!obj) return;
    if (archived) {
      obj.archived = true;
      obj.archivedAt = archivedAt;
      if (pinned === false) {
        delete obj.pinned;
        delete obj.pinnedAt;
      }
    } else {
      delete obj.archived;
      delete obj.archivedAt;
    }
  };

  for (const s of state.sessions) {
    if (s.id === id) applyLocal(s, nextArchived, nowTs, nextArchived ? false : undefined);
  }
  if (state.activeDetail && state.activeDetail.id === id) {
    applyLocal(state.activeDetail, nextArchived, nowTs, nextArchived ? false : undefined);
  }
  if (state.showArchived && getArchivedSessionsCount() === 0) {
    state.showArchived = false;
  }
  patchSessionListOnly({ force: true });

  try {
    const res = await apiFetch("/api/ui/sessions/archive", {
      method: "POST",
      body: JSON.stringify({ id, archived: nextArchived }),
    });
    if (!res.ok) {
      throw new Error(res.data?.error || UI_COPY.session.archiveFailed || "Failed to update archive");
    }
    const payload = res.data || {};
    for (const s of state.sessions) {
      if (s.id === id) applyLocal(s, Boolean(payload.archived), Number(payload.archivedAt) || nowTs, Boolean(payload.pinned));
    }
    if (state.activeDetail && state.activeDetail.id === id) {
      applyLocal(state.activeDetail, Boolean(payload.archived), Number(payload.archivedAt) || nowTs, Boolean(payload.pinned));
    }
    if (state.showArchived && getArchivedSessionsCount() === 0) {
      state.showArchived = false;
    }
    patchSessionListOnly({ force: true });
    pushToast(payload.archived ? UI_COPY.session.archivedToast || "Archived" : UI_COPY.session.unarchivedToast || "Unarchived");
  } catch (err) {
    for (const s of state.sessions) {
      if (s.id === id) {
        applyLocal(s, prevArchived, prevArchivedAt);
        if (prevPinned) {
          s.pinned = true;
          s.pinnedAt = prevPinnedAt;
        }
      }
    }
    patchSessionListOnly({ force: true });
    pushToast(`${UI_COPY.session.archiveFailed || "Archive failed"}: ${err?.message || String(err)}`, true);
  }
}

async function stopSessionById(id) {
  if (!id) return;
  try {
    const res = await apiFetch("/api/ui/sessions/stop", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
    if (!res.ok) {
      throw new Error(res.data?.error || UI_COPY.session.stopFailed || "Stop failed");
    }
    pushToast(UI_COPY.session.stoppedToast || "Session stopped");
    void refreshSessionsSlice({ background: true });
  } catch (err) {
    pushToast(`${UI_COPY.session.stopFailed || "Stop failed"}: ${err?.message || String(err)}`, true);
  }
}

function startRenameSession(id, scope = "sidebar") {
  const target = findSessionTitleTarget(id);
  if (!target) return;
  hideTitleTooltip();
  const prevScope = state.editingSessionScope;
  state.editingSessionId = id;
  state.editingSessionScope = scope;
  state.editingSessionDraft = String(target.title || "");
  state.renamingSession = false;
  if (prevScope && prevScope !== scope) rerenderRenameRegion(prevScope);
  rerenderRenameRegion(scope);
  requestAnimationFrame(() => {
    const inputId = scope === "header" ? "detail-rename-input" : "session-rename-input";
    const input = document.getElementById(inputId);
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  });
}

function cancelRenameSession() {
  const prevScope = state.editingSessionScope;
  state.editingSessionId = "";
  state.editingSessionScope = "";
  state.editingSessionDraft = "";
  state.renamingSession = false;
  if (prevScope) rerenderRenameRegion(prevScope);
}

async function commitRenameSession() {
  const id = state.editingSessionId;
  const scope = state.editingSessionScope;
  if (!id || state.renamingSession) return;
  const inputId = scope === "header" ? "detail-rename-input" : "session-rename-input";
  const inputEl = document.getElementById(inputId);
  const rawTitle = inputEl instanceof HTMLInputElement ? inputEl.value : state.editingSessionDraft;
  const cleanTitle = String(rawTitle ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);

  const prevSnap = new Map();
  const snapshotObj = (obj) => {
    if (!obj || prevSnap.has(obj)) return;
    prevSnap.set(obj, { title: obj.title, originalTitle: obj.originalTitle, hasCustomTitle: obj.hasCustomTitle });
  };
  const applyRenamePatch = (obj, nextTitle, nextOrig, hasCustom) => {
    if (!obj) return;
    obj.title = nextTitle || obj.originalTitle || obj.title;
    obj.hasCustomTitle = hasCustom;
    if (hasCustom) {
      obj.originalTitle = nextOrig || obj.originalTitle || "";
    } else {
      delete obj.originalTitle;
    }
  };

  for (const s of state.sessions) {
    if (s.id === id) {
      snapshotObj(s);
      applyRenamePatch(s, cleanTitle || s.originalTitle || s.title, s.originalTitle || s.title, Boolean(cleanTitle));
    }
  }
  if (state.activeDetail && state.activeDetail.id === id) {
    snapshotObj(state.activeDetail);
    applyRenamePatch(
      state.activeDetail,
      cleanTitle || state.activeDetail.originalTitle || state.activeDetail.title,
      state.activeDetail.originalTitle || state.activeDetail.title,
      Boolean(cleanTitle)
    );
  }
  const cached = detailCache.get(id);
  if (cached?.session) {
    snapshotObj(cached.session);
    applyRenamePatch(
      cached.session,
      cleanTitle || cached.session.originalTitle || cached.session.title,
      cached.session.originalTitle || cached.session.title,
      Boolean(cleanTitle)
    );
  }

  state.editingSessionId = "";
  state.editingSessionScope = "";
  state.editingSessionDraft = "";
  state.renamingSession = true;
  patchSessionListOnly({ force: true });
  if (state.activeDetail && state.activeDetail.id === id) {
    rerenderRenameRegion("header");
  }

  try {
    const res = await apiFetch("/api/ui/sessions/rename", {
      method: "POST",
      body: JSON.stringify({ id, title: rawTitle }),
    });
    if (!res.ok) {
      throw new Error(res.data?.error || UI_COPY.session.renameFailed || "Rename failed");
    }
    const payload = res.data || {};
    const nextTitle = String(payload.title || "");
    const nextOrig = String(payload.originalTitle || "");
    const hasCustom = Boolean(payload.hasCustomTitle);

    for (const s of state.sessions) {
      if (s.id === id) applyRenamePatch(s, nextTitle, nextOrig, hasCustom);
    }
    if (state.activeDetail && state.activeDetail.id === id) {
      applyRenamePatch(state.activeDetail, nextTitle, nextOrig, hasCustom);
    }
    if (cached?.session) {
      applyRenamePatch(cached.session, nextTitle, nextOrig, hasCustom);
    }

    state.renamingSession = false;
    patchSessionListOnly({ force: true });
    if (state.activeDetail && state.activeDetail.id === id) {
      rerenderRenameRegion("header");
    }
    pushToast(payload.cleared ? UI_COPY.session.renameReset : UI_COPY.session.renameSaved);
    if (!isLeftListRefreshFrozen()) scheduleDeferredListFlush(60);
  } catch (err) {
    for (const [obj, prev] of prevSnap.entries()) {
      obj.title = prev.title;
      obj.hasCustomTitle = prev.hasCustomTitle;
      if (prev.originalTitle !== undefined) obj.originalTitle = prev.originalTitle;
      else delete obj.originalTitle;
    }
    state.renamingSession = false;
    patchSessionListOnly({ force: true });
    if (state.activeDetail && state.activeDetail.id === id) {
      rerenderRenameRegion("header");
    }
    pushToast(`${UI_COPY.session.renameFailed}: ${err?.message || String(err)}`, true);
  }
}

document.addEventListener("dblclick", (e) => {
  const titleEl = e.target instanceof Element ? e.target.closest(".detail-title[data-rename-id]") : null;
  if (!titleEl) return;
  const id = titleEl.dataset.renameId || "";
  if (id) {
    e.preventDefault();
    startRenameSession(id, "header");
  }
});

document.addEventListener("input", (e) => {
  const el = e.target;
  if (el instanceof HTMLInputElement && (el.id === "session-rename-input" || el.id === "detail-rename-input")) {
    state.editingSessionDraft = el.value;
  } else if (el instanceof HTMLInputElement && el.id === "web-peer-join-input") {
    state.peersJoinInput = el.value;
  } else if (el instanceof HTMLInputElement && el.id === "web-peer-alias-input") {
    state.peersEditingAlias = el.value;
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.sessionMenuId) {
    e.preventDefault();
    closeSessionActionMenu();
    return;
  }
  const el = e.target;
  if (el instanceof HTMLInputElement && (el.id === "session-rename-input" || el.id === "detail-rename-input")) {
    if (e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void commitRenameSession();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelRenameSession();
    }
  }
});

window.addEventListener("resize", () => {
  if (state.sessionMenuId) closeSessionActionMenu();
});
document.addEventListener(
  "scroll",
  (e) => {
    if (!state.sessionMenuId) return;
    const t = e.target;
    if (t instanceof Element && t.closest("#session-action-menu-portal")) return;
    closeSessionActionMenu();
  },
  true
);

function bindInstantTooltips() {
  if (typeof window === "undefined" || window.__lmcpTooltipBound) return;
  window.__lmcpTooltipBound = true;
  const finePointer = typeof window.matchMedia === "function" ? window.matchMedia("(hover: hover) and (pointer: fine)") : null;
  let tipEl = null;
  let activeTarget = null;
  let showTimer = null;

  function ensureTipEl() {
    if (tipEl && tipEl.isConnected) return tipEl;
    tipEl = document.createElement("div");
    tipEl.id = "lmcp-tooltip";
    tipEl.className = "lmcp-tooltip";
    tipEl.setAttribute("role", "tooltip");
    document.body.appendChild(tipEl);
    return tipEl;
  }

  function hideTip() {
    if (showTimer) {
      clearTimeout(showTimer);
      showTimer = null;
    }
    activeTarget = null;
    if (tipEl) {
      tipEl.classList.remove("is-visible");
    }
  }

  function positionAndShow(target) {
    if (!target || !target.isConnected) {
      hideTip();
      return;
    }
    const text = String(target.getAttribute("data-tip") || "").trim();
    if (!text) {
      hideTip();
      return;
    }
    const el = ensureTipEl();
    el.textContent = text;
    el.classList.remove("is-visible");
    el.style.left = "0px";
    el.style.top = "0px";
    const tr = target.getBoundingClientRect();
    if (tr.width <= 0 || tr.height <= 0) return;
    const tipRect = el.getBoundingClientRect();
    const gap = 7;
    let left = tr.left + (tr.width - tipRect.width) / 2;
    left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, left));
    let top = tr.bottom + gap;
    if (top + tipRect.height > window.innerHeight - 8) {
      top = Math.max(8, tr.top - tipRect.height - gap);
    }
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.classList.add("is-visible");
  }

  function scheduleShow(target, delayMs = 110) {
    if (!target) return;
    const text = String(target.getAttribute("data-tip") || "").trim();
    if (!text) return;
    if (activeTarget === target && tipEl?.classList.contains("is-visible")) return;
    if (showTimer) clearTimeout(showTimer);
    activeTarget = target;
    showTimer = setTimeout(() => {
      showTimer = null;
      if (activeTarget === target) positionAndShow(target);
    }, delayMs);
  }

  document.addEventListener("pointerover", (e) => {
    if (e.pointerType && e.pointerType !== "mouse" && e.pointerType !== "pen") return;
    if (finePointer && !finePointer.matches) return;
    const target = e.target instanceof Element ? e.target.closest("[data-tip]") : null;
    if (!target) {
      if (activeTarget) hideTip();
      return;
    }
    scheduleShow(target, 110);
  });

  document.addEventListener("pointerout", (e) => {
    if (!activeTarget) return;
    const rel = e.relatedTarget instanceof Element ? e.relatedTarget.closest("[data-tip]") : null;
    if (rel !== activeTarget) hideTip();
  });

  document.addEventListener("focusin", (e) => {
    const target = e.target instanceof Element ? e.target.closest("[data-tip]") : null;
    if (target && target.matches(":focus-visible")) scheduleShow(target, 80);
  });
  document.addEventListener("focusout", hideTip);
  document.addEventListener("pointerdown", hideTip, true);
  document.addEventListener("scroll", hideTip, true);
  window.addEventListener("blur", hideTip);
  window.addEventListener("resize", hideTip);
}

bindInstantTooltips();
void bootstrap();
