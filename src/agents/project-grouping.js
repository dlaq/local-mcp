import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PLATFORM = os.platform();

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = process.getBuiltinModule("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

export function stripExtendedPathPrefix(rawPath) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (/^\\\\\?\\UNC\\/i.test(s)) return `\\\\${s.slice(8)}`;
  if (/^\\\\\?\\/.test(s)) return s.slice(4);
  return s;
}

export function normalizeCanonicalKey(rawPath) {
  const cleaned = stripExtendedPathPrefix(rawPath);
  if (!cleaned) return "";
  let resolved = cleaned;
  try {
    resolved = existsSync(cleaned) ? realpathSync.native?.(cleaned) || realpathSync(cleaned) : path.resolve(cleaned);
  } catch {
    resolved = path.resolve(cleaned);
  }
  const fwd = stripExtendedPathPrefix(resolved).replaceAll("\\", "/").replace(/\/+$/, "");
  if (!fwd) return "/";
  return PLATFORM === "win32" ? fwd.toLowerCase() : fwd;
}

export function isDriveOrFilesystemRoot(dirPath) {
  const cleaned = stripExtendedPathPrefix(dirPath).replace(/[\\/]+$/, "");
  if (!cleaned) return true;
  if (cleaned === "/" || cleaned === "\\") return true;
  if (/^[a-zA-Z]:$/.test(cleaned)) return true;
  return false;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TS_UUID_RE = /^\d{10,14}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_DIR_RE = /^\d{4}-\d{2}-\d{2}(?:[-_]\d{2}[-_]\d{2}(?:[-_]\d{2})?)?$/;

export function isNoiseProjectPath(dirPath, { isGitRepo = false, isExplicitRegistry = false } = {}) {
  const cleaned = stripExtendedPathPrefix(dirPath);
  if (!cleaned) return true;
  if (isDriveOrFilesystemRoot(cleaned)) return true;
  if (isExplicitRegistry) return false;

  const fwd = cleaned.replaceAll("\\", "/").replace(/\/+$/, "");
  const base = path.basename(fwd);

  if (
    /\/(?:draft-[a-f0-9-]+|AppData\/Local\/Temp|default-workspace)$/i.test(fwd) ||
    /\/\.codex\/(?:worktrees|\.sandbox|\.tmp)(?:\/|$)/i.test(fwd) ||
    /\/workspace\/default$/i.test(fwd) ||
    /\/WorkBuddy\/\d{4}-\d{2}-\d{2}[-_]\d{2}[-_]\d{2}[-_]\d{2}$/i.test(fwd)
  ) {
    return true;
  }

  if (isGitRepo) return false;

  if (TS_UUID_RE.test(base) || UUID_RE.test(base) || TIMESTAMP_DIR_RE.test(base)) {
    return true;
  }

  if (/\/Documents\/Codex\/\d{4}-\d{2}-\d{2}(?:\/[^/]+)?$/i.test(fwd)) {
    return true;
  }

  return false;
}

function readGitFilePointer(gitFilePath) {
  try {
    const content = readFileSync(gitFilePath, "utf8");
    const match = content.match(/gitdir:\s*(.+)/i);
    return match ? match[1].trim() : "";
  } catch {
    return "";
  }
}

function resolveMainRepoFromGitDir(gitDir) {
  const cleanGitDir = stripExtendedPathPrefix(gitDir);
  if (!cleanGitDir) return "";

  const commonDirFile = path.join(cleanGitDir, "commondir");
  if (existsSync(commonDirFile)) {
    try {
      const rel = readFileSync(commonDirFile, "utf8").trim();
      if (rel) {
        const commonAbs = path.resolve(cleanGitDir, rel);
        if (path.basename(commonAbs).toLowerCase() === ".git") {
          return path.dirname(commonAbs);
        }
      }
    } catch {}
  }

  const fwd = cleanGitDir.replaceAll("\\", "/");
  const wtMatch = fwd.match(/^(.+)\/\.git\/worktrees\/[^/]+\/?$/i);
  if (wtMatch) {
    return path.resolve(wtMatch[1]);
  }
  return "";
}

const CANONICAL_CACHE = new Map();

export function clearCanonicalProjectCache() {
  CANONICAL_CACHE.clear();
}

export function resolveCanonicalGitProject(rawDirPath) {
  const cleaned = stripExtendedPathPrefix(rawDirPath);
  if (!cleaned) {
    return {
      canonicalPath: "",
      canonicalKey: "",
      canonicalName: "",
      isWorktree: false,
      worktreeName: "",
      worktreePath: "",
      isGitRepo: false,
    };
  }

  const cacheKey = PLATFORM === "win32" ? cleaned.toLowerCase() : cleaned;
  const cached = CANONICAL_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < 30_000) {
    return cached.value;
  }

  let abs = "";
  try {
    abs = existsSync(cleaned) ? realpathSync.native?.(cleaned) || realpathSync(cleaned) : path.resolve(cleaned);
    abs = stripExtendedPathPrefix(abs);
  } catch {
    abs = path.resolve(cleaned);
  }

  let result = null;

  // 1. Live filesystem check: inspect .git file/directory walking upward up to 6 levels
  if (existsSync(abs)) {
    let probe = abs;
    for (let depth = 0; depth < 6; depth += 1) {
      const dotGit = path.join(probe, ".git");
      if (existsSync(dotGit)) {
        try {
          const st = statSync(dotGit);
          if (st.isFile()) {
            const ptr = readGitFilePointer(dotGit);
            if (ptr) {
              const gitDir = path.resolve(probe, ptr);
              const mainRepo = resolveMainRepoFromGitDir(gitDir);
              if (mainRepo) {
                const resolvedMain = existsSync(mainRepo)
                  ? stripExtendedPathPrefix(realpathSync.native?.(mainRepo) || realpathSync(mainRepo))
                  : mainRepo;
                if (normalizeCanonicalKey(resolvedMain) !== normalizeCanonicalKey(probe)) {
                  result = {
                    canonicalPath: resolvedMain,
                    canonicalKey: normalizeCanonicalKey(resolvedMain),
                    canonicalName: path.basename(resolvedMain) || resolvedMain,
                    isWorktree: true,
                    worktreeName: path.basename(probe),
                    worktreePath: probe,
                    isGitRepo: true,
                  };
                  break;
                }
              }
            }
          } else if (st.isDirectory()) {
            const subRel = depth > 0 ? path.relative(probe, abs).replaceAll("\\", "/") : "";
            const repoBase = path.basename(probe);
            const dotWtMatch = subRel ? subRel.match(/^\.worktrees\/([^/]+)/i) : null;
            const forkSubMatch =
              !dotWtMatch && subRel
                ? subRel.match(new RegExp(`^${repoBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-fork-(\\d{8}-\\d{4}-[0-9a-f]+)(?:/|$)`, "i"))
                : null;
            const isWtSub = Boolean(dotWtMatch || forkSubMatch);
            const wtLabel = dotWtMatch
              ? dotWtMatch[1]
              : forkSubMatch
              ? `fork-${forkSubMatch[1].slice(0, 13)}`
              : "";
            result = {
              canonicalPath: probe,
              canonicalKey: normalizeCanonicalKey(probe),
              canonicalName: repoBase || probe,
              isWorktree: isWtSub,
              worktreeName: wtLabel,
              worktreePath: abs,
              isGitRepo: true,
            };
            break;
          }
        } catch {}
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  // 2. Path pattern fallbacks for deleted/historical worktrees or fork folders
  if (!result) {
    const fwd = abs.replaceAll("\\", "/").replace(/\/+$/, "");

    // Pattern A: <repo>/.worktrees/<wtName>(/...)
    const dotWt = fwd.match(/^(.+)\/\.worktrees\/([^/]+)(?:\/.*)?$/i);
    if (dotWt) {
      const mainPath = path.resolve(dotWt[1]);
      result = {
        canonicalPath: mainPath,
        canonicalKey: normalizeCanonicalKey(mainPath),
        canonicalName: path.basename(mainPath) || mainPath,
        isWorktree: true,
        worktreeName: dotWt[2],
        worktreePath: abs,
        isGitRepo: existsSync(path.join(mainPath, ".git")),
      };
    }

    // Pattern B: <parent>/<repoName>/<repoName>-fork-YYYYMMDD-HHMM-<hex>
    if (!result) {
      const forkMatch = fwd.match(/^(.+)\/([^/]+)\/\2-fork-(\d{8}-\d{4}-[0-9a-f]+)$/i);
      if (forkMatch) {
        const mainPath = path.resolve(`${forkMatch[1]}/${forkMatch[2]}`);
        result = {
          canonicalPath: mainPath,
          canonicalKey: normalizeCanonicalKey(mainPath),
          canonicalName: forkMatch[2],
          isWorktree: true,
          worktreeName: `fork-${forkMatch[3].slice(0, 13)}`,
          worktreePath: abs,
          isGitRepo: existsSync(path.join(mainPath, ".git")),
        };
      }
    }

    // Pattern C: sibling deleted worktree directory like <parent>/<repo>-wt-<topic> or <parent>/<repo>-cli-wt
    if (!result) {
      const parentDir = path.dirname(abs);
      const base = path.basename(abs);
      const siblingMatch = base.match(/^(.+?)-(?:(cli|process)-wt|wt-(.+))$/i);
      if (siblingMatch) {
        const candidateMain = path.join(parentDir, siblingMatch[1]);
        if (existsSync(path.join(candidateMain, ".git"))) {
          const resolvedMain = stripExtendedPathPrefix(realpathSync.native?.(candidateMain) || realpathSync(candidateMain));
          result = {
            canonicalPath: resolvedMain,
            canonicalKey: normalizeCanonicalKey(resolvedMain),
            canonicalName: path.basename(resolvedMain) || resolvedMain,
            isWorktree: true,
            worktreeName: siblingMatch[3] || `${siblingMatch[2]}-wt`,
            worktreePath: abs,
            isGitRepo: true,
          };
        }
      }
    }
  }

  if (!result) {
    result = {
      canonicalPath: abs,
      canonicalKey: normalizeCanonicalKey(abs),
      canonicalName: path.basename(abs) || abs,
      isWorktree: false,
      worktreeName: "",
      worktreePath: "",
      isGitRepo: false,
    };
  }

  if (CANONICAL_CACHE.size > 1500) CANONICAL_CACHE.clear();
  CANONICAL_CACHE.set(cacheKey, { at: Date.now(), value: result });
  return result;
}

export function resolveSessionProjectMeta(rawCwd, knownProjectsByKey = null) {
  const cleaned = stripExtendedPathPrefix(rawCwd);
  if (!cleaned || isDriveOrFilesystemRoot(cleaned)) {
    return {
      projectKey: "",
      projectPath: "",
      projectName: "",
      isWorktree: false,
      worktreeName: "",
      isNoise: true,
    };
  }

  const canon = resolveCanonicalGitProject(cleaned);
  if (canon.canonicalKey && knownProjectsByKey?.has(canon.canonicalKey)) {
    const p = knownProjectsByKey.get(canon.canonicalKey);
    return {
      projectKey: canon.canonicalKey,
      projectPath: p.path || canon.canonicalPath,
      projectName: p.name || canon.canonicalName,
      isWorktree: canon.isWorktree,
      worktreeName: canon.worktreeName,
      isNoise: false,
    };
  }

  // Check if cwd is nested inside a known canonical project root
  if (knownProjectsByKey && knownProjectsByKey.size > 0 && canon.canonicalKey) {
    let best = null;
    for (const [k, proj] of knownProjectsByKey.entries()) {
      if (!k || k === "/" || /^[a-z]:$/i.test(k)) continue;
      if (canon.canonicalKey === k || canon.canonicalKey.startsWith(`${k}/`)) {
        if (!best || k.length > best.key.length) {
          best = { key: k, proj };
        }
      }
    }
    if (best) {
      const subRel = canon.canonicalKey.length > best.key.length ? canon.canonicalKey.slice(best.key.length + 1) : "";
      const wtLabel = canon.worktreeName || (subRel && !subRel.includes("/") ? subRel : "");
      return {
        projectKey: best.key,
        projectPath: best.proj.path || canon.canonicalPath,
        projectName: best.proj.name || path.basename(best.proj.path || ""),
        isWorktree: Boolean(canon.isWorktree),
        worktreeName: canon.isWorktree ? canon.worktreeName : wtLabel,
        isNoise: false,
      };
    }
  }

  const noise = isNoiseProjectPath(canon.canonicalPath, { isGitRepo: canon.isGitRepo });
  if (noise) {
    return {
      projectKey: "",
      projectPath: "",
      projectName: "",
      isWorktree: false,
      worktreeName: "",
      isNoise: true,
    };
  }

  return {
    projectKey: canon.canonicalKey,
    projectPath: canon.canonicalPath,
    projectName: canon.canonicalName,
    isWorktree: canon.isWorktree,
    worktreeName: canon.worktreeName,
    isNoise: false,
  };
}

let codexProjectsCache = null;

export function readCodexSqliteProjects(homeDir = os.homedir()) {
  const dbPath = path.join(homeDir, ".codex", "state_5.sqlite");
  if (!existsSync(dbPath)) return [];
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return [];

  let sig = "";
  try {
    const st = statSync(dbPath);
    const walPath = `${dbPath}-wal`;
    const walMtime = existsSync(walPath) ? statSync(walPath).mtimeMs : 0;
    sig = `${dbPath}|${st.mtimeMs}|${st.size}|${walMtime}`;
  } catch {
    return [];
  }

  if (codexProjectsCache && codexProjectsCache.sig === sig) {
    return codexProjectsCache.entries;
  }

  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const hasTables = db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name IN ('projects', 'project_roots')")
      .get();
    if (!hasTables || Number(hasTables.c) < 2) return [];

    const rows = db
      .prepare(
        "SELECT p.name, p.updated_at_ms, p.created_at_ms, pr.path FROM projects p JOIN project_roots pr ON p.id = pr.project_id ORDER BY p.position ASC, pr.position ASC"
      )
      .all();

    const entries = [];
    for (const r of rows) {
      const p = stripExtendedPathPrefix(r.path);
      if (!p) continue;
      entries.push({
        path: p,
        name: String(r.name || "").trim(),
        updatedAtMs: Number(r.updated_at_ms || r.created_at_ms || 0),
        isSession: false,
      });
    }
    codexProjectsCache = { sig, entries };
    return entries;
  } catch {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}
