import { escHtml as esc } from "/assets/markdown.js";

export function renderAskUserQuestionCardMarkup(
  q,
  { draft = null, copy = {}, icons = {}, formatRelativeTime = (x) => x || "", highlightedId = "" } = {}
) {
  if (!q) return "";
  const c = copy || {};
  const isPending = q.status === "pending";
  const isHighlighted = Boolean(highlightedId && highlightedId === q.id);
  const selectedSet = draft?.selected instanceof Set ? draft.selected : new Set(Array.isArray(q.selectedOptions) ? q.selectedOptions : []);
  const freeText = draft && typeof draft.freeText === "string" ? draft.freeText : q.answerText || "";
  const submitting = Boolean(draft?.submitting);
  const options = Array.isArray(q.options) ? q.options : [];
  const caller = q.callerAgent || q.engine || "agent";
  const statusLabel = isPending ? c.askPendingBadge || "Pending" : c.askAnsweredBadge || "Answered";

  return `
    <div class="ask-durable-card${isPending ? " is-pending" : " is-settled"}${isHighlighted ? " is-highlighted" : ""}" data-question-id="${esc(q.id)}">
      <div class="ask-durable-head">
        <div class="ask-durable-caller">
          <span class="status-dot ${isPending ? "status-running" : "status-ready"}" aria-hidden="true"></span>
          <span class="ask-durable-agent">@${esc(caller)}</span>
          ${q.roomId ? `<span class="room-fui-badge">${esc(q.roomId)}</span>` : ""}
        </div>
        <div class="ask-durable-head-right">
          <span class="ask-durable-badge${isPending ? " is-gold" : ""}">${esc(statusLabel)}</span>
          ${q.createdAt ? `<span class="session-time">${esc(formatRelativeTime(q.createdAt))}</span>` : ""}
        </div>
      </div>
      <div class="ask-durable-title">${esc(q.title || "")}</div>
      ${
        q.contextSummary && q.contextSummary !== q.title
          ? `<div class="ask-durable-ctx">${esc(q.contextSummary)}</div>`
          : ""
      }
      ${
        isPending
          ? `
            ${
              options.length > 0
                ? `<div class="ask-durable-options" role="group" aria-label="${esc(q.multiSelect ? c.askMultiHint || "Multi-select" : c.askSingleHint || "Single-select")}">
                    ${options
                      .map((opt) => {
                        const active = selectedSet.has(opt);
                        return `
                          <button
                            type="button"
                            class="ask-durable-opt-btn${active ? " is-selected" : ""}"
                            data-action="ask-toggle-option"
                            data-question-id="${esc(q.id)}"
                            data-option="${esc(opt)}"
                            data-multi="${q.multiSelect ? "1" : "0"}"
                            aria-pressed="${active ? "true" : "false"}"
                            ${submitting ? "disabled" : ""}
                          >
                            <span class="ask-opt-mark">${active ? icons.check || "✓" : ""}</span>
                            <span>${esc(opt)}</span>
                          </button>
                        `;
                      })
                      .join("")}
                  </div>`
                : ""
            }
            ${
              q.allowFreeText !== false
                ? `<input
                    type="text"
                    class="ask-freetext-input"
                    data-question-id="${esc(q.id)}"
                    value="${esc(freeText)}"
                    placeholder="${esc(c.askFreeTextPlaceholder || "Add custom note (optional)...")}"
                    autocomplete="off"
                    ${submitting ? "disabled" : ""}
                  />`
                : ""
            }
            <div class="ask-durable-actions">
              <button
                type="button"
                class="btn btn-gold btn-compact"
                data-action="ask-submit"
                data-question-id="${esc(q.id)}"
                ${submitting ? "disabled" : ""}
              >${esc(c.askSubmitBtn || "Submit & Wake")}</button>
              <button
                type="button"
                class="btn btn-ghost btn-compact"
                data-action="ask-dismiss"
                data-question-id="${esc(q.id)}"
                ${submitting ? "disabled" : ""}
              >${esc(c.askDismissBtn || "Dismiss")}</button>
            </div>
          `
          : `
            <div class="ask-durable-answer-summary">
              ${
                Array.isArray(q.selectedOptions) && q.selectedOptions.length > 0
                  ? `<span class="ask-durable-ans-pill">${esc(q.selectedOptions.join(" · "))}</span>`
                  : ""
              }
              ${q.answerText ? `<span class="ask-durable-ans-text">${esc(q.answerText)}</span>` : ""}
            </div>
          `
      }
    </div>
  `;
}

export function renderMobileQuickAddPopoverMarkup({
  open = false,
  isAndroid = false,
  batchMode = false,
  copy = {},
  icons = {},
} = {}) {
  if (!open) return "";
  const c = copy || {};
  return `
    <div class="combo-popover mobile-quick-add-popover" role="menu" data-combo-popover="mobile-quick-add">
      <button type="button" class="topbar-more-item" data-action="room-open-create-modal">
        <span class="topbar-more-item-main">${icons.layers || icons.plus || "+"}<span>${esc(c.quickNewRoom || "New Group Room")}</span></span>
      </button>
      <button type="button" class="topbar-more-item" data-action="open-create">
        <span class="topbar-more-item-main">${icons.plus || "+"}<span>${esc(c.quickNewDirect || "New Direct Chat")}</span></span>
      </button>
      ${
        isAndroid
          ? `<button type="button" class="topbar-more-item" data-action="me-open-connect">
              <span class="topbar-more-item-main">${icons.smartphone || icons.laptop || ""}<span>${esc(c.quickScanDevice || "Scan to Connect PC")}</span></span>
            </button>`
          : ""
      }
      <div class="topbar-more-divider"></div>
      <button type="button" class="topbar-more-item" data-action="room-open-templates-modal">
        <span class="topbar-more-item-main">${icons.sliders || ""}<span>${esc(c.templatesTitle || "Bot Templates")}</span></span>
      </button>
      <button type="button" class="topbar-more-item" data-action="toggle-batch-mode">
        <span class="topbar-more-item-main">${icons.check || ""}<span>${esc(batchMode ? c.cancelBtn || "Done" : c.quickBatchManage || "Batch Manage")}</span></span>
      </button>
    </div>
  `;
}

export function renderDesktopLeftRailMarkup({
  activeTab = "messages",
  pendingQuestionCount = 0,
  hasUpdateAvailable = false,
  copy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const badgeNum = Number(pendingQuestionCount || 0);
  const items = [
    { id: "messages", label: c.tabMessages || "Chats", icon: icons.messageSquare || icons.terminal || "" },
    { id: "contacts", label: c.tabContacts || "Contacts", icon: icons.users || icons.layers || "" },
    { id: "me", label: c.tabMe || "Me", icon: icons.user || icons.shield || "", badge: badgeNum, dot: Boolean(hasUpdateAvailable) && badgeNum === 0 },
  ];
  return `
    <nav id="desktop-left-rail" class="desktop-left-rail" role="tablist" aria-orientation="vertical" aria-label="Primary">
      ${items
        .map(
          (item) => `
            <button
              type="button"
              role="tab"
              class="desktop-rail-tab${activeTab === item.id ? " is-active" : ""}"
              data-action="mobile-switch-tab"
              data-mobile-tab="${esc(item.id)}"
              title="${esc(item.label)}"
              aria-label="${esc(item.label)}"
              aria-selected="${activeTab === item.id ? "true" : "false"}"
            >
              <span class="desktop-rail-icon">
                ${item.icon}
                ${item.badge > 0 ? `<span class="desktop-rail-badge">${item.badge > 99 ? "99+" : item.badge}</span>` : item.dot ? `<span class="desktop-rail-dot" aria-hidden="true"></span>` : ""}
              </span>
              <span class="desktop-rail-label">${esc(item.label)}</span>
            </button>
          `
        )
        .join("")}
    </nav>
  `;
}

export function renderMobileBottomNavMarkup({
  activeTab = "messages",
  pendingQuestionCount = 0,
  hasUpdateAvailable = false,
  copy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const badgeNum = Number(pendingQuestionCount || 0);
  const items = [
    { id: "messages", label: c.tabMessages || "Chats", icon: icons.messageSquare || icons.terminal || "" },
    { id: "contacts", label: c.tabContacts || "Contacts", icon: icons.users || icons.layers || "" },
    { id: "me", label: c.tabMe || "Me", icon: icons.user || icons.shield || "", badge: badgeNum, dot: Boolean(hasUpdateAvailable) && badgeNum === 0 },
  ];
  return `
    <nav id="mobile-bottom-nav" class="mobile-bottom-nav" role="tablist" aria-label="Primary">
      ${items
        .map(
          (item) => `
            <button
              type="button"
              role="tab"
              class="mobile-bottom-tab${activeTab === item.id ? " is-active" : ""}"
              data-action="mobile-switch-tab"
              data-mobile-tab="${esc(item.id)}"
              aria-selected="${activeTab === item.id ? "true" : "false"}"
            >
              <span class="mobile-bottom-tab-icon">
                ${item.icon}
                ${item.badge > 0 ? `<span class="mobile-tab-badge">${item.badge > 99 ? "99+" : item.badge}</span>` : item.dot ? `<span class="mobile-tab-dot" aria-hidden="true"></span>` : ""}
              </span>
              <span class="mobile-bottom-tab-label">${esc(item.label)}</span>
            </button>
          `
        )
        .join("")}
    </nav>
  `;
}

export function renderMobileContactsTabMarkup({
  devices = [],
  engines = [],
  templates = [],
  rooms = [],
  activeDeviceId = "",
  serverName = "",
  engineLabel = (e) => e,
  copy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const devList = Array.isArray(devices) && devices.length > 0
    ? devices
    : [{ deviceId: activeDeviceId || "local", alias: serverName || "LocalMCP", isSelf: true, online: true }];
  const allEngines = (Array.isArray(engines) ? engines : []).filter((e) => e && e.engine);
  const installedEngines = allEngines.filter((e) => Boolean(e.available || e.cliReady || e.running));
  const uninstalledEngines = allEngines.filter((e) => !Boolean(e.available || e.cliReady || e.running));

  const renderEngineRow = (eng, ready) => {
    const name = engineLabel(eng.engine);
    return `
      <button type="button" class="mobile-contact-row${ready ? "" : " is-uninstalled"}" data-action="contacts-start-engine" data-engine="${esc(eng.engine)}">
        <span class="mobile-contact-avatar">${esc(String(name).slice(0, 2).toUpperCase())}</span>
        <span class="mobile-contact-body">
          <span class="mobile-contact-title">${esc(name)}</span>
          <span class="mobile-contact-meta">${esc(eng.engine)}</span>
        </span>
        <span class="btn btn-compact${ready ? " btn-gold" : ""}">${esc(c.startDirectBtn || "Chat")}</span>
      </button>
    `;
  };

  return `
    <div class="mobile-tab-panel" data-tab-panel="contacts">
      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsDevicesTag || "Connected Devices")} · ${devList.length} ]</span>
          <button type="button" class="btn btn-compact" data-action="open-peers-modal">${icons.plus || "+"}</button>
        </div>
        <div class="mobile-tab-cards">
          ${devList
            .map((dev) => {
              const name = dev.alias || dev.name || dev.hostname || dev.deviceId || "Device";
              const online = Boolean(dev.isSelf || dev.online || dev.status === "online");
              const active = !activeDeviceId ? Boolean(dev.isSelf) : dev.deviceId === activeDeviceId;
              return `
                <button
                  type="button"
                  class="mobile-contact-row${active ? " is-active" : ""}"
                  data-action="select-peer-device"
                  data-device-id="${esc(dev.deviceId || "")}"
                >
                  <span class="mobile-contact-avatar">${esc(String(name).slice(0, 2).toUpperCase())}</span>
                  <span class="mobile-contact-body">
                    <span class="mobile-contact-title">${esc(name)}</span>
                    <span class="mobile-contact-meta">${esc(dev.deviceId || "")}</span>
                  </span>
                  <span class="status-pill ${online ? "status-ready" : "status-waiting"}"><span class="status-dot"></span></span>
                </button>
              `;
            })
            .join("")}
        </div>
      </section>

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsRoomsTag || "Collab Rooms")} · ${rooms.length} ]</span>
          <button type="button" class="btn btn-gold btn-compact" data-action="room-open-create-modal">${icons.plus || "+"}<span>${esc(c.newRoomBtn || "Room")}</span></button>
        </div>
        <div class="mobile-tab-cards">
          ${
            rooms.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.emptyRoomsTitle || "No rooms yet")}</div>`
              : rooms
                  .map((r) => {
                    const mCount = Number(r.memberCount || 0);
                    const mText = (c.memberCountLabel || "{n} members").replace("{n}", String(mCount));
                    return `
                      <button type="button" class="mobile-contact-row" data-action="room-select" data-room-id="${esc(r.id)}">
                        <span class="room-avatar-grid" aria-hidden="true"><span></span><span></span><span></span><span></span></span>
                        <span class="mobile-contact-body">
                          <span class="mobile-contact-title">${esc(r.title || r.id)}</span>
                          <span class="mobile-contact-meta">${esc(mText)}</span>
                        </span>
                        <span class="btn btn-ghost btn-compact">${esc(c.openRoomBtn || "Open")}</span>
                      </button>
                    `;
                  })
                  .join("")
          }
        </div>
      </section>

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsBotsTag || "Agent Engines")} · ${installedEngines.length} ]</span>
        </div>
        <div class="mobile-tab-cards">
          ${
            installedEngines.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.noInstalledEnginesHint || "No installed AI engines available")}</div>`
              : installedEngines.map((eng) => renderEngineRow(eng, true)).join("")
          }
        </div>
        ${
          uninstalledEngines.length > 0
            ? `<details class="contacts-uninstalled-details">
                <summary class="contacts-uninstalled-summary">${esc((c.uninstalledEnginesLabel || "Not installed ({n})").replace("{n}", String(uninstalledEngines.length)))}</summary>
                <div class="mobile-tab-cards contacts-uninstalled-list">
                  ${uninstalledEngines.map((eng) => renderEngineRow(eng, false)).join("")}
                </div>
              </details>`
            : ""
        }
      </section>

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsTemplatesTag || "Bot Templates")} · ${templates.length} ]</span>
          <button type="button" class="btn btn-compact" data-action="room-open-templates-modal">${icons.plus || "+"}<span>${esc(c.templatesBtn || "Templates")}</span></button>
        </div>
        <div class="mobile-tab-cards">
          ${
            templates.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.emptyTemplates || "No templates yet")}</div>`
              : templates
                  .map(
                    (tpl) => `
                      <div class="mobile-contact-row is-static">
                        <span class="mobile-contact-avatar">${esc(String(tpl.name || "T").slice(0, 2).toUpperCase())}</span>
                        <span class="mobile-contact-body">
                          <span class="mobile-contact-title">${esc(tpl.name)}</span>
                          <span class="mobile-contact-meta">${esc(tpl.engine || "auto")} · ${esc(tpl.restrictedSandbox ? c.meRestrictedSandboxTag || "Read-only Sandbox" : c.meFullCapabilityTag || "POLICY_ACK Full")}</span>
                        </span>
                      </div>
                    `
                  )
                  .join("")
          }
        </div>
      </section>
    </div>
  `;
}

export function renderMobileAutomationTabMarkup({
  questions = [],
  questionDrafts = new Map(),
  rooms = [],
  triggersByRoom = new Map(),
  highlightedQuestionId = "",
  copy = {},
  icons = {},
  formatRelativeTime = (x) => x || "",
} = {}) {
  const c = copy || {};
  const qList = Array.isArray(questions) ? questions : [];
  const pendingCount = qList.filter((q) => q.status === "pending").length;
  const triggerItems = [];
  for (const r of Array.isArray(rooms) ? rooms : []) {
    const trgs = triggersByRoom.get(r.id) || [];
    for (const trg of trgs) {
      triggerItems.push({ room: r, trigger: trg });
    }
  }

  return `
    <div class="mobile-tab-panel" data-tab-panel="automation">
      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.askInboxTag || "Pending Questions")} · ${pendingCount} ]</span>
        </div>
        <div class="mobile-tab-cards">
          ${
            qList.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.askInboxEmpty || "No pending questions")}</div>`
              : qList
                  .map((q) =>
                    renderAskUserQuestionCardMarkup(q, {
                      draft: questionDrafts.get(q.id) || null,
                      highlightedId: highlightedQuestionId,
                      copy: c,
                      icons,
                      formatRelativeTime,
                    })
                  )
                  .join("")
          }
        </div>
      </section>

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.automationTriggersTag || "Trigger Rules")} · ${triggerItems.length} ]</span>
        </div>
        <div class="mobile-tab-cards">
          ${
            triggerItems.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.automationEmptyTriggers || "No trigger rules yet")}</div>`
              : triggerItems
                  .map(
                    ({ room, trigger }) => `
                      <div class="room-trigger-card${trigger.enabled ? "" : " is-disabled"}" data-trigger-id="${esc(trigger.id)}">
                        <div class="room-trigger-row-top">
                          <span class="room-trigger-name">${esc(trigger.name)}</span>
                          <button
                            type="button"
                            class="room-switch-btn${trigger.enabled ? " is-on" : ""}"
                            data-action="room-toggle-trigger"
                            data-room-id="${esc(room.id)}"
                            data-trigger-id="${esc(trigger.id)}"
                            data-next-enabled="${trigger.enabled ? "0" : "1"}"
                            aria-pressed="${trigger.enabled ? "true" : "false"}"
                          ><span class="room-switch-knob"></span></button>
                        </div>
                        <div class="room-trigger-row-bot">
                          <span class="room-fui-badge">${esc(room.title || room.id)}</span>
                          <span class="room-trigger-meta">${esc(trigger.triggerType)} · #${Number(trigger.fireCount || 0)}</span>
                        </div>
                      </div>
                    `
                  )
                  .join("")
          }
        </div>
      </section>
    </div>
  `;
}

export function renderMobileMeTabMarkup({
  serverName = "LocalMCP",
  deviceId = "",
  policy = null,
  policyDraft = null,
  isAndroid = false,
  appUpdateSlotHtml = "",
  themeMode = "auto",
  langPref = "auto",
  meSubView = "",
  devicesCount = 1,
  pendingQuestionCount = 0,
  updateStatus = null,
  currentVersion = "",
  connectionMode = "",
  netTelemetryText = "",
  routePref = "auto",
  netDiag = null,
  automationHtml = "",
  permsLabel = "",
  quotaLabel = "",
  logoutLabel = "",
  copy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const effPolicy = policyDraft || policy || { policyMd: "", policyAckToken: "", defaultRestrictedSandbox: false };
  const langs = [
    { id: "auto", label: wbCopy.langAuto || "Auto" },
    { id: "zh", label: "简体中文" },
    { id: "en", label: "English" },
    { id: "ja", label: "日本語" },
  ];
  const curLangObj = langs.find((l) => l.id === langPref) || langs[0];
  const chev = icons.chevronRight || "";
  const backIcon = icons.back || "";
  const sub = String(meSubView || "");

  if (sub === "policy") {
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="policy">
        <div class="tg-settings-header">
          <button type="button" class="tg-settings-back" data-action="me-subview-back" aria-label="${esc(c.meBackLabel || "Back")}">
            ${backIcon}<span>${esc(c.mePolicyTag || "Global POLICY.md")}</span>
          </button>
        </div>
        <div class="me-policy-card">
          <div class="me-policy-token-row">
            <span class="me-policy-token-label">${esc(c.mePolicyTokenLabel || "POLICY_ACK")}</span>
            <code class="me-policy-token-val">${esc(effPolicy.policyAckToken || "")}</code>
            <button type="button" class="btn btn-compact" data-action="me-rotate-policy-token">${esc(c.mePolicyRotateBtn || "Rotate")}</button>
          </div>
          <textarea
            id="me-policy-md-input"
            class="me-policy-textarea"
            rows="7"
            spellcheck="false"
          >${esc(effPolicy.policyMd || "")}</textarea>
          <div class="me-policy-foot">
            <label class="toggle-filter me-sandbox-toggle">
              <input type="checkbox" id="me-restricted-sandbox-chk" ${effPolicy.defaultRestrictedSandbox ? "checked" : ""} />
              <span>${esc(c.meRestrictedSandboxLabel || "Restricted read-only sandbox")}</span>
            </label>
            <button type="button" class="btn btn-gold btn-compact" data-action="me-save-policy">${esc(c.mePolicySaveBtn || "Save Policy")}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (sub === "language") {
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="language">
        <div class="tg-settings-header">
          <button type="button" class="tg-settings-back" data-action="me-subview-back" aria-label="${esc(c.meBackLabel || "Back")}">
            ${backIcon}<span>${esc(c.meLanguageTag || "Language")}</span>
          </button>
        </div>
        <div class="tg-settings-list">
          ${langs
            .map(
              (l) => `
                <button
                  type="button"
                  class="tg-settings-row${langPref === l.id ? " is-selected" : ""}"
                  data-action="me-set-lang"
                  data-lang="${esc(l.id)}"
                >
                  <span class="tg-settings-row-label">${esc(l.label)}</span>
                  <span class="tg-settings-row-val">${langPref === l.id ? icons.check || "✓" : ""}</span>
                </button>
              `
            )
            .join("")}
        </div>
      </div>
    `;
  }

  if (sub === "automation") {
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="automation">
        <div class="tg-settings-header">
          <button type="button" class="tg-settings-back" data-action="me-subview-back" aria-label="${esc(c.meBackLabel || "Back")}">
            ${backIcon}<span>${esc(c.meAutomationRow || c.tabAutomation || "Automation")}</span>
          </button>
        </div>
        ${automationHtml || ""}
      </div>
    `;
  }

  if (sub === "network") {
    const pref = routePref === "p2p_prefer" || routePref === "relay_only" ? routePref : "auto";
    const diag = netDiag || {};
    const routeOptions = [
      {
        id: "auto",
        label: c.meRouteAutoLabel || "Auto (P2P / Local First)",
        desc: c.meRouteAutoDesc || "Default mode; auto-upgrades to WebRTC P2P",
      },
      {
        id: "p2p_prefer",
        label: c.meRouteP2pPreferLabel || "Prefer P2P / Local Direct",
        desc: c.meRouteP2pPreferDesc || "Faster P2P retry backoff with Cloud fallback toast",
      },
      {
        id: "relay_only",
        label: c.meRouteRelayOnlyLabel || "Cloud Relay Only",
        desc: c.meRouteRelayOnlyDesc || "Disable WebRTC P2P for deterministic relay mode",
      },
    ];
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="network">
        <div class="tg-settings-header">
          <button type="button" class="tg-settings-back" data-action="me-subview-back" aria-label="${esc(c.meBackLabel || "Back")}">
            ${backIcon}<span>${esc(c.meNetworkRow || "Network & Route")}</span>
          </button>
        </div>
        <div class="me-net-section-title">${esc(c.meNetworkPrefTag || "Route Priority")}</div>
        <div class="tg-settings-list">
          ${routeOptions
            .map(
              (opt) => `
                <button
                  type="button"
                  class="tg-settings-row me-route-option-row${pref === opt.id ? " is-selected" : ""}"
                  data-action="me-set-route-pref"
                  data-route-pref="${esc(opt.id)}"
                >
                  <span class="me-route-option-body">
                    <span class="me-route-option-label">${esc(opt.label)}</span>
                    <span class="me-route-option-desc">${esc(opt.desc)}</span>
                  </span>
                  <span class="tg-settings-row-val">${pref === opt.id ? icons.check || "✓" : ""}</span>
                </button>
              `
            )
            .join("")}
        </div>
        <div class="me-net-section-title">${esc(c.meNetworkDiagTag || "Live Route Diagnostics")}</div>
        <div class="me-net-diag-card" data-net-card="me-network">
          <div class="me-net-diag-rows">
            <div class="me-net-diag-row">
              <span>${esc(wbCopy.rttModeLabel || "Link Path")}</span>
              <strong class="me-net-diag-route">
                <span class="status-dot tone-${esc(diag.tone || "muted")}" data-net-diag="tone"></span>
                <span data-net-diag="route">${esc(diag.routeLabel || wbCopy.netRouteRelay || "Cloud Relay")}</span>
              </strong>
            </div>
            <div class="me-net-diag-row">
              <span>${esc(wbCopy.rttLastLabel || "Ping RTT")}</span>
              <strong data-net-diag="last">${esc(diag.lastText || wbCopy.rttPending || "--ms")}</strong>
            </div>
            <div class="me-net-diag-row">
              <span>${esc(wbCopy.rttAvgLabel || "Avg RTT")}</span>
              <strong data-net-diag="avg">${esc(diag.avgText || wbCopy.rttPending || "--ms")}</strong>
            </div>
            <div class="me-net-diag-row">
              <span>${esc(wbCopy.rttLastDowngradeLabel || "Last Fallback")}</span>
              <strong data-net-diag="downgrade">${esc(diag.downgradeText || wbCopy.rttDowngradeNone || "None")}</strong>
            </div>
          </div>
          <div class="me-net-diag-actions">
            <button type="button" class="btn btn-compact" data-action="probe-link-rtt" ${diag.probing ? "disabled" : ""}>
              ${icons.activity || ""}
              <span>${esc(diag.probing ? wbCopy.rttProbing || "Probing…" : wbCopy.netProbeNowBtn || wbCopy.rttTestBtn || "Probe Now")}</span>
            </button>
            <button type="button" class="btn btn-compact" data-action="force-reconnect-p2p" ${pref === "relay_only" ? "disabled" : ""}>
              ${icons.refresh || ""}
              <span>${esc(wbCopy.netReconnectP2pBtn || "Reconnect P2P")}</span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  const upd = updateStatus;
  const hasDesktopUpdate =
    Boolean(upd && upd.policy !== "disabled" && (upd.state === "available" || upd.state === "ready_to_restart"));
  const updateValueText = hasDesktopUpdate
    ? `v${upd?.updateInfo?.latestVersion || ""}`
    : currentVersion
      ? `v${currentVersion}`
      : c.meUpToDate || "Up to date";
  const updateHref = upd?.updateInfo?.releaseUrl || "https://github.com/dlaq/local-mcp/releases/latest";
  const policyStatusShort = effPolicy.defaultRestrictedSandbox
    ? c.meRestrictedSandboxTag || "Sandbox"
    : c.meFullCapabilityTag || "POLICY_ACK";
  const themeLabel = String(themeMode || "auto").toUpperCase();
  const pendingNum = Number(pendingQuestionCount || 0);

  return `
    <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me">
      <div class="tg-me-profile">
        <div class="me-identity-top">
          <span class="mobile-contact-avatar is-gold">${esc(String(serverName || "LM").slice(0, 2).toUpperCase())}</span>
          <div class="mobile-contact-body">
            <div class="mobile-contact-title">${esc(serverName || "LocalMCP")}</div>
            <div class="mobile-contact-meta">${esc(netTelemetryText || deviceId || "")}</div>
          </div>
        </div>
      </div>

      <div class="tg-settings-list">
        <button
          type="button"
          class="tg-settings-row"
          data-action="${isAndroid ? "me-open-connect" : "open-peers-modal"}"
        >
          <span class="tg-settings-row-icon">${isAndroid ? icons.smartphone || "" : icons.laptop || ""}</span>
          <span class="tg-settings-row-label">${esc(c.meDevicesRow || "Devices")}</span>
          <span class="tg-settings-row-val">${esc(String(Math.max(1, Number(devicesCount || 1))))}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="network">
          <span class="tg-settings-row-icon">${icons.radio || icons.activity || ""}</span>
          <span class="tg-settings-row-label">${esc(c.meNetworkRow || "Network & Route")}</span>
          <span class="tg-settings-row-val" data-net-summary="me-row">${esc(netTelemetryText || "")}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        <button type="button" class="tg-settings-row" data-action="open-perms">
          <span class="tg-settings-row-icon">${icons.shield || ""}</span>
          <span class="tg-settings-row-label">${esc(permsLabel || c.mePermsRow || "Permissions")}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="policy">
          <span class="tg-settings-row-icon">${icons.fileText || icons.shield || ""}</span>
          <span class="tg-settings-row-label">${esc(c.mePolicyTag || "Global POLICY.md")}</span>
          <span class="tg-settings-row-val">${esc(policyStatusShort)}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        <button type="button" class="tg-settings-row" data-action="open-quota">
          <span class="tg-settings-row-icon">${icons.gauge || ""}</span>
          <span class="tg-settings-row-label">${esc(quotaLabel || c.meQuotaRow || "Quota")}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="automation">
          <span class="tg-settings-row-icon">${icons.zap || icons.sliders || ""}</span>
          <span class="tg-settings-row-label">${esc(c.meAutomationRow || c.tabAutomation || "Automation")}</span>
          ${pendingNum > 0 ? `<span class="tg-settings-row-badge">${pendingNum > 99 ? "99+" : pendingNum}</span>` : ""}
          <span class="tg-settings-row-chev">${chev}</span>
        </button>
      </div>

      <div class="tg-settings-list">
        <button type="button" class="tg-settings-row" data-action="toggle-theme">
          <span class="tg-settings-row-icon">${themeMode === "light" ? icons.sun || "" : icons.moon || ""}</span>
          <span class="tg-settings-row-label">${esc(c.meAppearanceTag || "Appearance")}</span>
          <span class="tg-settings-row-val">${esc(themeLabel)}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="language">
          <span class="tg-settings-row-icon">${icons.globe || ""}</span>
          <span class="tg-settings-row-label">${esc(c.meLanguageTag || "Language")}</span>
          <span class="tg-settings-row-val">${esc(curLangObj.label)}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        ${
          !isAndroid
            ? `<a class="tg-settings-row${hasDesktopUpdate ? " is-highlight" : ""}" href="${esc(updateHref)}" target="_blank" rel="noopener noreferrer">
                <span class="tg-settings-row-icon">${icons.download || ""}</span>
                <span class="tg-settings-row-label">${esc(c.meVersionRow || c.meUpdateTag || "Updates")}</span>
                <span class="tg-settings-row-val${hasDesktopUpdate ? " is-gold" : ""}">${esc(updateValueText)}</span>
                <span class="tg-settings-row-chev">${chev}</span>
              </a>`
            : ""
        }
      </div>

      ${
        isAndroid && appUpdateSlotHtml
          ? `<div class="me-update-card">${appUpdateSlotHtml}</div>`
          : ""
      }

      ${
        connectionMode !== "local"
          ? `<div class="tg-settings-list">
              <button type="button" class="tg-settings-row is-danger" data-action="logout">
                <span class="tg-settings-row-icon">${icons.logout || ""}</span>
                <span class="tg-settings-row-label">${esc(logoutLabel || "Log out")}</span>
              </button>
            </div>`
          : ""
      }
    </div>
  `;
}
