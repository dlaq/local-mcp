import { escHtml as esc } from "/assets/markdown.js";

export function renderRoomScopeBarMarkup({ scope = "all", roomCount = 0, copy = {}, icons = {} } = {}) {
  const c = copy || {};
  const tabs = [
    { id: "all", label: c.scopeAll || "All", disabled: false },
    { id: "groups", label: c.scopeGroups || "Groups", count: roomCount, disabled: false },
    { id: "direct", label: c.scopeDirect || "Direct", disabled: false },
    { id: "managed", label: c.scopeManaged || "Hosted", disabled: true },
  ];
  return `
    <div class="room-scope-strip" id="room-scope-strip">
      <div class="room-scope-seg" role="tablist">
        ${tabs
          .map(
            (t) => `
              <button
                type="button"
                role="tab"
                class="room-scope-btn${scope === t.id ? " is-active" : ""}${t.disabled ? " is-reserved" : ""}"
                data-action="room-set-scope"
                data-scope="${esc(t.id)}"
                aria-selected="${scope === t.id ? "true" : "false"}"
                ${t.disabled ? 'disabled aria-disabled="true"' : ""}
              >
                <span>${esc(t.label)}</span>
                ${t.count > 0 ? `<span class="room-scope-count">${t.count}</span>` : ""}
              </button>
            `
          )
          .join("")}
      </div>
    </div>
  `;
}

export function renderRoomItemMarkup(room, { activeRoomId = "", formatRelativeTime = (x) => x || "", copy = {} } = {}) {
  const selected = room.id === activeRoomId;
  const st = room.runningCount > 0 || room.status === "running" || room.status === "arbitrating"
    ? "running"
    : room.status === "tripped" || room.status === "killed"
    ? "error"
    : "ready";
  const memberCount = Number(room.memberCount || 0);
  const memberText = (copy.memberCountLabel || "{n} members").replace("{n}", String(memberCount));
  const masterLabel = room.masterAlias ? `@${room.masterAlias}` : "";
  const lastKind = room.lastMessage?.kind || "";
  const preview =
    lastKind === "dispatch" && room.lastMessage?.mentions?.length
      ? `${copy.dispatchedPrefix || "▽ Dispatched to"} ${room.lastMessage.mentions[0]}`
      : room.lastMessage?.kind === "kill"
      ? copy.systemTasksStopped || "All active tasks stopped"
      : room.lastMessage?.summary || (masterLabel ? `${copy.roleMaster || "Admin"}: ${masterLabel}` : memberText);

  return `
    <div
      role="button"
      tabindex="0"
      class="session-item room-list-item${selected ? " is-selected" : ""}"
      data-action="room-select"
      data-room-id="${esc(room.id)}"
    >
      <div class="list-card-shell">
        <span class="room-avatar-grid" aria-hidden="true"><span></span><span></span><span></span><span></span></span>
        <div class="list-card-main">
          <div class="session-item-top">
            <span class="session-engine-wrap">
              <span class="room-member-pill">${esc(memberText)}</span>
            </span>
            <span class="session-item-top-right">
              ${
                st === "running"
                  ? `<span class="status-pill status-running"><span class="status-dot"></span><span>${esc(copy.telemetryLive || "Running")}</span></span>`
                  : masterLabel
                  ? `<span class="status-pill status-ready"><span class="status-dot"></span><span>${esc(masterLabel)}</span></span>`
                  : ""
              }
            </span>
          </div>
          <div class="session-title" data-full-title="${esc(room.title || room.id)}">${esc(room.title || room.id)}</div>
          <div class="session-preview">${esc(preview)}</div>
          <div class="session-meta-row">
            <span class="session-meta-left">
              <span class="session-cwd">${esc(memberText)}</span>
            </span>
            <span class="session-time">${esc(formatRelativeTime(room.updatedAt))}</span>
          </div>
        </div>
      </div>
    </div>
  `;
}

export function renderRoomsListSectionMarkup({
  rooms = [],
  activeRoomId = "",
  scope = "all",
  searchQuery = "",
  formatRelativeTime = (x) => x || "",
  copy = {},
  icons = {},
} = {}) {
  if (scope === "direct") return "";
  const c = copy || {};
  const q = String(searchQuery || "").trim().toLowerCase();
  const filtered = (Array.isArray(rooms) ? rooms : []).filter((r) => {
    if (!q) return true;
    const hay = `${r.title || ""} ${r.masterAlias || ""} ${r.id || ""} ${r.lastMessage?.summary || ""}`.toLowerCase();
    return hay.includes(q);
  });

  const groupActionsHtml =
    scope === "groups"
      ? `<div class="room-scope-actions">
          <button
            type="button"
            class="btn btn-compact room-scope-act-btn"
            data-action="room-open-create-modal"
            title="${esc(c.createRoomTitle || "New Collab Room")}"
            aria-label="${esc(c.createRoomTitle || "New Collab Room")}"
          >${icons.plus || "+"}<span>${esc(c.newRoomBtn || "Room")}</span></button>
          <button
            type="button"
            class="btn btn-ghost btn-compact room-scope-act-btn"
            data-action="room-open-templates-modal"
            title="${esc(c.templatesTitle || "Bot Templates")}"
            aria-label="${esc(c.templatesTitle || "Bot Templates")}"
          >${icons.layers || ""}<span>${esc(c.templatesBtn || "Templates")}</span></button>
        </div>`
      : "";

  if (scope === "groups" && filtered.length === 0) {
    return `
      ${groupActionsHtml}
      <div class="empty-state room-empty-state">
        <div class="empty-title">${esc(c.emptyRoomsTitle || "No rooms yet")}</div>
        <button type="button" class="btn btn-gold" style="margin-top:8px" data-action="room-open-create-modal">
          ${icons.plus || "+"}
          <span>${esc(c.createRoomTitle || "New Collab Room")}</span>
        </button>
      </div>
    `;
  }

  if (filtered.length === 0) return "";

  return `
    ${groupActionsHtml}
    <div class="room-list-section" data-room-section="1">
      ${
        scope === "all"
          ? `<div class="room-section-head">
              <span class="room-section-tag">[ ${esc(c.roomsSectionTag || "Collab Rooms")} · ${filtered.length} ]</span>
            </div>`
          : ""
      }
      ${filtered.map((r) => renderRoomItemMarkup(r, { activeRoomId, formatRelativeTime, copy: c })).join("")}
    </div>
  `;
}
