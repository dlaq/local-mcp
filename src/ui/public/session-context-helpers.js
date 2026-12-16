export const READING_ANCHORS_STORAGE_KEY = "lmcp_ui_reading_anchors";
export const MAX_READING_ANCHORS = 30;
export const WORKSPACE_CTX_STORAGE_KEY = "lmcp_ui_workspace_ctx";
export const MAX_WORKSPACE_CTX = 24;

function readStorageJson(storage, key, fallback) {
  if (!storage || typeof storage.getItem !== "function") return fallback;
  try {
    const raw = storage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeStorageJson(storage, key, value) {
  if (!storage || typeof storage.setItem !== "function") return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function normalizeReadingAnchor(raw) {
  const scrollTop = Number(raw?.scrollTop);
  const anchorOffset = Number(raw?.anchorOffset);
  return {
    scrollTop: Number.isFinite(scrollTop) && scrollTop >= 0 ? Math.round(scrollTop * 100) / 100 : 0,
    stickyBottom: raw?.stickyBottom !== false,
    anchorKey: typeof raw?.anchorKey === "string" ? raw.anchorKey.slice(0, 120) : "",
    anchorOffset: Number.isFinite(anchorOffset) ? Math.round(anchorOffset * 100) / 100 : 0,
    updatedAt: Number(raw?.updatedAt || 0) || Date.now(),
  };
}

export function loadReadingAnchorsMap(storage) {
  const map = new Map();
  const entries = readStorageJson(storage, READING_ANCHORS_STORAGE_KEY, null);
  if (!Array.isArray(entries)) return map;
  for (const pair of entries.slice(-MAX_READING_ANCHORS)) {
    if (Array.isArray(pair) && typeof pair[0] === "string" && pair[0] && pair[1] && typeof pair[1] === "object") {
      map.set(pair[0], normalizeReadingAnchor(pair[1]));
    }
  }
  return map;
}

export function saveReadingAnchorsMap(storage, map) {
  if (!map || typeof map.entries !== "function") return false;
  const entries = Array.from(map.entries()).slice(-MAX_READING_ANCHORS);
  return writeStorageJson(storage, READING_ANCHORS_STORAGE_KEY, entries);
}

export function getReadingAnchor(storage, memMap, sessionId) {
  if (!sessionId) return null;
  if (memMap && memMap.has(sessionId)) {
    const hit = memMap.get(sessionId);
    memMap.delete(sessionId);
    memMap.set(sessionId, hit);
    return hit;
  }
  const loaded = loadReadingAnchorsMap(storage);
  if (memMap && loaded.size > 0) {
    for (const [k, v] of loaded.entries()) {
      if (!memMap.has(k)) memMap.set(k, v);
    }
    while (memMap.size > MAX_READING_ANCHORS) {
      const oldest = memMap.keys().next().value;
      if (oldest === undefined) break;
      memMap.delete(oldest);
    }
  }
  return loaded.get(sessionId) || null;
}

export function setReadingAnchor(storage, memMap, sessionId, patch = {}) {
  if (!sessionId) return null;
  const targetMap = memMap || loadReadingAnchorsMap(storage);
  const prev = targetMap.get(sessionId) || null;
  const next = normalizeReadingAnchor({
    ...(prev || {}),
    ...patch,
    updatedAt: Date.now(),
  });
  if (targetMap.has(sessionId)) targetMap.delete(sessionId);
  targetMap.set(sessionId, next);
  while (targetMap.size > MAX_READING_ANCHORS) {
    const oldest = targetMap.keys().next().value;
    if (oldest === undefined) break;
    targetMap.delete(oldest);
  }
  saveReadingAnchorsMap(storage, targetMap);
  return next;
}

export function captureTimelineReadingAnchor(
  tl,
  { stickyBottom = true, includeAnchor = !stickyBottom, rejectHidden = false } = {}
) {
  if (!tl) {
    return rejectHidden ? null : normalizeReadingAnchor({ scrollTop: 0, stickyBottom: Boolean(stickyBottom) });
  }
  const clientH = Number(tl.clientHeight || 0);
  const scrollH = Number(tl.scrollHeight || 0);
  if (rejectHidden && (clientH <= 0 || scrollH <= 0)) {
    return null;
  }
  const scrollTop = Number(tl.scrollTop || 0);
  if (stickyBottom && !includeAnchor) {
    return normalizeReadingAnchor({
      scrollTop,
      stickyBottom: true,
      anchorKey: "",
      anchorOffset: 0,
    });
  }
  const inner = tl.querySelector?.(".timeline-inner");
  const tlRect = typeof tl.getBoundingClientRect === "function" ? tl.getBoundingClientRect() : null;
  const tlTop = tlRect ? Number(tlRect.top || 0) : 0;
  let anchorKey = "";
  let anchorOffset = 0;

  if (inner && tlRect) {
    let fallbackEl = null;
    for (const child of Array.from(inner.children || [])) {
      const seq = child?.dataset?.turnSeq;
      if (!seq) continue;
      fallbackEl = child;
      const rect = typeof child.getBoundingClientRect === "function" ? child.getBoundingClientRect() : null;
      if (!rect) continue;
      if (rect.bottom - tlTop > 8) {
        anchorKey = `seq:${seq}`;
        anchorOffset = rect.top - tlTop;
        break;
      }
    }
    if (!anchorKey && fallbackEl?.dataset?.turnSeq) {
      const rect = typeof fallbackEl.getBoundingClientRect === "function" ? fallbackEl.getBoundingClientRect() : null;
      anchorKey = `seq:${fallbackEl.dataset.turnSeq}`;
      anchorOffset = rect ? rect.top - tlTop : 0;
    }
  }

  return normalizeReadingAnchor({
    scrollTop,
    stickyBottom: Boolean(stickyBottom),
    anchorKey,
    anchorOffset,
  });
}

export function findTurnElementByAnchorKey(tl, anchorKey) {
  if (!tl || !anchorKey) return null;
  const keyStr = String(anchorKey);
  if (!keyStr.startsWith("seq:")) return null;
  const targetSeq = keyStr.slice(4);
  if (!targetSeq) return null;
  const inner = tl.querySelector?.(".timeline-inner");
  if (!inner) return null;
  for (const child of Array.from(inner.children || [])) {
    if (String(child?.dataset?.turnSeq || "") === targetSeq) {
      return child;
    }
  }
  return null;
}

export function restoreTimelineReadingPosition(tl, anchor, { forceAnchor = false } = {}) {
  if (!tl) return false;
  if (!forceAnchor && (!anchor || anchor.stickyBottom !== false)) {
    tl.scrollTop = tl.scrollHeight;
    return true;
  }
  if (!anchor) return false;
  const maxTop = Math.max(0, Number(tl.scrollHeight || 0) - Number(tl.clientHeight || 0));
  const anchorEl = findTurnElementByAnchorKey(tl, anchor.anchorKey);
  if (anchorEl && typeof tl.getBoundingClientRect === "function" && typeof anchorEl.getBoundingClientRect === "function") {
    const tlRect = tl.getBoundingClientRect();
    const elRect = anchorEl.getBoundingClientRect();
    const hasGeometry =
      (tlRect.height === undefined || Number(tlRect.height) > 0) &&
      (elRect.height === undefined || Number(elRect.height) > 0);
    if (hasGeometry) {
      const tlTop = Number(tlRect.top || 0);
      const elTop = Number(elRect.top || 0);
      const curDelta = elTop - tlTop;
      const shift = curDelta - Number(anchor.anchorOffset || 0);
      const nextTop = Math.max(0, Math.min(maxTop, Number(tl.scrollTop || 0) + shift));
      tl.scrollTop = nextTop;
      return true;
    }
  }
  const clamped = Math.max(0, Math.min(maxTop, Number(anchor.scrollTop || 0)));
  tl.scrollTop = clamped;
  return true;
}

export function normalizeWorkspacePathKey(rawPath) {
  let clean = String(rawPath || "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (!clean) return "";
  if (clean.startsWith("//?/")) clean = clean.slice(4);
  if (/^[a-z]:/i.test(clean)) clean = clean.toLowerCase();
  return clean;
}

export function resolveWorkspaceContextKey({ cwd = "", projectKey = "", projectName = "" } = {}) {
  const normProjKey = normalizeWorkspacePathKey(projectKey);
  if (normProjKey && normProjKey !== "__ungrouped__") {
    return `proj:${normProjKey}`;
  }
  const normCwd = normalizeWorkspacePathKey(cwd);
  if (normCwd) {
    return `cwd:${normCwd}`;
  }
  const cleanName = String(projectName || "").trim().toLowerCase();
  if (cleanName) {
    return `name:${cleanName}`;
  }
  return "";
}

export function normalizeWorkspaceProjectContext(raw = {}) {
  const scrollTop = Number(raw?.previewScrollTop);
  const scrollLeft = Number(raw?.previewScrollLeft);
  return {
    cwd: typeof raw?.cwd === "string" ? raw.cwd : "",
    filesSub: typeof raw?.filesSub === "string" ? raw.filesSub : "",
    openFilePath: typeof raw?.openFilePath === "string" ? raw.openFilePath : "",
    openFileRelPath: typeof raw?.openFileRelPath === "string" ? raw.openFileRelPath : "",
    fileViewMode: raw?.fileViewMode === "source" ? "source" : raw?.fileViewMode === "preview" ? "preview" : "",
    previewScrollTop: Number.isFinite(scrollTop) && scrollTop >= 0 ? Math.round(scrollTop) : 0,
    previewScrollLeft: Number.isFinite(scrollLeft) && scrollLeft >= 0 ? Math.round(scrollLeft) : 0,
    updatedAt: Number(raw?.updatedAt || 0) || Date.now(),
  };
}

export function loadWorkspaceContextsMap(storage) {
  const map = new Map();
  const entries = readStorageJson(storage, WORKSPACE_CTX_STORAGE_KEY, null);
  if (!Array.isArray(entries)) return map;
  for (const pair of entries.slice(-MAX_WORKSPACE_CTX)) {
    if (Array.isArray(pair) && typeof pair[0] === "string" && pair[0] && pair[1] && typeof pair[1] === "object") {
      map.set(pair[0], normalizeWorkspaceProjectContext(pair[1]));
    }
  }
  return map;
}

export function saveWorkspaceContextsMap(storage, map) {
  if (!map || typeof map.entries !== "function") return false;
  const entries = Array.from(map.entries()).slice(-MAX_WORKSPACE_CTX);
  return writeStorageJson(storage, WORKSPACE_CTX_STORAGE_KEY, entries);
}

export function getWorkspaceProjectContext(storage, memMap, projectCtxKey) {
  if (!projectCtxKey) return null;
  if (memMap && memMap.has(projectCtxKey)) {
    const hit = memMap.get(projectCtxKey);
    memMap.delete(projectCtxKey);
    memMap.set(projectCtxKey, hit);
    return hit;
  }
  const loaded = loadWorkspaceContextsMap(storage);
  if (memMap && loaded.size > 0) {
    for (const [k, v] of loaded.entries()) {
      if (!memMap.has(k)) memMap.set(k, v);
    }
    while (memMap.size > MAX_WORKSPACE_CTX) {
      const oldest = memMap.keys().next().value;
      if (oldest === undefined) break;
      memMap.delete(oldest);
    }
  }
  return loaded.get(projectCtxKey) || null;
}

export function updateWorkspaceProjectContext(storage, memMap, projectCtxKey, patch = {}) {
  if (!projectCtxKey) return null;
  const targetMap = memMap || loadWorkspaceContextsMap(storage);
  const prev = targetMap.get(projectCtxKey) || null;
  const next = normalizeWorkspaceProjectContext({
    ...(prev || {}),
    ...patch,
    updatedAt: Date.now(),
  });
  if (targetMap.has(projectCtxKey)) targetMap.delete(projectCtxKey);
  targetMap.set(projectCtxKey, next);
  while (targetMap.size > MAX_WORKSPACE_CTX) {
    const oldest = targetMap.keys().next().value;
    if (oldest === undefined) break;
    targetMap.delete(oldest);
  }
  saveWorkspaceContextsMap(storage, targetMap);
  return next;
}
