const LIBRARY_STORAGE_KEY = "localmcp.desktop.swr.library.v1";
const QUOTAS_STORAGE_KEY = "localmcp.desktop.swr.quotas.v1";
const MAX_LIBRARY_STORAGE_BYTES = 360_000;
const MAX_QUOTAS_STORAGE_BYTES = 100_000;
const LIBRARY_FRESH_MS = 8_000;
const QUOTAS_FRESH_MS = 12_000;

const lastWrittenRaw = new Map();

const memory = {
  library: null,
  libraryAt: 0,
  libraryLocale: "",
  libraryFromStorage: false,
  libraryPromise: null,
  quotas: null,
  quotasAt: 0,
  quotasFromStorage: false,
  quotasPromise: null,
  logsBySource: new Map(),
};

function getDefaultStorage() {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function writeStorageDedup(storage, key, raw, maxBytes) {
  if (!storage || typeof raw !== "string") return false;
  if (raw.length > maxBytes) return false;
  if (lastWrittenRaw.get(key) === raw) return false;
  try {
    const existing = storage.getItem(key);
    if (existing === raw) {
      lastWrittenRaw.set(key, raw);
      return false;
    }
    storage.setItem(key, raw);
    lastWrittenRaw.set(key, raw);
    return true;
  } catch {
    return false;
  }
}

function compactSkillItem(s) {
  if (!s || typeof s !== "object") return null;
  return {
    name: String(s.name || ""),
    description: String(s.description || ""),
    path: String(s.path || ""),
    dirPath: String(s.dirPath || ""),
    exposed: s.exposed !== false,
    pinned: Boolean(s.pinned),
  };
}

export function compactLibrarySnapshot(data, locale = "") {
  if (!data || typeof data !== "object") return null;
  const directories = Array.isArray(data.directories)
    ? data.directories.map((d) => ({
        id: String(d?.id || ""),
        label: String(d?.label || ""),
        path: String(d?.path || ""),
        linked: Boolean(d?.linked),
        hasMesh: Boolean(d?.hasMesh),
        skillCount: Number(d?.skillCount || 0),
        latestUpdatedAt: String(d?.latestUpdatedAt || ""),
        skills: Array.isArray(d?.skills) ? d.skills.map(compactSkillItem).filter(Boolean) : [],
      }))
    : [];
  const dirIds = new Set(directories.map((d) => d.id));
  const catalogRows = Array.isArray(data.catalogRows)
    ? data.catalogRows.map((row) => {
        const clean = { ...row };
        if (dirIds.has(clean.id)) {
          delete clean.dirSkills;
        } else if (Array.isArray(clean.dirSkills)) {
          clean.dirSkills = clean.dirSkills.map(compactSkillItem).filter(Boolean);
        }
        return clean;
      })
    : [];

  return {
    v: 1,
    savedAt: Date.now(),
    locale: String(locale || ""),
    data: {
      installed: Boolean(data.installed),
      autoInjectMesh: data.autoInjectMesh !== false,
      disabledSkills: Array.isArray(data.disabledSkills) ? [...data.disabledSkills] : [],
      pinnedSkills: Array.isArray(data.pinnedSkills) ? [...data.pinnedSkills] : [],
      maxPinnedSkills: Number(data.maxPinnedSkills || 10),
      disabledSessionEngines: Array.isArray(data.disabledSessionEngines) ? [...data.disabledSessionEngines] : [],
      activeDirectory: data.activeDirectory
        ? {
            id: String(data.activeDirectory.id || ""),
            label: String(data.activeDirectory.label || ""),
            path: String(data.activeDirectory.path || ""),
            skillCount: Number(data.activeDirectory.skillCount || 0),
            latestUpdatedAt: String(data.activeDirectory.latestUpdatedAt || ""),
          }
        : null,
      directories,
      skills: Array.isArray(data.skills) ? data.skills.map(compactSkillItem).filter(Boolean) : [],
      skillPacks: Array.isArray(data.skillPacks) ? data.skillPacks : [],
      catalogRows,
    },
  };
}

export function hydrateLibrarySnapshot(payload) {
  const data = payload?.data;
  if (!data || typeof data !== "object" || !Array.isArray(data.catalogRows)) return null;
  const dirById = new Map(
    (Array.isArray(data.directories) ? data.directories : []).map((d) => [d.id, d])
  );
  const catalogRows = data.catalogRows.map((row) => {
    if (Array.isArray(row.dirSkills)) return row;
    const dirRec = dirById.get(row.id);
    return {
      ...row,
      dirSkills: Array.isArray(dirRec?.skills) ? dirRec.skills : [],
    };
  });
  return {
    ...data,
    catalogRows,
  };
}

export function getCachedLibrary({ storage = getDefaultStorage() } = {}) {
  if (memory.library) return memory.library;
  if (!storage) return null;
  try {
    const raw = storage.getItem(LIBRARY_STORAGE_KEY);
    if (!raw) return null;
    lastWrittenRaw.set(LIBRARY_STORAGE_KEY, raw);
    const parsed = JSON.parse(raw);
    if (parsed?.v !== 1) return null;
    const hydrated = hydrateLibrarySnapshot(parsed);
    if (!hydrated) return null;
    memory.library = hydrated;
    memory.libraryAt = 0;
    memory.libraryLocale = String(parsed.locale || "");
    memory.libraryFromStorage = true;
    return hydrated;
  } catch {
    return null;
  }
}

export function setCachedLibrary(data, { locale = "", storage = getDefaultStorage(), persist = true } = {}) {
  if (!data || typeof data !== "object") return;
  memory.library = data;
  memory.libraryAt = Date.now();
  if (locale) memory.libraryLocale = String(locale);
  memory.libraryFromStorage = false;
  if (!persist || !storage) return;
  try {
    const snap = compactLibrarySnapshot(data, locale || memory.libraryLocale);
    if (!snap) return;
    const comparePayload = { ...snap, savedAt: 0 };
    const serialized = JSON.stringify(comparePayload);
    writeStorageDedup(storage, LIBRARY_STORAGE_KEY, serialized, MAX_LIBRARY_STORAGE_BYTES);
  } catch {}
}

export function isLibraryMemoryFresh({ locale = "", ttlMs = LIBRARY_FRESH_MS } = {}) {
  if (!memory.library || memory.libraryFromStorage || memory.libraryAt <= 0) return false;
  if (locale && memory.libraryLocale && memory.libraryLocale !== String(locale)) return false;
  return Date.now() - memory.libraryAt < ttlMs;
}

export async function fetchLibrarySWR(
  api,
  { force = false, autoSync = false, locale = "", storage = getDefaultStorage() } = {}
) {
  if (!api || typeof api.invoke !== "function") return getCachedLibrary({ storage });
  if (!force && isLibraryMemoryFresh({ locale })) {
    return memory.library;
  }
  if (!force && memory.libraryPromise) {
    return await memory.libraryPromise;
  }
  const reqPromise = Promise.resolve(
    api.invoke("discoverLocalTools", { force: Boolean(force), autoSync: Boolean(autoSync) })
  ).then((data) => {
    if (data && typeof data === "object") {
      setCachedLibrary(data, { locale, storage });
    }
    return data;
  });

  if (!force) {
    memory.libraryPromise = reqPromise;
  }
  try {
    return await reqPromise;
  } finally {
    if (memory.libraryPromise === reqPromise) {
      memory.libraryPromise = null;
    }
  }
}

export function getCachedQuotas({ storage = getDefaultStorage() } = {}) {
  if (memory.quotas) return memory.quotas;
  if (!storage) return null;
  try {
    const raw = storage.getItem(QUOTAS_STORAGE_KEY);
    if (!raw) return null;
    lastWrittenRaw.set(QUOTAS_STORAGE_KEY, raw);
    const parsed = JSON.parse(raw);
    if (parsed?.v !== 1 || !parsed?.data || !Array.isArray(parsed.data.engines)) return null;
    memory.quotas = parsed.data;
    memory.quotasAt = 0;
    memory.quotasFromStorage = true;
    return parsed.data;
  } catch {
    return null;
  }
}

export function setCachedQuotas(data, { storage = getDefaultStorage(), persist = true } = {}) {
  if (!data || !Array.isArray(data.engines)) return;
  memory.quotas = data;
  memory.quotasAt = Date.now();
  memory.quotasFromStorage = false;
  if (!persist || !storage) return;
  try {
    const payload = {
      v: 1,
      data: {
        ok: true,
        generatedAt: data.generatedAt || "",
        engines: data.engines,
      },
    };
    const serialized = JSON.stringify(payload);
    writeStorageDedup(storage, QUOTAS_STORAGE_KEY, serialized, MAX_QUOTAS_STORAGE_BYTES);
  } catch {}
}

export function isQuotasMemoryFresh(ttlMs = QUOTAS_FRESH_MS) {
  if (!memory.quotas || memory.quotasFromStorage || memory.quotasAt <= 0) return false;
  return Date.now() - memory.quotasAt < ttlMs;
}

export async function fetchQuotasSWR(api, { forceRefresh = false, storage = getDefaultStorage() } = {}) {
  if (!api || typeof api.invoke !== "function") return getCachedQuotas({ storage });
  if (!forceRefresh && isQuotasMemoryFresh()) {
    return memory.quotas;
  }
  if (!forceRefresh && memory.quotasPromise) {
    return await memory.quotasPromise;
  }
  const reqPromise = Promise.resolve(
    api.invoke("getAgentQuotas", { forceRefresh: Boolean(forceRefresh) })
  ).then((data) => {
    if (data && Array.isArray(data.engines)) {
      setCachedQuotas(data, { storage });
    }
    return data;
  });

  if (!forceRefresh) {
    memory.quotasPromise = reqPromise;
  }
  try {
    return await reqPromise;
  } finally {
    if (memory.quotasPromise === reqPromise) {
      memory.quotasPromise = null;
    }
  }
}

export function getCachedLogs(source) {
  const key = String(source || "audit");
  return memory.logsBySource.get(key) || null;
}

export function setCachedLogs(source, { records, meta }) {
  const key = String(source || "audit");
  memory.logsBySource.set(key, {
    records: Array.isArray(records) ? records : [],
    meta: meta || { totalCount: 0, truncated: false, omittedCount: 0 },
    at: Date.now(),
  });
}

export function clearLogsCache(source) {
  if (source) {
    memory.logsBySource.delete(String(source));
  } else {
    memory.logsBySource.clear();
  }
}

export function clearAllViewCaches({ storage = getDefaultStorage() } = {}) {
  memory.library = null;
  memory.libraryAt = 0;
  memory.libraryLocale = "";
  memory.libraryFromStorage = false;
  memory.libraryPromise = null;
  memory.quotas = null;
  memory.quotasAt = 0;
  memory.quotasFromStorage = false;
  memory.quotasPromise = null;
  memory.logsBySource.clear();
  lastWrittenRaw.clear();
  if (storage) {
    try {
      storage.removeItem(LIBRARY_STORAGE_KEY);
      storage.removeItem(QUOTAS_STORAGE_KEY);
    } catch {}
  }
}

export function scheduleIdleTask(fn, { delayMs = 350, idleTimeoutMs = 1500 } = {}) {
  if (typeof window === "undefined") return () => {};
  let cancelled = false;
  let idleId = null;
  const timerId = window.setTimeout(() => {
    if (cancelled) return;
    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(
        () => {
          if (!cancelled) fn();
        },
        { timeout: idleTimeoutMs }
      );
    } else {
      fn();
    }
  }, delayMs);
  return () => {
    cancelled = true;
    window.clearTimeout(timerId);
    if (idleId !== null && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(idleId);
    }
  };
}
