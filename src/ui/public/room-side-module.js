import { escHtml as esc } from "/assets/markdown.js";

function triggerTypeLabel(type, copy) {
  if (type === "mention_or_master") return copy.typeMention || "@Mention";
  if (type === "keyword_regex_slash") return copy.typeKeyword || "Keyword/Slash";
  if (type === "task_lifecycle") return copy.typeLifecycle || "Lifecycle";
  if (type === "schedule_probe") return copy.typeSchedule || "Schedule Probe";
  if (type === "webhook") return copy.typeWebhook || "Webhook";
  return type;
}

function summarizeTriggerRule(trg) {
  const cfg = trg.config || {};
  if (trg.triggerType === "task_lifecycle") {
    const evs = Array.isArray(cfg.events) ? cfg.events.join(",") : "";
    if (cfg.softLimit) return `${evs} · ${cfg.softLimit}/${cfg.hardLimit || 50}`;
    return `${evs}${cfg.roleFilter ? ` · ${cfg.roleFilter}` : ""}`;
  }
  if (trg.triggerType === "keyword_regex_slash") {
    const parts = [];
    if (cfg.slash) parts.push(cfg.slash);
    if (Array.isArray(cfg.keywords) && cfg.keywords.length) parts.push(cfg.keywords.join(","));
    if (cfg.regex) parts.push(`/${cfg.regex}/`);
    return parts.join(" · ") || "match";
  }
  if (trg.triggerType === "schedule_probe") {
    return `${cfg.intervalSeconds || 60}s · ${String(cfg.probeCommand || "timer").slice(0, 32)}`;
  }
  if (trg.triggerType === "webhook") {
    return `${cfg.direction || "inbound"}${cfg.url ? ` · ${String(cfg.url).slice(0, 28)}` : ""}`;
  }
  return cfg.targetAlias ? `@${cfg.targetAlias}` : "@master";
}

function resolveMemberModelOptions(modelsByEngine, engine) {
  const cat = modelsByEngine?.[engine];
  return Array.isArray(cat?.models) ? cat.models : [];
}

function stripDeviceWrapper(rawLabel) {
  const text = String(rawLabel || "").trim();
  const match = text.match(/^LocalMCP\s*[(\uFF08](.+)[)\uFF09]$/i);
  return match && match[1].trim() ? match[1].trim() : text;
}

const COMMON_FALLBACK_ENGINES = [
  { engine: "codex", available: true },
  { engine: "claude", available: true },
  { engine: "antigravity", available: true },
  { engine: "gemini", available: true },
  { engine: "opencode", available: true },
  { engine: "cursor", available: true },
];

function isPeerDeviceOnline(d) {
  return Boolean(
    d &&
      (d.online ||
        d.status === "online" ||
        d.connected ||
        d.linkState === "connected" ||
        d.linkState === "online")
  );
}

function normalizeDeviceEngines(rawEngines, fallbackEngines) {
  if (Array.isArray(rawEngines) && rawEngines.length > 0) {
    const normalized = rawEngines
      .map((e) => {
        if (typeof e === "string" && e.trim()) {
          return { engine: e.trim(), available: true };
        }
        if (e && typeof e === "object" && e.engine) {
          return e;
        }
        return null;
      })
      .filter(Boolean);
    const available = normalized.filter((e) => Boolean(e.available || e.cliReady || e.running));
    if (available.length > 0) return available;
    if (normalized.length > 0) return normalized;
  }
  return fallbackEngines;
}

export function buildRoomPickerDevices(state, engineLabel = (e) => e) {
  const allEngines = Array.isArray(state?.engines) ? state.engines : [];
  const installedEngines = allEngines.filter((e) => e && e.engine && Boolean(e.available || e.cliReady || e.running));
  const fallbackEngines = installedEngines.length > 0 ? installedEngines : COMMON_FALLBACK_ENGINES;
  const rawDevices = Array.isArray(state?.peersDevices) ? state.peersDevices : [];
  const selfDevice = rawDevices.find((d) => d && d.isSelf) || null;
  const selfId = selfDevice?.deviceId || state?.hostDeviceId || state?.deviceId || "local";
  const selfLabel = stripDeviceWrapper(selfDevice?.alias || selfDevice?.name || state?.serverName || "LocalMCP");

  const remotePeers = rawDevices.filter((d) => d && !d.isSelf && d.deviceId && d.deviceId !== selfId);
  const onlinePeers = remotePeers.filter(isPeerDeviceOnline);
  const offlinePeers = remotePeers.filter((d) => !isPeerDeviceOnline(d));

  const mapDevice = (dev, online) => {
    const engs = online ? dev.engines : [];
    return {
      deviceId: dev.deviceId,
      label: dev.label,
      isSelf: Boolean(dev.isSelf),
      online: Boolean(online),
      items: engs.map((eng) => ({
        key: `${dev.deviceId}::${eng.engine}`,
        deviceId: dev.deviceId,
        deviceLabel: dev.label,
        engine: eng.engine,
        engineName: engineLabel(eng.engine),
        models: resolveMemberModelOptions(state?.modelsByEngine, eng.engine),
      })),
    };
  };

  const selfEntry = mapDevice(
    {
      deviceId: selfId,
      label: selfLabel,
      isSelf: true,
      engines: installedEngines,
    },
    true
  );

  const onlinePeerEntries = onlinePeers.map((d) =>
    mapDevice(
      {
        deviceId: d.deviceId,
        label: stripDeviceWrapper(d.alias || d.name || d.hostname || d.deviceId),
        isSelf: false,
        engines: normalizeDeviceEngines(d.engines, fallbackEngines),
      },
      true
    )
  );

  const offlinePeerEntries = offlinePeers.map((d) =>
    mapDevice(
      {
        deviceId: d.deviceId,
        label: stripDeviceWrapper(d.alias || d.name || d.hostname || d.deviceId),
        isSelf: false,
        engines: [],
      },
      false
    )
  );

  return [selfEntry, ...onlinePeerEntries, ...offlinePeerEntries];
}

function renderMemberChecklistMarkup({ state, copy = {}, wbCopy = {}, engineLabel = (e) => e, existingKeys = new Set() } = {}) {
  const devices = buildRoomPickerDevices(state, engineLabel);
  const onlineDevices = devices.filter((d) => d.online);
  const selectedMap = state?.roomPickerSelected instanceof Map ? state.roomPickerSelected : new Map();
  const modelsMap = state?.roomPickerModels instanceof Map ? state.roomPickerModels : new Map();

  const requestedId = String(state?.roomPickerActiveDeviceId || "").trim();
  const activeDevice =
    onlineDevices.find((d) => d.deviceId === requestedId) ||
    onlineDevices.find((d) => d.items.length > 0) ||
    onlineDevices[0] ||
    null;

  const selectedCountByDevice = new Map();
  for (const entry of selectedMap.values()) {
    if (!entry?.deviceId) continue;
    selectedCountByDevice.set(entry.deviceId, (selectedCountByDevice.get(entry.deviceId) || 0) + 1);
  }

  const selfBadge = copy.pickerLocalBadge || wbCopy?.peers?.thisDeviceTag || "Local";
  const leftDevicesHtml = devices
    .map((dev) => {
      const displayName = dev.isSelf ? `${selfBadge} · ${dev.label}` : dev.label;
      if (!dev.online) {
        return `
          <button type="button" class="room-picker-dev-btn is-offline" disabled title="${esc(dev.label)}">
            <span class="status-dot"></span>
            <span class="room-picker-dev-name">${esc(displayName)}</span>
            <span class="room-picker-offline-badge">${esc(copy.pickerOfflineBadge || "Offline")}</span>
          </button>
        `;
      }
      const isActive = activeDevice && dev.deviceId === activeDevice.deviceId;
      const count = selectedCountByDevice.get(dev.deviceId) || 0;
      return `
        <button
          type="button"
          class="room-picker-dev-btn${isActive ? " is-active" : ""}"
          data-action="room-picker-select-device"
          data-device-id="${esc(dev.deviceId)}"
          title="${esc(dev.label)}"
        >
          <span class="status-dot is-online"></span>
          <span class="room-picker-dev-name">${esc(displayName)}</span>
          ${count > 0 ? `<span class="room-picker-count-pill">${count}</span>` : ""}
        </button>
      `;
    })
    .join("");

  const rightItems = activeDevice ? activeDevice.items : [];
  const rightHtml =
    rightItems.length === 0
      ? `<div class="combo-empty">${esc(copy.noInstalledEnginesHint || "No installed AI engines available")}</div>`
      : `
        <div class="room-picker-list">
          ${rightItems
            .map((item) => {
              const alreadyIn = existingKeys.has(item.key);
              const isChecked = selectedMap.has(item.key);
              const chosenModel = String(selectedMap.get(item.key)?.model ?? modelsMap.get(item.key) ?? "").trim();
              return `
                <div class="room-picker-row${alreadyIn ? " is-joined" : ""}${isChecked ? " is-checked" : ""}">
                  <label class="room-picker-check">
                    <input
                      type="checkbox"
                      name="memberKey"
                      value="${esc(item.key)}"
                      data-device-id="${esc(item.deviceId)}"
                      data-device-label="${esc(item.deviceLabel)}"
                      data-engine="${esc(item.engine)}"
                      data-engine-name="${esc(item.engineName)}"
                      ${isChecked ? "checked" : ""}
                    />
                    <span class="room-picker-label"><strong>${esc(item.engineName)}</strong></span>
                  </label>
                  ${
                    item.models.length > 0
                      ? `<select class="field-input room-picker-model" data-member-model="${esc(item.key)}" aria-label="${esc(copy.switchModelLabel || "Model")}">
                          <option value=""${!chosenModel ? " selected" : ""}>${esc(copy.defaultModelOption || "Default model")}</option>
                          ${item.models
                            .map((mdl) => {
                              const mid = typeof mdl === "string" ? mdl : mdl.id || mdl.value || "";
                              const mlabel = typeof mdl === "string" ? mdl : mdl.label || mdl.name || mid;
                              return mid ? `<option value="${esc(mid)}"${chosenModel === mid ? " selected" : ""}>${esc(mlabel)}</option>` : "";
                            })
                            .join("")}
                        </select>`
                      : ""
                  }
                </div>
              `;
            })
            .join("")}
        </div>
      `;

  return `
    <div class="room-picker-split">
      <div class="room-picker-left">
        <div class="room-picker-section-head">${esc(copy.pickerDevicesHeading || "Devices")}</div>
        <div class="room-picker-dev-list">${leftDevicesHtml}</div>
        <div class="room-picker-section-head">${esc(copy.pickerContactsHeading || "Contacts")}</div>
        <div class="room-picker-contacts-empty">${esc(copy.pickerNoContactsHint || "No external contacts")}</div>
      </div>
      <div class="room-picker-right">
        ${rightHtml}
      </div>
    </div>
  `;
}

export function renderRoomRightPaneMarkup({
  detail,
  modelsByEngine = {},
  renamingRoomId = "",
  deleteConfirmRoomId = "",
  engineLabel = (e) => e,
  copy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  const room = detail?.room || {};
  const members = Array.isArray(detail?.members) ? detail.members : [];
  const triggers = Array.isArray(detail?.triggers) ? detail.triggers : [];
  const isRenaming = renamingRoomId === room.id;
  const isConfirmingDelete = deleteConfirmRoomId === room.id;
  const memberCountText = (copy.memberCountLabel || "{n} members").replace("{n}", String(members.length));

  const membersHtml =
    members.length === 0
      ? `<div class="empty-state"><div class="empty-title">${esc(copy.emptyMembers || "No members yet")}</div></div>`
      : members
          .map((m) => {
            const isMaster = m.id === room.masterMemberId || m.role === "master";
            const stClass = `status-${esc(m.status || "ready")}`;
            const engName = engineLabel(m.engine || "auto");
            const devName = stripDeviceWrapper(m.deviceLabel || m.deviceId || "Local");
            const modelText = m.model || copy.defaultModelOption || "Default model";
            const modelOpts = resolveMemberModelOptions(modelsByEngine, m.engine);
            const hasCurInOpts = !m.model || modelOpts.some((x) => (typeof x === "string" ? x : x.id || x.value) === m.model);

            return `
              <div class="room-node-card room-member-row${isMaster ? " is-master" : ""}">
                <div class="room-node-row-top">
                  <span class="room-node-alias-wrap">
                    <span class="status-dot ${stClass}"></span>
                    <strong class="room-node-alias">@${esc(m.alias)}</strong>
                    ${
                      isMaster
                        ? `<span class="room-role-badge is-master">${esc(copy.roleMaster || "Admin")}</span>`
                        : ""
                    }
                  </span>
                </div>
                <div class="room-member-subline" title="${esc(`${engName} · ${devName} · ${modelText}`)}">
                  <strong class="room-member-engine">${esc(engName)}</strong>
                  <span class="room-member-sep" aria-hidden="true">·</span>
                  <span class="room-member-device">${esc(devName)}</span>
                </div>
                <div class="room-node-row-bot room-member-actions">
                  ${
                    modelOpts.length > 0
                      ? `<select
                          class="field-input room-member-model-select"
                          data-action="room-change-member-model"
                          data-room-id="${esc(room.id)}"
                          data-member-id="${esc(m.id)}"
                          aria-label="${esc(copy.switchModelLabel || "Model")}"
                        >
                          <option value=""${!m.model ? " selected" : ""}>${esc(copy.defaultModelOption || "Default model")}</option>
                          ${!hasCurInOpts ? `<option value="${esc(m.model)}" selected>${esc(m.model)}</option>` : ""}
                          ${modelOpts
                            .map((mdl) => {
                              const mid = typeof mdl === "string" ? mdl : mdl.id || mdl.value || "";
                              const mlabel = typeof mdl === "string" ? mdl : mdl.label || mdl.name || mid;
                              if (!mid) return "";
                              return `<option value="${esc(mid)}"${m.model === mid ? " selected" : ""}>${esc(mlabel)}</option>`;
                            })
                            .join("")}
                        </select>`
                      : ""
                  }
                  <span class="room-node-btns">
                    ${
                      !isMaster
                        ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-set-master" data-room-id="${esc(room.id)}" data-member-id="${esc(m.id)}">${esc(copy.setMasterBtn || "Set Admin")}</button>`
                        : ""
                    }
                    ${
                      m.sessionKey
                        ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-drilldown-session" data-session-key="${esc(m.sessionKey)}" data-device-id="${esc(m.deviceId || "")}">${esc(copy.drilldownBtn || "Open Chat")}</button>`
                        : ""
                    }
                    <button type="button" class="btn btn-ghost btn-compact" data-action="room-remove-member" data-room-id="${esc(room.id)}" data-member-id="${esc(m.id)}">${esc(copy.removeBtn || "Remove")}</button>
                  </span>
                </div>
              </div>
            `;
          })
          .join("");

  const triggersHtml =
    triggers.length === 0
      ? `<div class="empty-state"><div class="empty-title">${esc(copy.emptyTriggers || "No trigger rules")}</div></div>`
      : triggers
          .map(
            (trg) => `
              <div class="room-trigger-card${trg.enabled ? " is-enabled" : ""}" data-trigger-id="${esc(trg.id)}">
                <div class="room-trigger-line1">
                  <span class="room-trigger-name" title="${esc(trg.name)}">${esc(trg.name)}</span>
                  <span class="room-trigger-type">${esc(triggerTypeLabel(trg.triggerType, copy))}</span>
                  <button
                    type="button"
                    class="room-switch-btn${trg.enabled ? " is-on" : ""}"
                    data-action="room-toggle-trigger"
                    data-room-id="${esc(room.id)}"
                    data-trigger-id="${esc(trg.id)}"
                    aria-pressed="${trg.enabled ? "true" : "false"}"
                  ><span class="room-switch-knob"></span></button>
                </div>
                <div class="room-trigger-line2">
                  <span class="room-trigger-meta">${esc(summarizeTriggerRule(trg))} · #${Number(trg.fireCount || 0)}</span>
                  <span class="room-trigger-ops">
                    ${
                      trg.triggerType === "schedule_probe"
                        ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-fire-trigger" data-room-id="${esc(room.id)}" data-trigger-id="${esc(trg.id)}">${esc(copy.testProbeBtn || "Probe")}</button>`
                        : ""
                    }
                    ${
                      !trg.builtinKey
                        ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-delete-trigger" data-room-id="${esc(room.id)}" data-trigger-id="${esc(trg.id)}">${esc(copy.deleteBtn || "Delete")}</button>`
                        : ""
                    }
                  </span>
                </div>
              </div>
            `
          )
          .join("");

  return `
    <div class="right-pane-head hg-hatch">
      <div class="room-info-pane-title">
        ${icons.users || ""}
        <span>${esc(copy.groupInfoTitle || "Group Info")}</span>
      </div>
      <button type="button" class="btn btn-icon btn-compact" data-action="toggle-right-panel" aria-label="${esc(wbCopy.toolsClose || "Close")}">${icons.close || "×"}</button>
    </div>
    <div class="right-pane-body" data-rendered-tab="room-info">
      <div class="room-side-body room-info-body">
        <div class="room-info-profile">
          <span class="room-avatar-grid room-avatar-lg" aria-hidden="true"><span></span><span></span><span></span><span></span></span>
          <div class="room-info-profile-main">
            ${
              isRenaming
                ? `<form id="room-rename-form" class="room-rename-form" data-room-id="${esc(room.id)}">
                    <input id="room-rename-input" name="title" type="text" class="field-input room-rename-input" value="${esc(room.title || "")}" required />
                    <button type="submit" class="btn btn-gold btn-icon btn-compact" title="${esc(copy.saveBtn || "Save")}">${icons.check || "✓"}</button>
                    <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-cancel-rename" title="${esc(copy.cancelBtn || "Cancel")}">${icons.close || "×"}</button>
                  </form>`
                : `<div class="room-info-title-row">
                    <strong class="room-info-name">${esc(room.title || room.id)}</strong>
                    <button
                      type="button"
                      class="btn btn-ghost btn-icon btn-compact"
                      data-action="room-start-rename"
                      data-room-id="${esc(room.id)}"
                      title="${esc(copy.renameRoomLabel || "Rename group")}"
                      aria-label="${esc(copy.renameRoomLabel || "Rename group")}"
                    >${icons.pencil || ""}</button>
                  </div>`
            }
            <div class="room-info-sub">${esc(memberCountText)}</div>
          </div>
        </div>

        <button type="button" class="btn btn-gold room-side-act-btn" data-action="room-open-add-member-modal">
          <span>${esc(copy.addMemberBtn || "+ Add Member")}</span>
        </button>

        <div class="room-node-list">
          ${membersHtml}
        </div>

        <details class="room-advanced-details" id="room-advanced-rules">
          <summary class="room-advanced-summary">
            <span>${esc(copy.advancedRulesLabel || "Advanced Rules")}</span>
            <span class="room-advanced-count">${triggers.length}</span>
          </summary>
          <div class="room-advanced-body">
            <div class="room-master-orch-row">
              <span class="room-master-orch-label">${esc(copy.orchestratorOnlyLabel || "Orchestrator Only")}</span>
              <button
                type="button"
                class="room-switch-btn${room.orchestratorOnly ? " is-on" : ""}"
                data-action="room-toggle-orchestrator-only"
                data-room-id="${esc(room.id)}"
                aria-pressed="${room.orchestratorOnly ? "true" : "false"}"
              ><span class="room-switch-knob"></span></button>
            </div>
            <button type="button" class="btn btn-compact room-side-act-btn" data-action="room-open-trigger-modal">
              <span>${esc(copy.newTriggerBtn || "+ New Rule")}</span>
            </button>
            <div class="room-trigger-list">
              ${triggersHtml}
            </div>
          </div>
        </details>

        <div class="room-danger-zone">
          ${
            isConfirmingDelete
              ? `<div class="room-delete-confirm-box">
                  <div class="room-delete-confirm-text">${esc(copy.deleteRoomConfirm || "Delete this group and clear all messages?")}</div>
                  <div class="room-delete-confirm-actions">
                    <button type="button" class="btn btn-compact" data-action="room-delete-cancel">${esc(copy.cancelBtn || "Cancel")}</button>
                    <button type="button" class="btn btn-compact room-delete-btn" data-action="room-delete-confirm" data-room-id="${esc(room.id)}">${esc(copy.deleteRoomConfirmBtn || "Confirm Delete")}</button>
                  </div>
                </div>`
              : `<button type="button" class="btn room-side-act-btn room-delete-btn" data-action="room-delete-request" data-room-id="${esc(room.id)}">
                  ${icons.trash || ""}
                  <span>${esc(copy.deleteRoomBtn || "Delete Group")}</span>
                </button>`
          }
        </div>
      </div>
    </div>
  `;
}

export function renderRoomModalsMarkup({ state, copy = {}, wbCopy = {}, icons = {}, engineLabel = (e) => e } = {}) {
  const modal = state.roomModal;
  if (!modal) return "";

  if (modal === "create-room") {
    const selectedCount = state.roomPickerSelected instanceof Map ? state.roomPickerSelected.size : 0;
    const baseCreateBtn = copy.createBtn || "Create Group";
    const createBtnText =
      selectedCount > 0
        ? (copy.pickerSelectedCount || "{btn} ({n} selected)")
            .replace("{btn}", baseCreateBtn)
            .replace("{n}", String(selectedCount))
        : baseCreateBtn;
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card room-modal-picker" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.createRoomTag || "GROUP // NEW")} ]</span>
              <h3 class="modal-title">${esc(copy.createRoomTitle || "New Group")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-create-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="room-create-title">${esc(copy.roomTitleLabel || "Group Name")}</label>
                <input id="room-create-title" name="title" type="text" class="field-input" value="${esc(state.roomPickerTitle || "")}" placeholder="${esc(copy.roomTitlePlaceholder || "Auto-named from members if blank")}" />
              </div>
              <div class="field-group">
                <label class="field-label">${esc(copy.selectMembersLabel || "Select AI Members")}</label>
                ${renderMemberChecklistMarkup({ state, copy, wbCopy, engineLabel })}
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold">${esc(createBtnText)}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (modal === "add-member") {
    const existingKeys = new Set(
      (state.activeRoomDetail?.members || []).map((m) => `${m.deviceId || ""}::${m.engine || ""}`)
    );
    const selectedCount = state.roomPickerSelected instanceof Map ? state.roomPickerSelected.size : 0;
    const baseAddBtn = copy.addMemberConfirmBtn || "Add Selected";
    const addBtnText =
      selectedCount > 0
        ? (copy.pickerSelectedCount || "{btn} ({n} selected)")
            .replace("{btn}", baseAddBtn)
            .replace("{n}", String(selectedCount))
        : baseAddBtn;
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card room-modal-picker" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.groupInfoTitle || "GROUP // ADD")} ]</span>
              <h3 class="modal-title">${esc(copy.addMemberTitle || "Add Members")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-add-members-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label">${esc(copy.selectMembersLabel || "Select AI Members")}</label>
                ${renderMemberChecklistMarkup({ state, copy, wbCopy, engineLabel, existingKeys })}
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold">${esc(addBtnText)}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (modal === "templates") {
    const templates = Array.isArray(state.botTemplates) ? state.botTemplates : [];
    const engines = (Array.isArray(state.engines) ? state.engines : []).map((e) => e.engine).filter(Boolean);
    const engineOpts = Array.from(new Set(["auto", "codex", "claude", "antigravity", "dsh", "opencode", ...engines]));
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card room-modal-wide" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.templatesTag || "BOT // TEMPLATES")} ]</span>
              <h3 class="modal-title">${esc(copy.templatesTitle || "Bot Templates")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <div class="modal-body">
            <div class="room-tpl-list">
              ${
                templates.length === 0
                  ? `<div class="combo-empty">${esc(copy.emptyTemplates || "No templates yet")}</div>`
                  : templates
                      .map(
                        (tpl) => `
                          <div class="room-tpl-row">
                            <span class="room-tpl-info">
                              <strong>${esc(tpl.name)}</strong>
                              <span class="room-fui-badge">${esc(tpl.engine)}${tpl.defaultModel ? ` · ${esc(tpl.defaultModel)}` : ""}</span>
                            </span>
                            <button type="button" class="btn btn-ghost btn-compact" data-action="room-delete-template" data-template-id="${esc(tpl.id)}">${esc(copy.deleteBtn || "Delete")}</button>
                          </div>
                        `
                      )
                      .join("")
              }
            </div>
            <form id="room-template-form" class="room-tpl-form">
              <div class="room-form-grid">
                <div class="field-group">
                  <label class="field-label" for="tpl-name">${esc(copy.templateNameLabel || "Template Name")}</label>
                  <input id="tpl-name" name="name" type="text" class="field-input" required />
                </div>
                <div class="field-group">
                  <label class="field-label" for="tpl-engine">${esc(copy.templateEngineLabel || "Engine")}</label>
                  <select id="tpl-engine" name="engine" class="field-input">
                    ${engineOpts.map((eng) => `<option value="${esc(eng)}">${esc(eng)}</option>`).join("")}
                  </select>
                </div>
                <div class="field-group">
                  <label class="field-label" for="tpl-model">${esc(copy.templateModelLabel || "Default Model")}</label>
                  <input id="tpl-model" name="defaultModel" type="text" class="field-input" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="tpl-sandbox">${esc(copy.templateSandboxLabel || "Sandbox Root")}</label>
                  <input id="tpl-sandbox" name="sandboxRoot" type="text" class="field-input" value="${esc(state.allowedRoots?.[0] || "")}" />
                </div>
              </div>
              <div class="field-group">
                <label class="field-label" for="tpl-mounts">${esc(copy.templateMountsLabel || "Mount Boundaries (comma)")}</label>
                <input id="tpl-mounts" name="mountBoundaries" type="text" class="field-input" />
              </div>
              <div class="field-group">
                <label class="field-label" for="tpl-policy">${esc(copy.templatePolicyLabel || "POLICY.md")}</label>
                <textarea id="tpl-policy" name="policyMd" rows="2" class="field-input field-textarea"></textarea>
              </div>
              <div class="room-form-grid">
                <div class="field-group">
                  <label class="field-label" for="tpl-ack">${esc(copy.templateAckLabel || "POLICY_ACK Token")}</label>
                  <input id="tpl-ack" name="policyAckToken" type="text" class="field-input" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="tpl-role">${esc(copy.templateRoleLabel || "Role Directive")}</label>
                  <input id="tpl-role" name="rolePrompt" type="text" class="field-input" />
                </div>
              </div>
            </form>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
            <button type="submit" form="room-template-form" class="btn btn-gold">${esc(copy.addTemplateBtn || "Save Template")}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal === "bind-member") {
    const sessions = Array.isArray(state.sessions) ? state.sessions.slice(0, 40) : [];
    const devices = [
      { id: state.hostDeviceId || state.deviceId || "local", label: state.serverName || "Local" },
      ...(Array.isArray(state.peersDevices) ? state.peersDevices.map((p) => ({ id: p.deviceId, label: p.alias || p.hostname || p.deviceId })) : []),
    ];
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.bindModalTag || "NODE // BIND")} ]</span>
              <h3 class="modal-title">${esc(copy.bindModalTitle || "Bind Live Session")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-bind-member-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="bind-device">${esc(copy.deviceLabel || "Device")}</label>
                <select id="bind-device" name="deviceId" class="field-input">
                  ${devices.map((d) => `<option value="${esc(d.id)}">${esc(d.label)}</option>`).join("")}
                </select>
              </div>
              <div class="field-group">
                <label class="field-label" for="bind-session">${esc(copy.sessionLabel || "Live Session")}</label>
                <select id="bind-session" name="sessionKey" class="field-input">
                  ${sessions
                    .map((s) => `<option value="${esc(s.id)}">${esc(`[${s.engine}] ${(s.title || s.sessionId || s.id).slice(0, 48)}`)}</option>`)
                    .join("")}
                </select>
              </div>
              <div class="room-form-grid">
                <div class="field-group">
                  <label class="field-label" for="bind-alias">${esc(copy.aliasLabel || "Node Alias")}</label>
                  <input id="bind-alias" name="alias" type="text" class="field-input" required placeholder="worker-1" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="bind-role">${esc(copy.roleLabel || "Role")}</label>
                  <select id="bind-role" name="role" class="field-input">
                    <option value="worker">${esc(copy.roleWorker || "Worker")}</option>
                    <option value="master">${esc(copy.roleMaster || "Master")}</option>
                    <option value="arbiter">${esc(copy.roleArbiter || "Arbiter")}</option>
                  </select>
                </div>
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold">${esc(copy.bindConfirmBtn || "Bind Node")}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (modal === "template-member") {
    const templates = Array.isArray(state.botTemplates) ? state.botTemplates : [];
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.tplMemberTag || "NODE // TEMPLATE")} ]</span>
              <h3 class="modal-title">${esc(copy.tplMemberTitle || "New Node from Template")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-tpl-member-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="tpl-member-select">${esc(copy.selectTemplateLabel || "Template")}</label>
                <select id="tpl-member-select" name="templateId" class="field-input" required>
                  ${templates.map((t) => `<option value="${esc(t.id)}">${esc(`${t.name} (${t.engine})`)}</option>`).join("")}
                </select>
              </div>
              <div class="room-form-grid">
                <div class="field-group">
                  <label class="field-label" for="tpl-member-alias">${esc(copy.aliasLabel || "Node Alias")}</label>
                  <input id="tpl-member-alias" name="alias" type="text" class="field-input" placeholder="reviewer" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="tpl-member-role">${esc(copy.roleLabel || "Role")}</label>
                  <select id="tpl-member-role" name="role" class="field-input">
                    <option value="worker">${esc(copy.roleWorker || "Worker")}</option>
                    <option value="master">${esc(copy.roleMaster || "Master")}</option>
                    <option value="arbiter">${esc(copy.roleArbiter || "Arbiter")}</option>
                  </select>
                </div>
              </div>
              <label class="toggle-filter">
                <input type="checkbox" name="instantiateNow" />
                <span>${esc(copy.instantiateNowLabel || "Start Session Now")}</span>
              </label>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold" ${templates.length === 0 ? "disabled" : ""}>${esc(copy.tplConfirmBtn || "Create Node")}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (modal === "create-trigger") {
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.triggerModalTag || "TRIGGER // RULE")} ]</span>
              <h3 class="modal-title">${esc(copy.triggerModalTitle || "New Trigger Rule")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-trigger-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="trg-name">${esc(copy.triggerNameLabel || "Rule Name")}</label>
                <input id="trg-name" name="name" type="text" class="field-input" required />
              </div>
              <div class="field-group">
                <label class="field-label" for="trg-type">${esc(copy.triggerTypeLabel || "Trigger Source")}</label>
                <select id="trg-type" name="triggerType" class="field-input">
                  <option value="keyword_regex_slash">${esc(copy.typeKeyword || "Keyword/Slash")}</option>
                  <option value="mention_or_master">${esc(copy.typeMention || "@Mention")}</option>
                  <option value="task_lifecycle">${esc(copy.typeLifecycle || "Lifecycle")}</option>
                  <option value="schedule_probe">${esc(copy.typeSchedule || "Schedule Probe")}</option>
                  <option value="webhook">${esc(copy.typeWebhook || "Webhook")}</option>
                </select>
              </div>
              <div class="field-group">
                <label class="field-label" for="trg-cond">${esc(copy.triggerConfigLabel || "Match Condition")}</label>
                <input id="trg-cond" name="condition" type="text" class="field-input" placeholder="/deploy | keyword | git status -s | https://..." />
              </div>
              <div class="field-group">
                <label class="field-label" for="trg-target">${esc(copy.triggerTargetLabel || "Target Alias")}</label>
                <input id="trg-target" name="targetAlias" type="text" class="field-input" placeholder="master" />
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold">${esc(copy.triggerSaveBtn || "Add Rule")}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  return "";
}
