/**
 * Local snapshot persistence and synchronous 0ms boot hydration for mobile/desktop UI.
 */

export const BOOT_SNAPSHOT_PREFIX = "lmcp_boot_snap_v1::";
export const BOOT_SNAPSHOT_LAST_SCOPE_KEY = "lmcp_boot_last_scope_v1";
export const BOOT_SNAPSHOT_SCHEMA_VERSION = 1;
export const BOOT_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const BOOT_SNAPSHOT_REFRESH_AGE_MS = 6 * 60 * 60 * 1000;

const PERSISTED_SNAPSHOT_MEMO = new WeakMap();

function getStorageSnapshotMemo(storage) {
  if (!storage || (typeof storage !== "object" && typeof storage !== "function")) return null;
  let map = PERSISTED_SNAPSHOT_MEMO.get(storage);
  if (!map) {
    map = new Map();
    PERSISTED_SNAPSHOT_MEMO.set(storage, map);
  }
  return map;
}

export const MAX_SNAPSHOT_SESSIONS = 40;
export const MAX_SNAPSHOT_ROOMS = 30;
export const MAX_SNAPSHOT_PROJECTS = 60;
export const MAX_SNAPSHOT_PEERS = 30;
export const MAX_SNAPSHOT_QUESTIONS = 30;
export const MAX_SNAPSHOT_DETAILS = 10;
export const MAX_SNAPSHOT_TIMELINE_TURNS = 24;
export const MAX_SNAPSHOT_ROOM_DETAILS = 4;
export const MAX_SNAPSHOT_ROOM_MESSAGES = 30;
export const MAX_SNAPSHOT_TEXT_CHARS = 16384;

export function normalizeOriginKey(rawOrigin) {
  const clean = String(rawOrigin || "").trim();
  if (!clean) return "";
  try {
    return new URL(clean).origin.toLowerCase();
  } catch {
    return clean.replace(/\/+$/, "").toLowerCase();
  }
}

export function buildSnapshotScopeCandidates({
  activeDeviceId = "",
  deviceId = "",
  hostDeviceId = "",
  origin = "",
  fallbackOrigin = "",
} = {}) {
  const candidates = [];
  const seen = new Set();
  const push = (key) => {
    const k = String(key || "").trim();
    if (!k || seen.has(k)) return;
    seen.add(k);
    candidates.push(k);
  };

  const explicitDevice = String(activeDeviceId || "").trim();
  const devId = String(deviceId || "").trim();
  const hostId = String(hostDeviceId || "").trim();

  if (explicitDevice) push(`dev:${explicitDevice}`);
  if (devId) push(`dev:${devId}`);
  if (hostId && !explicitDevice) push(`dev:${hostId}`);

  const normOrigin = normalizeOriginKey(origin);
  if (normOrigin && (!explicitDevice || !hostId || explicitDevice === hostId)) {
    push(`orig:${normOrigin}`);
  }
  const normFallback = normalizeOriginKey(fallbackOrigin);
  if (normFallback && (!explicitDevice || !hostId || explicitDevice === hostId)) {
    push(`orig:${normFallback}`);
  }
  if (hostId && explicitDevice && explicitDevice !== hostId) {
    // Do not cross-hydrate a remote peer with the host device's snapshot.
    return candidates.filter((k) => k.startsWith("dev:") && k === `dev:${explicitDevice}`);
  }
  return candidates;
}

export function resolvePrimarySnapshotScopeKey(hints = {}) {
  const explicitDevice = String(hints.activeDeviceId || hints.deviceId || hints.hostDeviceId || "").trim();
  if (explicitDevice) return `dev:${explicitDevice}`;
  const normOrigin = normalizeOriginKey(hints.origin || hints.fallbackOrigin || "");
  if (normOrigin) return `orig:${normOrigin}`;
  return "";
}

function compactText(val, maxLen = MAX_SNAPSHOT_TEXT_CHARS) {
  if (typeof val !== "string") return val;
  if (val.length <= maxLen) return val;
  return `${val.slice(0, maxLen)}\n... [truncated]`;
}

function compactSessionSummary(s) {
  if (!s || typeof s !== "object" || !s.id) return null;
  return {
    id: String(s.id),
    engine: String(s.engine || ""),
    sessionId: s.sessionId ? String(s.sessionId) : "",
    title: compactText(String(s.title || ""), 320),
    preview: compactText(String(s.preview || ""), 600),
    status: String(s.status || "idle"),
    updatedAt: Number(s.updatedAt || 0) || 0,
    createdAt: Number(s.createdAt || 0) || 0,
    cwd: String(s.cwd || ""),
    projectPath: String(s.projectPath || ""),
    projectKey: String(s.projectKey || ""),
    projectName: String(s.projectName || ""),
    model: String(s.model || ""),
    transport: String(s.transport || ""),
    canReply: s.canReply !== false,
    unread: Boolean(s.unread),
    hasUnread: Boolean(s.hasUnread),
    needsAttention: Boolean(s.needsAttention),
    parentSessionId: s.parentSessionId ? String(s.parentSessionId) : "",
    rootSessionId: s.rootSessionId ? String(s.rootSessionId) : "",
    isSubagent: Boolean(s.isSubagent),
    subagentCount: Number(s.subagentCount || 0) || 0,
    version: s.version ? String(s.version) : "",
  };
}

function compactTurn(turn) {
  if (!turn || typeof turn !== "object" || turn._optimistic) return null;
  const out = { ...turn };
  if (typeof out.text === "string") out.text = compactText(out.text, MAX_SNAPSHOT_TEXT_CHARS);
  if (typeof out.rawText === "string") out.rawText = compactText(out.rawText, MAX_SNAPSHOT_TEXT_CHARS);
  if (typeof out.reasoning === "string") out.reasoning = compactText(out.reasoning, 8192);
  if (Array.isArray(out.tools)) {
    out.tools = out.tools.slice(0, 24).map((t) => {
      if (!t || typeof t !== "object") return t;
      const copy = { ...t };
      if (typeof copy.output === "string") copy.output = compactText(copy.output, 4096);
      if (typeof copy.result === "string") copy.result = compactText(copy.result, 4096);
      if (typeof copy.input === "string") copy.input = compactText(copy.input, 4096);
      return copy;
    });
  }
  if (Array.isArray(out.blocks)) {
    out.blocks = out.blocks.slice(0, 24).map((b) => {
      if (!b || typeof b !== "object") return b;
      const copy = { ...b };
      if (typeof copy.text === "string") copy.text = compactText(copy.text, 8192);
      if (typeof copy.output === "string") copy.output = compactText(copy.output, 4096);
      return copy;
    });
  }
  return out;
}

export function compactSessionDetailForSnapshot(detail) {
  if (!detail || typeof detail !== "object" || !detail.id) return null;
  const rawTimeline = Array.isArray(detail.timeline) ? detail.timeline : [];
  const filteredTimeline = rawTimeline.filter((t) => t && !t._optimistic);
  const slicedTimeline = filteredTimeline.slice(-MAX_SNAPSHOT_TIMELINE_TURNS).map(compactTurn).filter(Boolean);
  const firstSeq = Number(slicedTimeline[0]?.seq || detail.oldestSeq || 1) || 1;
  return {
    ...detail,
    timeline: slicedTimeline,
    oldestSeq: firstSeq,
    hasOlder: firstSeq > 1 || Boolean(detail.hasOlder),
    olderCount: Math.max(firstSeq > 1 ? firstSeq - 1 : 0, Number(detail.olderCount || 0) || 0),
    version: "",
    _snapshotHydrated: true,
    _coldDeepLinkPending: false,
  };
}

function compactRoomDetailForSnapshot(rd) {
  if (!rd || typeof rd !== "object" || !rd.room?.id) return null;
  const msgs = Array.isArray(rd.messages) ? rd.messages.slice(-MAX_SNAPSHOT_ROOM_MESSAGES) : [];
  return {
    room: rd.room,
    members: Array.isArray(rd.members) ? rd.members.slice(0, 32) : [],
    messages: msgs.map((m) =>
      m && typeof m === "object"
        ? { ...m, text: compactText(String(m.text || ""), 8192) }
        : m
    ),
    triggers: Array.isArray(rd.triggers) ? rd.triggers.slice(0, 24) : [],
    activeChains: Array.isArray(rd.activeChains) ? rd.activeChains.slice(0, 16) : [],
    _snapshotHydrated: true,
  };
}

function parseSnapshotRecord(raw, expectedScopeKey = "", maxAgeMs = BOOT_SNAPSHOT_MAX_AGE_MS) {
  if (!raw || typeof raw !== "string") return null;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (Number(parsed.schemaVersion || 0) !== BOOT_SNAPSHOT_SCHEMA_VERSION) return null;
  const savedAt = Number(parsed.savedAt || 0);
  if (!Number.isFinite(savedAt) || savedAt <= 0) return null;
  if (maxAgeMs > 0 && Date.now() - savedAt > maxAgeMs) return null;
  if (expectedScopeKey && parsed.scopeKey && parsed.scopeKey !== expectedScopeKey) {
    // Allow fallback origin scope hit when keyed identically in storage.
  }
  return parsed;
}

export function readBootSnapshotSync(storage, hints = {}, { maxAgeMs = BOOT_SNAPSHOT_MAX_AGE_MS } = {}) {
  if (!storage || typeof storage.getItem !== "function") return null;
  try {
    const candidates = buildSnapshotScopeCandidates(hints);
    const hasExplicitRemote =
      Boolean(hints.activeDeviceId && hints.hostDeviceId && hints.activeDeviceId !== hints.hostDeviceId);
    if (!hasExplicitRemote && !hints.activeDeviceId) {
      const lastRaw = storage.getItem(BOOT_SNAPSHOT_LAST_SCOPE_KEY);
      if (lastRaw) {
        try {
          const lastMeta = JSON.parse(lastRaw);
          const reqNorm = normalizeOriginKey(hints.origin || hints.fallbackOrigin || "");
          if (
            lastMeta &&
            typeof lastMeta.scopeKey === "string" &&
            lastMeta.scopeKey &&
            (!reqNorm || !lastMeta.origin || normalizeOriginKey(lastMeta.origin) === reqNorm) &&
            !candidates.includes(lastMeta.scopeKey)
          ) {
            candidates.push(lastMeta.scopeKey);
          }
        } catch {}
      }
    }
    for (const scopeKey of candidates) {
      const raw = storage.getItem(`${BOOT_SNAPSHOT_PREFIX}${scopeKey}`);
      const parsed = parseSnapshotRecord(raw, scopeKey, maxAgeMs);
      if (parsed) {
        return { ...parsed, scopeKey, isStale: true };
      }
    }
  } catch {}
  return null;
}

function evictOldestSnapshots(storage, preserveKeys = new Set(), count = 2) {
  try {
    if (typeof storage.length !== "number" || typeof storage.key !== "function") return;
    const entries = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (!k || !k.startsWith(BOOT_SNAPSHOT_PREFIX) || preserveKeys.has(k)) continue;
      let savedAt = 0;
      try {
        const parsed = JSON.parse(storage.getItem(k) || "{}");
        savedAt = Number(parsed?.savedAt || 0) || 0;
      } catch {}
      entries.push({ key: k, savedAt });
    }
    entries.sort((a, b) => a.savedAt - b.savedAt);
    for (const victim of entries.slice(0, count)) {
      storage.removeItem(victim.key);
    }
  } catch {}
}

export function writeBootSnapshotSync(storage, hints = {}, snapshotInput = {}) {
  if (!storage || typeof storage.setItem !== "function") return false;
  const scopeKey = resolvePrimarySnapshotScopeKey(hints);
  if (!scopeKey) return false;

  const basePayload = {
    schemaVersion: BOOT_SNAPSHOT_SCHEMA_VERSION,
    scopeKey,
    savedAt: Date.now(),
    hostDeviceId: String(snapshotInput.hostDeviceId || ""),
    activeDeviceId: String(snapshotInput.activeDeviceId || ""),
    deviceId: String(snapshotInput.deviceId || ""),
    serverName: String(snapshotInput.serverName || ""),
    connectionMode: String(snapshotInput.connectionMode || "tunnel"),
    isLoopback: typeof snapshotInput.isLoopback === "boolean" ? snapshotInput.isLoopback : null,
    serverLanguage: String(snapshotInput.serverLanguage || "auto"),
    allowedRoots: Array.isArray(snapshotInput.allowedRoots) ? snapshotInput.allowedRoots.slice(0, 32) : [],
    capabilities:
      snapshotInput.capabilities && typeof snapshotInput.capabilities === "object"
        ? snapshotInput.capabilities
        : {},
    engines: Array.isArray(snapshotInput.engines) ? snapshotInput.engines.slice(0, 16) : [],
    modelsByEngine:
      snapshotInput.modelsByEngine && typeof snapshotInput.modelsByEngine === "object"
        ? snapshotInput.modelsByEngine
        : {},
    projects: Array.isArray(snapshotInput.projects)
      ? snapshotInput.projects.slice(0, MAX_SNAPSHOT_PROJECTS)
      : [],
    stats: snapshotInput.stats && typeof snapshotInput.stats === "object" ? snapshotInput.stats : null,
    hasMore: Boolean(snapshotInput.hasMore),
    nextOffset: Number(snapshotInput.nextOffset || 0) || 0,
    sessions: Array.isArray(snapshotInput.sessions)
      ? snapshotInput.sessions.slice(0, MAX_SNAPSHOT_SESSIONS).map(compactSessionSummary).filter(Boolean)
      : [],
    rooms: Array.isArray(snapshotInput.rooms) ? snapshotInput.rooms.slice(0, MAX_SNAPSHOT_ROOMS) : [],
    botTemplates: Array.isArray(snapshotInput.botTemplates) ? snapshotInput.botTemplates.slice(0, 30) : [],
    pendingQuestions: Array.isArray(snapshotInput.pendingQuestions)
      ? snapshotInput.pendingQuestions.slice(0, MAX_SNAPSHOT_QUESTIONS)
      : [],
    pendingQuestionCount: Number(snapshotInput.pendingQuestionCount || 0) || 0,
    globalPolicy:
      snapshotInput.globalPolicy && typeof snapshotInput.globalPolicy === "object"
        ? snapshotInput.globalPolicy
        : null,
    peersDevices: Array.isArray(snapshotInput.peersDevices)
      ? snapshotInput.peersDevices.slice(0, MAX_SNAPSHOT_PEERS)
      : [],
    peersSelf: snapshotInput.peersSelf && typeof snapshotInput.peersSelf === "object" ? snapshotInput.peersSelf : null,
    details: Array.isArray(snapshotInput.detailEntries)
      ? snapshotInput.detailEntries
          .slice(-MAX_SNAPSHOT_DETAILS)
          .map(([, entry]) => compactSessionDetailForSnapshot(entry?.session || entry))
          .filter(Boolean)
      : [],
    roomDetails: Array.isArray(snapshotInput.roomDetailEntries)
      ? snapshotInput.roomDetailEntries
          .slice(-MAX_SNAPSHOT_ROOM_DETAILS)
          .map(([, rd]) => compactRoomDetailForSnapshot(rd))
          .filter(Boolean)
      : [],
  };

  const primaryStorageKey = `${BOOT_SNAPSHOT_PREFIX}${scopeKey}`;
  const originKey = normalizeOriginKey(hints.origin || hints.fallbackOrigin || "");
  const aliasStorageKey =
    originKey &&
    scopeKey !== `orig:${originKey}` &&
    (!hints.activeDeviceId || !hints.hostDeviceId || hints.activeDeviceId === hints.hostDeviceId)
      ? `${BOOT_SNAPSHOT_PREFIX}orig:${originKey}`
      : "";

  const variants = [
    () => basePayload,
    () => ({ ...basePayload, roomDetails: [] }),
    () => ({ ...basePayload, roomDetails: [], details: basePayload.details.slice(-4) }),
    () => ({ ...basePayload, roomDetails: [], details: [] }),
    () => ({ ...basePayload, roomDetails: [], details: [], sessions: basePayload.sessions.slice(0, 15) }),
    () => ({ ...basePayload, roomDetails: [], details: [], sessions: basePayload.sessions.slice(0, 6) }),
    () => ({ ...basePayload, roomDetails: [], details: [], sessions: [] }),
  ];

  const memoMap = getStorageSnapshotMemo(storage);
  const fullContentJson = JSON.stringify({ ...basePayload, savedAt: 0 });
  const nowMs = basePayload.savedAt;
  const memoHit = memoMap?.get(primaryStorageKey);
  if (
    memoHit &&
    memoHit.contentJson === fullContentJson &&
    memoHit.aliasKey === aliasStorageKey &&
    nowMs - memoHit.savedAt < BOOT_SNAPSHOT_REFRESH_AGE_MS
  ) {
    let stillPresent = true;
    if (typeof storage.getItem === "function") {
      try {
        stillPresent =
          Boolean(storage.getItem(primaryStorageKey)) &&
          (!aliasStorageKey || Boolean(storage.getItem(aliasStorageKey)));
      } catch {
        stillPresent = false;
      }
    }
    if (stillPresent) {
      return true;
    }
  } else if (!memoHit && typeof storage.getItem === "function") {
    try {
      const existingRaw = storage.getItem(primaryStorageKey);
      const existingParsed = parseSnapshotRecord(existingRaw, scopeKey, BOOT_SNAPSHOT_REFRESH_AGE_MS);
      if (existingParsed) {
        const existingContentJson = JSON.stringify({ ...existingParsed, savedAt: 0 });
        if (existingContentJson === fullContentJson && (!aliasStorageKey || Boolean(storage.getItem(aliasStorageKey)))) {
          memoMap?.set(primaryStorageKey, {
            contentJson: existingContentJson,
            aliasKey: aliasStorageKey,
            savedAt: Number(existingParsed.savedAt) || nowMs,
          });
          return true;
        }
      }
    } catch {}
  }

  const preserve = new Set([primaryStorageKey, aliasStorageKey].filter(Boolean));
  for (let i = 0; i < variants.length; i += 1) {
    try {
      const variantObj = variants[i]();
      const variantContentJson = i === 0 ? fullContentJson : JSON.stringify({ ...variantObj, savedAt: 0 });
      if (memoHit && i > 0 && memoHit.contentJson === variantContentJson && memoHit.aliasKey === aliasStorageKey && nowMs - memoHit.savedAt < BOOT_SNAPSHOT_REFRESH_AGE_MS) {
        return true;
      }
      const encoded = JSON.stringify(variantObj);
      storage.setItem(primaryStorageKey, encoded);
      if (aliasStorageKey) {
        try {
          storage.setItem(aliasStorageKey, encoded);
        } catch {}
      }
      try {
        storage.setItem(
          BOOT_SNAPSHOT_LAST_SCOPE_KEY,
          JSON.stringify({
            scopeKey,
            origin: originKey,
            deviceId: basePayload.activeDeviceId || basePayload.hostDeviceId || "",
            savedAt: basePayload.savedAt,
          })
        );
      } catch {}
      memoMap?.set(primaryStorageKey, {
        contentJson: variantContentJson,
        aliasKey: aliasStorageKey,
        savedAt: basePayload.savedAt,
      });
      return true;
    } catch {
      if (i === 0) evictOldestSnapshots(storage, preserve, 4);
    }
  }
  return false;
}

export function clearBootSnapshot(storage, hints = {}) {
  if (!storage || typeof storage.removeItem !== "function") return;
  try {
    const memoMap = PERSISTED_SNAPSHOT_MEMO.get(storage);
    const candidates = buildSnapshotScopeCandidates(hints);
    for (const scopeKey of candidates) {
      const fullKey = `${BOOT_SNAPSHOT_PREFIX}${scopeKey}`;
      memoMap?.delete(fullKey);
      storage.removeItem(fullKey);
    }
    const lastRaw = storage.getItem(BOOT_SNAPSHOT_LAST_SCOPE_KEY);
    if (lastRaw) {
      try {
        const lastMeta = JSON.parse(lastRaw);
        if (lastMeta?.scopeKey && candidates.includes(lastMeta.scopeKey)) {
          storage.removeItem(BOOT_SNAPSHOT_LAST_SCOPE_KEY);
        }
      } catch {}
    }
  } catch {}
}
