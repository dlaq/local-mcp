import { stat } from "node:fs/promises";
import path from "node:path";

export const VALID_FILE_TYPES = new Set(["file", "dir", "any"]);
export const VALID_SORT_BY = new Set(["relevance", "mtime", "ctime", "size", "name"]);
export const VALID_SORT_ORDER = new Set(["asc", "desc"]);

export const DEFAULT_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "worktrees",
  ".worktrees",
  "dist",
  "dist-release",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  ".gradle",
  ".cache",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "Code Cache",
]);

export const DEFAULT_EVERYTHING_PUSHDOWN_SKIP_DIRS = [
  "node_modules",
  ".git",
  "worktrees",
  ".worktrees",
  "dist",
  "dist-release",
  "build",
  ".next",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".cache",
  "GPUCache",
  "Code Cache",
];

export function normalizeExcludeDirs(rawExcludeDirs) {
  if (rawExcludeDirs === undefined || rawExcludeDirs === null) return [];
  const list = Array.isArray(rawExcludeDirs) ? rawExcludeDirs : [rawExcludeDirs];
  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    let name = String(item ?? "").trim().replaceAll("\\", "/").replace(/\/+/g, "/");
    while (name.startsWith("./")) {
      name = name.slice(2);
    }
    name = name.replace(/^\/+|\/+$/g, "").trim();
    if (!name || name === "." || name === "..") continue;
    if (seen.has(name)) continue;
    seen.add(name);
    normalized.push(name);
  }
  return normalized;
}

export function resolveActiveSkipDirs({ filterDirs = true, excludeDirs = [] } = {}) {
  const active = filterDirs !== false ? new Set(DEFAULT_SKIP_DIRS) : new Set();
  for (const extra of normalizeExcludeDirs(excludeDirs)) {
    active.add(extra);
  }
  return active;
}

const lowerSkipDirsCache = new WeakMap();

function getLowerSkipDirs(skipDirs) {
  const cached = lowerSkipDirsCache.get(skipDirs);
  if (cached && cached.size === skipDirs.size) return cached.set;
  const lower = new Set();
  for (const entry of skipDirs) {
    lower.add(String(entry).toLowerCase());
  }
  lowerSkipDirsCache.set(skipDirs, { size: skipDirs.size, set: lower });
  return lower;
}

export function isSkippedRelativePath(relPath, isDirectory, skipDirs) {
  if (!relPath || !skipDirs || skipDirs.size === 0) return false;
  const norm = String(relPath).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!norm) return false;
  const parts = norm.split("/");
  const dirBound = isDirectory ? parts.length : parts.length - 1;
  const caseInsensitive = process.platform === "win32";
  const checkSet = caseInsensitive ? getLowerSkipDirs(skipDirs) : skipDirs;
  let prefix = "";
  for (let i = 0; i < dirBound; i += 1) {
    const rawSeg = parts[i];
    if (!rawSeg) continue;
    const seg = caseInsensitive ? rawSeg.toLowerCase() : rawSeg;
    if (checkSet.has(seg)) return true;
    prefix = prefix ? `${prefix}/${seg}` : seg;
    if (prefix.includes("/") && checkSet.has(prefix)) return true;
  }
  return false;
}

const RELATIVE_TIME_RE = /^(-)?(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mon|month|months|y|yr|yrs|year|years)(?:\s+ago)?$/i;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const UNIT_TO_MS = {
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60 * 1000,
  min: 60 * 1000,
  mins: 60 * 1000,
  minute: 60 * 1000,
  minutes: 60 * 1000,
  h: 3600 * 1000,
  hr: 3600 * 1000,
  hrs: 3600 * 1000,
  hour: 3600 * 1000,
  hours: 3600 * 1000,
  d: 86400 * 1000,
  day: 86400 * 1000,
  days: 86400 * 1000,
  w: 7 * 86400 * 1000,
  wk: 7 * 86400 * 1000,
  wks: 7 * 86400 * 1000,
  week: 7 * 86400 * 1000,
  weeks: 7 * 86400 * 1000,
  mo: 30 * 86400 * 1000,
  mon: 30 * 86400 * 1000,
  month: 30 * 86400 * 1000,
  months: 30 * 86400 * 1000,
  y: 365 * 86400 * 1000,
  yr: 365 * 86400 * 1000,
  yrs: 365 * 86400 * 1000,
  year: 365 * 86400 * 1000,
  years: 365 * 86400 * 1000,
};

const WINDOWS_EPOCH_DIFF_100NS = 116444736000000000n;
const MAX_REASONABLE_EPOCH_MS = 4102444800000;

export function normalizeExtensions(rawExtensions) {
  if (rawExtensions === undefined || rawExtensions === null) return [];
  const list = Array.isArray(rawExtensions) ? rawExtensions : [rawExtensions];
  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    let ext = String(item ?? "").trim().toLowerCase();
    while (ext.startsWith("*") || ext.startsWith(".")) {
      ext = ext.slice(1).trim();
    }
    if (!ext || ext.includes("/") || ext.includes("\\")) continue;
    if (seen.has(ext)) continue;
    seen.add(ext);
    normalized.push(ext);
  }
  return normalized;
}

export function normalizeFileType(rawFileType) {
  if (rawFileType === undefined || rawFileType === null || rawFileType === "") return "file";
  const value = String(rawFileType).trim().toLowerCase();
  if (!VALID_FILE_TYPES.has(value)) {
    throw new Error(`Invalid fileType "${rawFileType}". Expected one of: file, dir, any.`);
  }
  return value;
}

export function parseTimeFilter(rawValue, fieldName, { boundary = "after", nowMs = Date.now() } = {}) {
  if (rawValue === undefined || rawValue === null || rawValue === "") return null;
  const text = String(rawValue).trim();
  if (!text) return null;

  const relMatch = RELATIVE_TIME_RE.exec(text);
  if (relMatch) {
    const amount = Number(relMatch[2]);
    const unitKey = relMatch[3].toLowerCase();
    const multiplier = UNIT_TO_MS[unitKey];
    if (!Number.isFinite(amount) || !multiplier) {
      throw new Error(`Invalid time filter "${fieldName}": "${rawValue}".`);
    }
    return Math.round(nowMs - amount * multiplier);
  }

  const dateOnlyMatch = DATE_ONLY_RE.exec(text);
  if (dateOnlyMatch) {
    const iso = boundary === "before"
      ? `${dateOnlyMatch[1]}-${dateOnlyMatch[2]}-${dateOnlyMatch[3]}T23:59:59.999Z`
      : `${dateOnlyMatch[1]}-${dateOnlyMatch[2]}-${dateOnlyMatch[3]}T00:00:00.000Z`;
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid time filter "${fieldName}": "${rawValue}".`);
    }
    return parsed;
  }

  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw new Error(
      `Invalid time filter "${fieldName}": "${rawValue}". Use ISO date (e.g. 2026-01-15) or relative duration (e.g. 7d, 24h, 30m).`
    );
  }
  return parsed;
}

export function normalizeSearchOptions(args = {}, { nowMs = Date.now() } = {}) {
  const pattern = typeof args.pattern === "string" && args.pattern.trim() ? args.pattern : "";
  const query = typeof args.query === "string" && args.query.length > 0 ? args.query : "";
  const extensions = normalizeExtensions(args.extensions);
  const fileType = normalizeFileType(args.fileType);
  const hasExplicitFileType = args.fileType !== undefined && args.fileType !== null && args.fileType !== "";
  const filterDirs = args.filterDirs === undefined ? true : Boolean(args.filterDirs);
  const excludeDirs = normalizeExcludeDirs(args.excludeDirs);
  const skipDirs = resolveActiveSkipDirs({ filterDirs, excludeDirs });

  const modifiedAfterMs = parseTimeFilter(args.modifiedAfter, "modifiedAfter", { boundary: "after", nowMs });
  const modifiedBeforeMs = parseTimeFilter(args.modifiedBefore, "modifiedBefore", { boundary: "before", nowMs });
  const createdAfterMs = parseTimeFilter(args.createdAfter, "createdAfter", { boundary: "after", nowMs });
  const createdBeforeMs = parseTimeFilter(args.createdBefore, "createdBefore", { boundary: "before", nowMs });

  let maxDepth = null;
  if (args.maxDepth !== undefined && args.maxDepth !== null) {
    const parsedDepth = Number(args.maxDepth);
    if (!Number.isInteger(parsedDepth) || parsedDepth < 1) {
      throw new Error(`Invalid maxDepth "${args.maxDepth}". Expected a positive integer.`);
    }
    maxDepth = parsedDepth;
  }

  let sortBy = null;
  if (args.sortBy !== undefined && args.sortBy !== null && args.sortBy !== "") {
    const value = String(args.sortBy).trim().toLowerCase();
    if (!VALID_SORT_BY.has(value)) {
      throw new Error(`Invalid sortBy "${args.sortBy}". Expected one of: relevance, mtime, ctime, size, name.`);
    }
    sortBy = value;
  }

  let sortOrder = null;
  if (args.sortOrder !== undefined && args.sortOrder !== null && args.sortOrder !== "") {
    const value = String(args.sortOrder).trim().toLowerCase();
    if (!VALID_SORT_ORDER.has(value)) {
      throw new Error(`Invalid sortOrder "${args.sortOrder}". Expected asc or desc.`);
    }
    sortOrder = value;
  }

  const effectiveSortBy = sortBy || "name";
  const effectiveSortOrder = sortOrder
    || (effectiveSortBy === "name" ? "asc" : "desc");

  const hasTimeFilter = modifiedAfterMs !== null
    || modifiedBeforeMs !== null
    || createdAfterMs !== null
    || createdBeforeMs !== null;

  const hasAnyCriterion = Boolean(pattern)
    || Boolean(query)
    || extensions.length > 0
    || hasExplicitFileType
    || hasTimeFilter
    || maxDepth !== null
    || sortBy !== null;

  if (!hasAnyCriterion) {
    throw new Error(
      "Provide at least one search or filter criterion (pattern, query, extensions, fileType, time range, maxDepth, or sortBy)."
    );
  }

  if (query && fileType === "dir") {
    throw new Error('Cannot combine fileType="dir" with content query.');
  }

  const needsFullSort = sortBy !== null || sortOrder === "desc";
  const needsTimeStatForFilter = hasTimeFilter;
  const needsStatForSort = effectiveSortBy === "mtime" || effectiveSortBy === "ctime" || effectiveSortBy === "size";

  return {
    pattern,
    query,
    extensions,
    fileType,
    filterDirs,
    excludeDirs,
    skipDirs,
    modifiedAfterMs,
    modifiedBeforeMs,
    createdAfterMs,
    createdBeforeMs,
    maxDepth,
    sortBy: effectiveSortBy,
    sortOrder: effectiveSortOrder,
    explicitSortBy: sortBy,
    hasTimeFilter,
    needsFullSort,
    needsTimeStatForFilter,
    needsStatForSort,
  };
}

export function getRelativeDepth(relPath) {
  if (!relPath) return 0;
  const normalized = String(relPath).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return 0;
  return normalized.split("/").filter(Boolean).length;
}

export function matchesExtensions(fileName, extensions) {
  if (!Array.isArray(extensions) || extensions.length === 0) return true;
  const lower = String(fileName || "").toLowerCase();
  for (const ext of extensions) {
    const suffix = `.${ext}`;
    if (lower.length > suffix.length && lower.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

export function matchesFileType(isDirectory, fileType) {
  if (fileType === "any") return true;
  if (fileType === "dir") return Boolean(isDirectory);
  return !isDirectory;
}

export function matchesTimeFilters(meta, filters) {
  if (!filters || !filters.hasTimeFilter) return true;
  if (!meta) return false;
  const { mtimeMs, birthtimeMs } = meta;
  if (filters.modifiedAfterMs !== null) {
    if (!Number.isFinite(mtimeMs) || mtimeMs < filters.modifiedAfterMs) return false;
  }
  if (filters.modifiedBeforeMs !== null) {
    if (!Number.isFinite(mtimeMs) || mtimeMs > filters.modifiedBeforeMs) return false;
  }
  if (filters.createdAfterMs !== null) {
    if (!Number.isFinite(birthtimeMs) || birthtimeMs < filters.createdAfterMs) return false;
  }
  if (filters.createdBeforeMs !== null) {
    if (!Number.isFinite(birthtimeMs) || birthtimeMs > filters.createdBeforeMs) return false;
  }
  return true;
}

export function windowsFileTimeToMs(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") return null;
  const text = String(rawValue).trim();
  if (!/^\d+$/.test(text)) return null;
  try {
    const ft = BigInt(text);
    if (ft <= WINDOWS_EPOCH_DIFF_100NS || ft >= 18446744073709551615n) return null;
    const ms = Number((ft - WINDOWS_EPOCH_DIFF_100NS) / 10000n);
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_REASONABLE_EPOCH_MS) return null;
    return ms;
  } catch {
    return null;
  }
}

export function parseNonNegativeInt(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") return null;
  const n = Number(rawValue);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

export function extractStatMetadata(info) {
  const isDirectory = info.isDirectory();
  const mtimeMs = Number.isFinite(info.mtimeMs) ? info.mtimeMs : null;
  const birthtimeMs = Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0
    ? info.birthtimeMs
    : Number.isFinite(info.ctimeMs) && info.ctimeMs > 0
      ? info.ctimeMs
      : mtimeMs;
  const size = isDirectory ? 0 : (Number.isFinite(info.size) ? info.size : 0);
  return {
    mtimeMs,
    birthtimeMs,
    size,
    isDirectory,
  };
}

export function hasCompleteMetadata(entry) {
  if (!entry || typeof entry.isDirectory !== "boolean") return false;
  if (!Number.isFinite(entry.mtimeMs)) return false;
  if (!Number.isFinite(entry.birthtimeMs)) return false;
  if (!Number.isFinite(entry.size)) return false;
  return true;
}

export async function enrichEntryMetadata(entry) {
  if (hasCompleteMetadata(entry)) return entry;
  try {
    const info = await stat(entry.fullPath);
    const meta = extractStatMetadata(info);
    return {
      ...entry,
      isDirectory: typeof entry.isDirectory === "boolean" ? entry.isDirectory : meta.isDirectory,
      mtimeMs: Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : meta.mtimeMs,
      birthtimeMs: Number.isFinite(entry.birthtimeMs) ? entry.birthtimeMs : meta.birthtimeMs,
      size: Number.isFinite(entry.size) ? entry.size : meta.size,
    };
  } catch {
    return {
      ...entry,
      isDirectory: Boolean(entry.isDirectory),
      mtimeMs: Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : null,
      birthtimeMs: Number.isFinite(entry.birthtimeMs) ? entry.birthtimeMs : null,
      size: Number.isFinite(entry.size) ? entry.size : (entry.isDirectory ? 0 : null),
    };
  }
}

export async function enrichEntriesMetadata(entries, { concurrency = 16 } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const results = new Array(entries.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(concurrency, 1), entries.length);

  async function worker() {
    while (cursor < entries.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await enrichEntryMetadata(entries[idx]);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function toIsoOrNull(ms) {
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

export function formatSearchMatchMeta(entry) {
  return {
    mtime: toIsoOrNull(entry?.mtimeMs),
    birthtime: toIsoOrNull(entry?.birthtimeMs),
    size: Number.isFinite(entry?.size) ? entry.size : (entry?.isDirectory ? 0 : null),
    isDirectory: Boolean(entry?.isDirectory),
  };
}

function computeRelevanceScore(entry, rawPattern) {
  const relPath = String(entry.path || "");
  const fileName = path.basename(relPath);
  const depth = getRelativeDepth(relPath);
  const pattern = String(rawPattern || "").replaceAll("\\", "/").trim().toLowerCase();
  if (!pattern) {
    return 1000 - depth * 10;
  }

  const lowerName = fileName.toLowerCase();
  const lowerRel = relPath.toLowerCase();
  const cleanNeedle = pattern.replace(/[*?]/g, "").split("/").pop() || "";

  let score = 0;
  if (lowerName === pattern || (cleanNeedle && lowerName === cleanNeedle)) {
    score += 1000;
  } else if (cleanNeedle && lowerName.startsWith(cleanNeedle)) {
    score += 700;
  } else if (cleanNeedle && lowerName.includes(cleanNeedle)) {
    score += 500;
  } else if (cleanNeedle && lowerRel.includes(cleanNeedle)) {
    score += 300;
  } else {
    score += 100;
  }
  score -= depth * 10;
  score -= Math.min(relPath.length, 200) * 0.1;
  return score;
}

export function sortSearchEntries(entries, { sortBy = "name", sortOrder = "asc", pattern = "" } = {}) {
  const dir = sortOrder === "desc" ? -1 : 1;
  const decorated = entries.map((entry) => ({
    entry,
    score: sortBy === "relevance" ? computeRelevanceScore(entry, pattern) : 0,
  }));

  decorated.sort((a, b) => {
    let cmp = 0;
    if (sortBy === "mtime" || sortBy === "ctime" || sortBy === "size") {
      const field = sortBy === "mtime" ? "mtimeMs" : sortBy === "ctime" ? "birthtimeMs" : "size";
      const av = a.entry[field];
      const bv = b.entry[field];
      const aValid = Number.isFinite(av);
      const bValid = Number.isFinite(bv);
      if (aValid && bValid) {
        cmp = (av - bv) * dir;
      } else if (aValid !== bValid) {
        cmp = aValid ? -1 : 1;
      }
    } else if (sortBy === "relevance") {
      cmp = (a.score - b.score) * dir;
    } else {
      cmp = String(a.entry.path || "").localeCompare(String(b.entry.path || "")) * dir;
    }

    if (cmp !== 0) return cmp;
    return String(a.entry.path || "").localeCompare(String(b.entry.path || ""));
  });

  return decorated.map((item) => item.entry);
}
