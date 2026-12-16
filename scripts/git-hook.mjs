import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DOC_ACK_ENV_VAR = "LOCALMCP_DOC_ACK";
export const PRE_PUSH_STAMP_PREFIX = ".prepush-verified-";
export const PRE_PUSH_STAMP_TTL_MS = 24 * 60 * 60 * 1000;
export const MERGE_MASTER_FILE = ".merge-master.json";
export const MERGE_QUEUE_FILE = ".merge-queue.json";
export const SKIP_MERGE_NOTIFY_ENV = "LOCALMCP_SKIP_MERGE_NOTIFY";
const ZERO_SHA = "0".repeat(40);
const HOOK_NAMES = Object.freeze(["pre-commit", "commit-msg", "pre-push", "post-commit"]);
const GIT_HOOK_REPO_ENV_RE =
  /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|SUPER_PREFIX|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|QUARANTINE_PATH|IMPLICIT_WORK_TREE)$/i;

function buildSanitizedChildEnv(env = process.env) {
  const cleanEnv = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (GIT_HOOK_REPO_ENV_RE.test(k)) continue;
    if (k === "LOCAL_MCP_BUNDLED_APP_DIR" || k === "LOCAL_MCP_HOT_OVERRIDE_ACTIVE") continue;
    cleanEnv[k] = v;
  }
  return cleanEnv;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEADER_RE = /^(feat|fix|refactor|docs|style|test|chore)\(([a-z0-9][a-z0-9._-]*)\): (.+)$/;
const TOKEN_LINE_RE = /`LOCALMCP_DOC_ACK`\s*(?:包含|includes)\s*`([a-z0-9][a-z0-9_-]+)`/;

export const GOVERNANCE_DOMAINS = Object.freeze([
  {
    id: "A",
    key: "designUi",
    label: "视觉模数与三语界面",
    docPath: "docs/DESIGN.md",
    sectionHeading: "## 5.",
    sectionLabel: "docs/DESIGN.md 第 5 节",
    matches: (f) =>
      /^(src\/ui\/public\/|src\/ui\/copy\.js$|desktop\/renderer-src\/|src\/core\/(portal-page|auth-page)\.js$|docs\/DESIGN\.md$)/.test(
        f
      ),
  },
  {
    id: "B",
    key: "runtimeSync",
    label: "桌面主进程、全量更新与本机安装目录同步",
    docPath: "AGENTS.md",
    sectionHeading: "## 3.",
    sectionLabel: "AGENTS.md 第 3 节",
    matches: (f) =>
      /^(desktop\/[^/]+\.(?:cjs|ps1)$|src\/core\/updat(?:e|er)[^/]*\.(?:c|m)?js$)/.test(f),
  },
  {
    id: "C",
    key: "agentSetup",
    label: "极速安装、CLI 运维与外部 Agent 接入",
    docPath: "docs/AGENT_SETUP.md",
    sectionHeading: null,
    sectionLabel: "docs/AGENT_SETUP.md 末尾",
    matches: (f) =>
      /^(bin\/|scripts\/install[^/]*|docs\/AGENT_SETUP\.md$|src\/core\/(?:auth|context-discovery)\.js$)/.test(f),
  },
  {
    id: "D",
    key: "toolsAgentsDocs",
    label: "MCP 工具、多引擎智能体会话与三语文档同步",
    docPath: "AGENTS.md",
    sectionHeading: "## 5.",
    sectionLabel: "AGENTS.md 第 5 节",
    matches: (f) =>
      /^(src\/tools\/|src\/agents\/|src\/ui\/sessions\/|src\/ui\/ui-db\.js$|src\/core\/(?:mesh|remote-links)\.js$|README(?:\.[a-z0-9_-]+)?\.md$|docs\/(?:CLI|README)[^/]*\.md$|skills\/|AGENTS\.md$)/.test(
        f
      ),
  },
  {
    id: "E",
    key: "releaseGate",
    label: "打包白名单、版本直链与三段式原子发版",
    docPath: "AGENTS.md",
    sectionHeading: "## 6.",
    sectionLabel: "AGENTS.md 第 6 节",
    matches: (f) =>
      /^(desktop\/build\/|package\.json$|version\.json$|docs\/THIRD_PARTY_NOTICES\.md$|scripts\/(?:.*release.*|pack-npm\.js|sync-version\.js)$|\.github\/workflows\/)/.test(
        f
      ),
  },
]);

function ensureHookFilesExecutable(rootDir) {
  let chmodCount = 0;
  if (process.platform === "win32") return chmodCount;
  const hooksDir = path.join(rootDir, ".githooks");
  for (const name of HOOK_NAMES) {
    const filePath = path.join(hooksDir, name);
    if (!existsSync(filePath)) continue;
    try {
      const mode = statSync(filePath).mode & 0o777;
      if ((mode & 0o111) !== 0o111) {
        chmodSync(filePath, mode | 0o755);
        chmodCount += 1;
      }
    } catch {}
  }
  return chmodCount;
}

/**
 * Configure git core.hooksPath to .githooks idempotently when running inside a git checkout.
 */
export function ensureGitHooksConfigured(rootDir = REPO_ROOT) {
  if (!existsSync(path.join(rootDir, ".git")) || !existsSync(path.join(rootDir, ".githooks"))) {
    return { configured: false, reason: "missing_git_or_hooks" };
  }
  const chmodCount = ensureHookFilesExecutable(rootDir);
  try {
    const current = execFileSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: rootDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (current === ".githooks") {
      return { configured: true, already: true, chmodCount };
    }
  } catch {}
  try {
    execFileSync("git", ["config", "core.hooksPath", ".githooks"], {
      cwd: rootDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { configured: true, already: false, chmodCount };
  } catch (err) {
    return { configured: false, error: err?.message || String(err), chmodCount };
  }
}

/**
 * Classify changed repository paths into the 5 governance domains.
 */
export function classifyChangedDomains(files = []) {
  const list = (Array.isArray(files) ? files : [])
    .map((f) => String(f || "").replace(/\\/g, "/").trim())
    .filter(Boolean);
  const matchedDomains = GOVERNANCE_DOMAINS.filter((d) => list.some((f) => d.matches(f)));
  const domains = Object.fromEntries(GOVERNANCE_DOMAINS.map((d) => [d.key, matchedDomains.includes(d)]));
  return { files: list, domains, matchedDomains };
}

function sliceMarkdownSection(markdown, sectionHeading) {
  const text = String(markdown || "");
  if (!sectionHeading) return text;
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let capturing = false;
  const out = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    if (!inFence && /^##\s+/.test(line)) {
      if (!capturing && line.startsWith(sectionHeading)) {
        capturing = true;
      } else if (capturing) {
        break;
      }
    }
    if (capturing) out.push(line);
  }
  return out.join("\n");
}

/**
 * Dynamically extract a governance section's reading confirmation token from the target markdown document.
 */
export function extractDomainDocAckToken(domain, { rootDir = REPO_ROOT, readContent = null } = {}) {
  if (!domain?.docPath) return "";
  let raw = "";
  if (typeof readContent === "function") {
    raw = String(readContent(domain.docPath) || "");
  } else {
    const full = path.join(rootDir, domain.docPath);
    if (!existsSync(full)) return "";
    raw = readFileSync(full, "utf8");
  }
  if (!raw) return "";
  const sectionText = sliceMarkdownSection(raw, domain.sectionHeading);
  const m = sectionText.match(TOKEN_LINE_RE);
  return m ? m[1].trim() : "";
}

export function parseDocAckTokens(raw) {
  return new Set(
    String(raw || "")
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function readRegisteredServerRoutes(rootDir) {
  const serverPath = path.join(rootDir, "src", "server.js");
  if (!existsSync(serverPath)) return new Set();
  const src = readFileSync(serverPath, "utf8");
  const routes = new Set();
  for (const m of src.matchAll(/["'`](\/(?:[a-z0-9_-]+(?:\/[a-z0-9_-]+)*))["'`]/gi)) {
    routes.add(m[1]);
  }
  return routes;
}

/**
 * Produce non-blocking [SOFT-CHECK] advisory hints for all 5 governance domains without forbidding valid evolution terms.
 */
export function collectSoftWarnings({ rootDir = REPO_ROOT, files = [], readContent = null } = {}) {
  const { files: cleanFiles, domains, matchedDomains } = classifyChangedDomains(files);
  const warnings = [];
  const readText =
    typeof readContent === "function"
      ? readContent
      : (rel) => {
          const full = path.join(rootDir, rel);
          return existsSync(full) ? readFileSync(full, "utf8") : "";
        };

  if (domains.designUi) {
    warnings.push(
      "[SOFT-CHECK] [域 A] 检测到桌面界面/工作台/三语文案改动，请核对 docs/DESIGN.md 模数栅格（U=64px、>=13px、<=3px）并运行 `node --test scripts/ui-layout-gate.test.js`。"
    );
  }
  if (domains.runtimeSync) {
    warnings.push(
      "[SOFT-CHECK] [域 B] 检测到 desktop/*.cjs、desktop/*.ps1 或更新模块改动，请按 AGENTS.md 第 3 节同步本机安装版 resources/app 并完成平滑重启或 reload 验证。"
    );
  }
  if (domains.agentSetup) {
    warnings.push(
      "[SOFT-CHECK] [域 C] 检测到安装脚本、CLI 入口或鉴权接入改动，请按 docs/AGENT_SETUP.md 核对原子写入 desktop-settings.json 热同步与密钥脱敏边界。"
    );
  }
  if (domains.toolsAgentsDocs) {
    const hints = [];
    if (cleanFiles.some((f) => /^src\/tools\//.test(f))) {
      hints.push("Schema additionalProperties: false / <=140 字符短句描述 / <15800B 体积上限");
    }
    if (cleanFiles.some((f) => /^(src\/agents\/|src\/ui\/sessions\/|src\/ui\/ui-db\.js$)/.test(f))) {
      hints.push("多引擎会话隔离、历史任务越界防护及 Windows 下 SQLite 句柄释放防 EBUSY");
    }
    if (cleanFiles.some((f) => /^(README|docs\/(?:CLI|README)|skills\/)/.test(f))) {
      hints.push("三语 README / CLI 与服务端当前工具路由一致性");
    }
    warnings.push(
      `[SOFT-CHECK] [域 D] 检测到 MCP 工具/智能体会话/文档改动，请对照 AGENTS.md 第 5 节核对：${hints.join("；") || "规范一致性"}。`
    );

    const routes = readRegisteredServerRoutes(rootDir);
    for (const rel of cleanFiles) {
      if (!/\.(md|mdx)$/i.test(rel)) continue;
      const body = String(readText(rel) || "");
      const masked = body.replace(/src\/ui\b|\/api\/ui\b|ui-[a-z0-9_-]+/g, "LEGIT_REF");
      const docRoutes = Array.from(
        masked.matchAll(/(?<![A-Za-z0-9_.-])(\/(?:ui|remote\/chat|mcp|health))(?![A-Za-z0-9_-])/g),
        (m) => m[1]
      );
      for (const route of new Set(docRoutes)) {
        if (routes.size > 0 && !routes.has(route) && !route.startsWith("/remote/chat")) {
          warnings.push(
            `[SOFT-CHECK] [域 D] ${rel} 提及路由 "${route}"，当前 src/server.js 未见同名注册路由；若是有意说明或新增请确认与服务端对齐。`
          );
        }
      }
      if (/\(M\d+[–-]\s*M\d+\)/.test(body)) {
        warnings.push(
          `[SOFT-CHECK] [域 D] ${rel} 出现硬件代数括号枚举（如 (M1–M4)），建议对照 AGENTS.md 第 5 节核对三语文档精简一致性。`
        );
      }
    }
  }
  if (domains.releaseGate) {
    const pkgHint = cleanFiles.includes("package.json")
      ? "检测到 package.json 改动，请额外核对 docs/THIRD_PARTY_NOTICES.md 与 9 个纯 JS/WASM 运行时依赖精简白名单；"
      : "";
    warnings.push(
      `[SOFT-CHECK] [域 E] ${pkgHint}请按 AGENTS.md 第 6 节核对双端 desktop/*.cjs 打包白名单、version:sync 直链同步与三段式发版门禁。`
    );
  }

  return {
    domains,
    matchedDomains,
    requiredDocs: matchedDomains.map((d) => ({
      id: d.id,
      doc: d.sectionLabel,
      docPath: d.docPath,
      reason: d.label,
    })),
    warnings,
  };
}

function getStagedFiles(rootDir = REPO_ROOT) {
  try {
    const out = execFileSync(
      "git",
      ["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "--diff-filter=ACMR"],
      { cwd: rootDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export function getWorkingTreeChangedFiles(rootDir = REPO_ROOT) {
  try {
    const out = execFileSync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain"],
      { cwd: rootDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    return out
      .split(/\r?\n/)
      .map((line) => {
        if (!line || line.length < 4) return "";
        const raw = line.slice(3).trim();
        const arrow = raw.indexOf(" -> ");
        return arrow >= 0 ? raw.slice(arrow + 4).trim() : raw;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Evaluate multi-domain pre-commit doc-read canary gate without exposing any expected token in errors or source.
 */
export function checkPreCommitGate({
  rootDir = REPO_ROOT,
  env = process.env,
  stagedFiles = null,
  readContent = null,
} = {}) {
  const files = Array.isArray(stagedFiles) ? stagedFiles : getStagedFiles(rootDir);
  const { domains, matchedDomains, requiredDocs, warnings } = collectSoftWarnings({
    rootDir,
    files,
    readContent,
  });
  if (matchedDomains.length === 0) {
    return { ok: true, domains, matchedDomains, missingDomains: [], requiredDocs, warnings };
  }

  const provided = parseDocAckTokens(env?.[DOC_ACK_ENV_VAR]);
  const missingDomains = [];
  for (const domain of matchedDomains) {
    const expected = extractDomainDocAckToken(domain, { rootDir, readContent });
    if (!expected || !provided.has(expected)) {
      missingDomains.push({
        id: domain.id,
        label: domain.label,
        docPath: domain.docPath,
        sectionLabel: domain.sectionLabel,
        tokenConfigured: Boolean(expected),
      });
    }
  }

  if (missingDomains.length === 0) {
    return { ok: true, acked: true, domains, matchedDomains, missingDomains: [], requiredDocs, warnings };
  }

  const missingLines = missingDomains.map(
    (d) =>
      `  - [域 ${d.id} · ${d.label}] 缺少阅读确认，请前往 ${d.sectionLabel} 末尾阅读规范并获取确认口令`
  );
  return {
    ok: false,
    acked: false,
    domains,
    matchedDomains,
    missingDomains,
    requiredDocs,
    warnings,
    message: [
      "[软校验] 本次提交命中以下治理域，尚缺对应规范章节的阅读确认：",
      ...missingLines,
      "请在完成自检并读取上述章节末尾口令后，通过环境变量 LOCALMCP_DOC_ACK 传入（多域用英文逗号分隔）即可放行提交，不限制具体路由或词汇。",
    ].join("\n"),
  };
}

/**
 * Validate commit message conformance to the Chinese 3-part Commit specification in AGENTS.md Section 5.
 */
export function validateCommitMessageText(rawText) {
  const cleanedLines = String(rawText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("#"));
  while (cleanedLines.length > 0 && cleanedLines[0].trim() === "") cleanedLines.shift();
  while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1].trim() === "") cleanedLines.pop();

  if (cleanedLines.length === 0) {
    return { ok: false, reason: "Commit message 不能为空。", hint: "请阅读 AGENTS.md 第 5 节后按中文三段式规范填写。" };
  }
  const header = cleanedLines[0].trim();
  if (/^(Merge |Revert |fixup! |squash! )/.test(header)) {
    return { ok: true, bypassed: true };
  }
  const m = header.match(HEADER_RE);
  if (!m) {
    return {
      ok: false,
      reason: `首行 Header 格式不符: "${header}"。要求 <type>(<scope>): <50字内中文摘要且末尾不加句号>。`,
      hint: "请阅读 AGENTS.md 第 5 节「Git 与中文完备 Commit 规范」。",
    };
  }
  const subject = m[3].trim();
  if (/[.。]$/.test(subject)) {
    return {
      ok: false,
      reason: `首行摘要末尾请保持简洁无句号: "${subject}"`,
      hint: "请阅读 AGENTS.md 第 5 节「Git 与中文完备 Commit 规范」。",
    };
  }
  if (subject.length > 50) {
    return {
      ok: false,
      reason: `首行摘要长度 ${subject.length} 超过 50 字符限制。`,
      hint: "请精简 Header 并在空一行后的 Body 正文展开细节。",
    };
  }
  if (!/[\u4e00-\u9fff]/.test(subject)) {
    return {
      ok: false,
      reason: `首行摘要请使用简洁中文核心变更描述: "${subject}"`,
      hint: "请阅读 AGENTS.md 第 5 节「Git 与中文完备 Commit 规范」。",
    };
  }
  if (cleanedLines.length < 3 || cleanedLines[1].trim() !== "") {
    return {
      ok: false,
      reason: "Header 后请空一行并附带 Body 正文说明背景原因、核心做法与验证结果。",
      hint: "请使用 `git commit -F <utf8-msg-file>` 编写中文三段式提交说明。",
    };
  }
  const hasBodyContent = cleanedLines.slice(2).some((line) => line.trim().length > 0);
  if (!hasBodyContent) {
    return {
      ok: false,
      reason: "Body 正文不能为空。",
      hint: "请阅读 AGENTS.md 第 5 节补齐变更说明与验证结果。",
    };
  }
  return { ok: true };
}

function gitOutput(rootDir, args) {
  try {
    return execFileSync("git", args, {
      cwd: rootDir,
      env: buildSanitizedChildEnv(process.env),
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}

export function resolveGitCommonDir(rootDir = REPO_ROOT) {
  const raw = gitOutput(rootDir, ["rev-parse", "--git-common-dir"]);
  if (!raw) return "";
  return path.isAbsolute(raw) ? raw : path.resolve(rootDir, raw);
}

export function resolveGitTreeSha(rootDir = REPO_ROOT, rev = "HEAD") {
  const sha = gitOutput(rootDir, ["rev-parse", `${rev}^{tree}`]);
  return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : "";
}

export function parsePrePushStdin(rawStdin = "") {
  const lines = String(rawStdin || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const refs = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    refs.push({
      localRef,
      localSha,
      remoteRef,
      remoteSha,
      isDelete: /^0{40}$/.test(localSha) || localRef === "(delete)",
    });
  }
  return refs;
}

export function getTrackedDirtyFiles(rootDir = REPO_ROOT) {
  const out = gitOutput(rootDir, ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=no"]);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((line) => {
      if (!line || line.length < 4) return "";
      const raw = line.slice(3).trim();
      const arrow = raw.indexOf(" -> ");
      return (arrow >= 0 ? raw.slice(arrow + 4).trim() : raw).replace(/\\/g, "/");
    })
    .filter(Boolean);
}

export function isWorkingTreeClean(rootDir = REPO_ROOT) {
  const out = gitOutput(rootDir, ["-c", "core.quotepath=false", "status", "--porcelain"]);
  return out.length === 0;
}

function compareDepMap(label, pkgDeps, lockDeps, issues) {
  const a = pkgDeps && typeof pkgDeps === "object" ? pkgDeps : {};
  const b = lockDeps && typeof lockDeps === "object" ? lockDeps : {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of Array.from(keys).sort()) {
    if (!(key in b)) {
      issues.push(`${label}.${key} (${a[key]}) 存在于 package.json，但 package-lock.json 缺失`);
    } else if (!(key in a)) {
      issues.push(`${label}.${key} (${b[key]}) 残留于 package-lock.json，但 package.json 已移除`);
    } else if (String(a[key]) !== String(b[key])) {
      issues.push(`${label}.${key} 版本不一致: package.json=${a[key]} vs package-lock.json=${b[key]}`);
    }
  }
}

export function checkPackageLockConsistency(rootDir = REPO_ROOT) {
  const pkgPath = path.join(rootDir, "package.json");
  const lockPath = path.join(rootDir, "package-lock.json");
  if (!existsSync(pkgPath) || !existsSync(lockPath)) {
    return { ok: true, skipped: true, issues: [] };
  }
  let pkg;
  let lock;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    return { ok: false, issues: [`package.json 解析失败: ${err?.message || err}`] };
  }
  try {
    lock = JSON.parse(readFileSync(lockPath, "utf8"));
  } catch (err) {
    return { ok: false, issues: [`package-lock.json 解析失败: ${err?.message || err}`] };
  }
  const issues = [];
  const rootLock = lock.packages?.[""];
  if (rootLock && typeof rootLock === "object") {
    compareDepMap("dependencies", pkg.dependencies, rootLock.dependencies, issues);
    compareDepMap("devDependencies", pkg.devDependencies, rootLock.devDependencies, issues);
    compareDepMap("optionalDependencies", pkg.optionalDependencies, rootLock.optionalDependencies, issues);
    compareDepMap("peerDependencies", pkg.peerDependencies, rootLock.peerDependencies, issues);
  }
  return { ok: issues.length === 0, issues };
}

export function getPrePushStampPath(gitCommonDir, treeSha) {
  if (!gitCommonDir || !/^[0-9a-f]{40}$/i.test(String(treeSha || ""))) return "";
  return path.join(gitCommonDir, `${PRE_PUSH_STAMP_PREFIX}${String(treeSha).toLowerCase()}`);
}

export function readValidPrePushStamp({
  gitCommonDir,
  treeSha,
  ttlMs = PRE_PUSH_STAMP_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  const stampPath = getPrePushStampPath(gitCommonDir, treeSha);
  if (!stampPath || !existsSync(stampPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(stampPath, "utf8"));
    if (parsed?.version !== 1 || parsed?.treeSha !== String(treeSha).toLowerCase()) return null;
    if (ttlMs > 0) {
      const ts = Date.parse(parsed.verifiedAt || "");
      if (!Number.isFinite(ts) || nowMs - ts > ttlMs) return null;
    }
    return { ...parsed, stampPath };
  } catch {
    return null;
  }
}

export function writePrePushStamp({
  gitCommonDir,
  treeSha,
  commitSha = "",
  nowMs = Date.now(),
  maxRetained = 8,
} = {}) {
  const stampPath = getPrePushStampPath(gitCommonDir, treeSha);
  if (!stampPath) return "";
  const payload = {
    version: 1,
    treeSha: String(treeSha).toLowerCase(),
    commitSha: String(commitSha || "").toLowerCase(),
    verifiedAt: new Date(nowMs).toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
  };
  writeFileSync(stampPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  try {
    const existing = readdirSync(gitCommonDir)
      .filter((name) => name.startsWith(PRE_PUSH_STAMP_PREFIX))
      .map((name) => {
        const full = path.join(gitCommonDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {}
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of existing.slice(maxRetained)) {
      try {
        unlinkSync(stale.full);
      } catch {}
    }
  } catch {}
  return stampPath;
}

function getChangedFilesInPushRange(rootDir, refs) {
  const files = new Set();
  const nonDeletes = refs.filter((r) => !r.isDelete && r.localSha);
  const targets = nonDeletes.length > 0 ? nonDeletes : [{ localSha: "HEAD", remoteSha: ZERO_SHA }];
  for (const ref of targets) {
    let diffOut = "";
    const hasRemote =
      ref.remoteSha &&
      !/^0{40}$/.test(ref.remoteSha) &&
      Boolean(gitOutput(rootDir, ["cat-file", "-e", `${ref.remoteSha}^{commit}`]) || gitOutput(rootDir, ["rev-parse", "--verify", `${ref.remoteSha}^{commit}`]));
    if (hasRemote) {
      diffOut = gitOutput(rootDir, ["-c", "core.quotepath=false", "diff", "--name-only", `${ref.remoteSha}..${ref.localSha}`]);
    } else if (gitOutput(rootDir, ["rev-parse", "--verify", "origin/main^{commit}"])) {
      diffOut = gitOutput(rootDir, ["-c", "core.quotepath=false", "diff", "--name-only", `origin/main..${ref.localSha}`]);
    } else {
      diffOut = gitOutput(rootDir, ["-c", "core.quotepath=false", "diff-tree", "--no-commit-id", "--name-only", "-r", ref.localSha]);
    }
    for (const line of diffOut.split(/\r?\n/)) {
      const clean = line.trim().replace(/\\/g, "/");
      if (clean) files.add(clean);
    }
  }
  return Array.from(files);
}

function runNpmScriptSync(rootDir, scriptName, { env = process.env, stdio = "inherit" } = {}) {
  if (!/^[a-zA-Z0-9:_-]+$/.test(scriptName)) {
    throw new Error(`Invalid npm script name: ${scriptName}`);
  }
  const cleanEnv = buildSanitizedChildEnv(env);
  if (process.platform === "win32") {
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `npm run ${scriptName}`], {
      cwd: rootDir,
      env: cleanEnv,
      stdio,
      windowsHide: true,
    });
  }
  return spawnSync("npm", ["run", scriptName], {
    cwd: rootDir,
    env: cleanEnv,
    stdio,
  });
}

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}

/**
 * Enforce local full pre-push quality gate across main repo & all git worktrees:
 * 1) Clean tracked workspace, build-artifact consistency & package-lock.json parity
 * 2) npm run check
 * 3) npm test (100% pass)
 * Caches a tree-SHA verification stamp in git common-dir so identical verified trees push instantaneously.
 */
export function checkPrePushGate({
  rootDir = REPO_ROOT,
  stdinText = "",
  env = process.env,
  stdio = "inherit",
  forceRun = false,
  stampTtlMs = PRE_PUSH_STAMP_TTL_MS,
  log = defaultLog,
} = {}) {
  const refs = parsePrePushStdin(stdinText);
  if (refs.length > 0 && refs.every((r) => r.isDelete)) {
    log("[pre-push] 仅删除远端引用，跳过本地全量测试门禁。");
    return { ok: true, skipped: true, reason: "delete_only" };
  }

  const pkgPath = path.join(rootDir, "package.json");
  if (!existsSync(pkgPath)) {
    log("[pre-push] 当前分支无 package.json（如资源孤儿分支），跳过 Node 测试门禁。");
    return { ok: true, skipped: true, reason: "no_package_json" };
  }

  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      step: "consistency",
      message: `[pre-push] 拦截推送：package.json 解析失败 (${err?.message || err})。`,
    };
  }

  const gitCommonDir = resolveGitCommonDir(rootDir);
  const headSha = gitOutput(rootDir, ["rev-parse", "HEAD"]);
  const headTreeSha = resolveGitTreeSha(rootDir, "HEAD");
  const cleanWorkingTree = isWorkingTreeClean(rootDir);
  const trackedDirty = getTrackedDirtyFiles(rootDir);
  const forceVerify = forceRun || String(env?.LOCALMCP_PREPUSH_FORCE || "").trim() === "1";

  const nonDeleteRefs = refs.filter((r) => !r.isDelete && r.localSha);
  const targetRefs = nonDeleteRefs.length > 0 ? nonDeleteRefs : [{ localRef: "HEAD", localSha: headSha, remoteRef: "", remoteSha: ZERO_SHA }];

  let touchesHeadTree = false;
  let allTargetsStamped = Boolean(gitCommonDir && headTreeSha && !forceVerify);
  for (const ref of targetRefs) {
    const targetTree = resolveGitTreeSha(rootDir, ref.localSha);
    if (!targetTree) {
      return {
        ok: false,
        step: "ref-check",
        message: `[pre-push] 拦截推送：无法解析待推送提交 ${ref.localRef} (${ref.localSha}) 的 tree SHA。`,
      };
    }
    const stamp = gitCommonDir ? readValidPrePushStamp({ gitCommonDir, treeSha: targetTree, ttlMs: stampTtlMs }) : null;
    if (targetTree === headTreeSha) {
      touchesHeadTree = true;
      if (!stamp || !cleanWorkingTree) {
        allTargetsStamped = false;
      }
    } else if (!stamp) {
      return {
        ok: false,
        step: "ref-mismatch",
        message: [
          `[pre-push] 拦截推送：待推送引用 ${ref.localRef} (${ref.localSha.slice(0, 10)}) 与当前检出 HEAD 代码树不一致，且缺少本地校验印章。`,
          "请先检出该分支或合并后再推送，确保本地门禁验证的是本次实际推送的代码树。",
        ].join("\n"),
      };
    }
  }

  if (allTargetsStamped && (!touchesHeadTree || cleanWorkingTree)) {
    const shortTree = headTreeSha.slice(0, 12);
    log(`[pre-push] 命中代码树校验印章 (tree=${shortTree}，工作区干净)，直接放行推送。`);
    return {
      ok: true,
      cached: true,
      treeSha: headTreeSha,
      stampPath: getPrePushStampPath(gitCommonDir, headTreeSha),
    };
  }

  log(`[pre-push] 启动本地推送前硬门禁 (tree=${headTreeSha ? headTreeSha.slice(0, 12) : "unknown"})...`);

  // Step 1: Workspace cleanliness, frontend/desktop build consistency, and lockfile parity
  log("[pre-push] [1/3] 校验工作区状态、构建产物与 package-lock.json 依赖一致性...");
  if (trackedDirty.length > 0) {
    const buildDirty = trackedDirty.filter((f) =>
      /^(desktop\/renderer-src\/|desktop\/renderer-dist\/|desktop\/build\/|src\/ui\/public\/|src\/ui\/public-dist\/|src\/ui\/markdown-src\/|src\/ui\/copy\.js$|scripts\/build-(?:web-ui|ui-markdown)\.mjs$|package(?:-lock)?\.json$)/.test(
        f
      )
    );
    const listPreview = (buildDirty.length > 0 ? buildDirty : trackedDirty).slice(0, 10).map((f) => `  - ${f}`);
    return {
      ok: false,
      step: "consistency",
      message: [
        buildDirty.length > 0
          ? "[pre-push] 拦截推送：检测到前端/桌面构建源码、构建产物或依赖清单存在未提交脏差异："
          : "[pre-push] 拦截推送：检测到已跟踪文件存在未提交改动，无法保证测试结果与待推送提交一致：",
        ...listPreview,
        "请先完成构建并提交（或清理工作区）后再执行 git push。",
      ].join("\n"),
    };
  }

  const lockCheck = checkPackageLockConsistency(rootDir);
  if (!lockCheck.ok) {
    return {
      ok: false,
      step: "lockfile",
      message: [
        "[pre-push] 拦截推送：package.json 与 package-lock.json 依赖不一致（CI 执行 npm ci 将直接失败）：",
        ...lockCheck.issues.slice(0, 12).map((line) => `  - ${line}`),
        "请先运行 `npm install` 同步 package-lock.json 并提交后再推送。",
      ].join("\n"),
    };
  }

  const changedFiles = getChangedFilesInPushRange(rootDir, targetRefs);
  const desktopDistMissing =
    existsSync(path.join(rootDir, "desktop", "renderer-src")) &&
    !existsSync(path.join(rootDir, "desktop", "renderer-dist", "index.html"));
  const webDistMissing =
    existsSync(path.join(rootDir, "src", "ui", "public")) &&
    !existsSync(path.join(rootDir, "src", "ui", "public-dist", ".build-meta.json"));
  const needDesktopUiBuild =
    Boolean(pkg.scripts?.["desktop:ui"]) &&
    (desktopDistMissing ||
      changedFiles.some((f) => /^(desktop\/renderer-src\/|desktop\/build\/vite\.config\.mjs$|src\/ui\/copy\.js$)/.test(f)));
  const needWebUiBuild =
    Boolean(pkg.scripts?.["ui:web"]) &&
    (webDistMissing ||
      changedFiles.some((f) => /^(src\/ui\/public\/|src\/ui\/copy\.js$|scripts\/build-web-ui\.mjs$)/.test(f)));
  const needMarkdownBuild =
    Boolean(pkg.scripts?.["ui:markdown"]) &&
    changedFiles.some((f) => /^(src\/ui\/markdown-src\/|scripts\/build-ui-markdown\.mjs$)/.test(f));

  for (const [shouldRun, scriptName] of [
    [needMarkdownBuild, "ui:markdown"],
    [needDesktopUiBuild, "desktop:ui"],
    [needWebUiBuild, "ui:web"],
  ]) {
    if (!shouldRun) continue;
    log(`[pre-push] [1/3] 检测到前端/桌面源码变更，执行构建核验: npm run ${scriptName}`);
    const buildRes = runNpmScriptSync(rootDir, scriptName, { env, stdio });
    if (buildRes.status !== 0) {
      return {
        ok: false,
        step: "build",
        exitCode: buildRes.status ?? 1,
        message: `[pre-push] 拦截推送：构建校验 \`npm run ${scriptName}\` 失败（退出码 ${buildRes.status ?? 1}），请修复构建错误后再推送。`,
      };
    }
  }

  const dirtyAfterBuild = getTrackedDirtyFiles(rootDir);
  if (dirtyAfterBuild.length > 0) {
    return {
      ok: false,
      step: "build-dirty",
      message: [
        "[pre-push] 拦截推送：构建完成后检测到以下已跟踪构建产物产生未提交差异：",
        ...dirtyAfterBuild.slice(0, 10).map((f) => `  - ${f}`),
        "请将最新构建产物提交后再执行 git push。",
      ].join("\n"),
    };
  }

  // Step 2: npm run check
  if (pkg.scripts?.check) {
    log("[pre-push] [2/3] 执行全仓静态与规范门禁: npm run check");
    const checkRes = runNpmScriptSync(rootDir, "check", { env, stdio });
    if (checkRes.status !== 0) {
      return {
        ok: false,
        step: "check",
        exitCode: checkRes.status ?? 1,
        message: `[pre-push] 拦截推送：\`npm run check\` 未通过（退出码 ${checkRes.status ?? 1}），请先修复语法/规范/单测注册问题后再推送。`,
      };
    }
  }

  // Step 3: npm test
  if (pkg.scripts?.test) {
    log("[pre-push] [3/3] 执行本地全量自动化测试: npm test");
    const testRes = runNpmScriptSync(rootDir, "test", { env, stdio });
    if (testRes.status !== 0) {
      return {
        ok: false,
        step: "test",
        exitCode: testRes.status ?? 1,
        message: `[pre-push] 拦截推送：\`npm test\` 存在失败用例（退出码 ${testRes.status ?? 1}），严禁推送未通过全量测试的代码到远端！`,
      };
    }
  }

  let stampPath = "";
  if (gitCommonDir && headTreeSha && isWorkingTreeClean(rootDir)) {
    stampPath = writePrePushStamp({
      gitCommonDir,
      treeSha: headTreeSha,
      commitSha: headSha,
    });
    log(`[pre-push] 全量门禁 100% 通过，已写入本地树校验印章 (tree=${headTreeSha.slice(0, 12)})，放行推送。`);
  } else {
    log("[pre-push] 全量门禁 100% 通过（工作区含未跟踪文件，不写入缓存印章），放行推送。");
  }

  return {
    ok: true,
    cached: false,
    treeSha: headTreeSha,
    stampPath,
  };
}

/**
 * Lightweight post-commit hook: when `<git-common-dir>/.merge-master.json` is configured locally,
 * records the commit into `.merge-queue.json` and fires a detached async notice to the workspace Merge Master.
 */
export function runPostCommitMergeNotify({ rootDir = REPO_ROOT, env = process.env, spawnFn = spawn } = {}) {
  if (String(env?.[SKIP_MERGE_NOTIFY_ENV] || "") === "1") {
    return { queued: false, skipped: "env" };
  }
  const gitCommonDir = resolveGitCommonDir(rootDir);
  if (!gitCommonDir) {
    return { queued: false, skipped: "no_git_common_dir" };
  }
  const masterPath = path.join(gitCommonDir, MERGE_MASTER_FILE);
  if (!existsSync(masterPath)) {
    return { queued: false, skipped: "no_merge_master" };
  }
  let masterCfg = null;
  try {
    masterCfg = JSON.parse(readFileSync(masterPath, "utf8"));
  } catch {
    return { queued: false, skipped: "invalid_config" };
  }
  const conversationId = String(masterCfg?.conversationId || "").trim();
  const agentId = String(masterCfg?.agentId || "").trim();
  if (!conversationId && !agentId) {
    return { queued: false, skipped: "missing_target" };
  }
  const branch = gitOutput(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const sha = gitOutput(rootDir, ["rev-parse", "--short", "HEAD"]);
  const subject = gitOutput(rootDir, ["log", "-1", "--pretty=%s"]);
  const ignoreBranches = Array.isArray(masterCfg?.ignoreBranches) ? masterCfg.ignoreBranches : ["preview"];
  if (!branch || branch === "HEAD" || !sha || ignoreBranches.includes(branch)) {
    return { queued: false, skipped: "ignored_branch" };
  }
  if (masterCfg?.skipMergeSubjects !== false && /^chore\(merge\):/i.test(subject)) {
    return { queued: false, skipped: "merge_commit" };
  }
  const resolvedWorktree = path.resolve(rootDir);
  const queuePath = path.join(gitCommonDir, MERGE_QUEUE_FILE);
  let queue = [];
  if (existsSync(queuePath)) {
    try {
      const parsed = JSON.parse(readFileSync(queuePath, "utf8"));
      if (Array.isArray(parsed)) queue = parsed;
    } catch {}
  }
  const entry = {
    branch,
    sha,
    subject,
    worktree: resolvedWorktree,
    commonDir: gitCommonDir,
    committedAt: new Date().toISOString(),
    status: "queued",
  };
  queue = [...queue.filter((item) => item?.sha !== sha), entry].slice(-20);
  try {
    writeFileSync(queuePath, `${JSON.stringify(queue, null, 2)}\n`, "utf8");
  } catch {}

  const repoName = path.basename(path.dirname(gitCommonDir));
  const body = `[工作区合并入队] ${repoName} | 分支: ${branch} | 提交: ${sha} (${subject}) | Worktree: ${resolvedWorktree}`;
  const spawnOpts = {
    cwd: resolvedWorktree,
    env: buildSanitizedChildEnv(env),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  };
  let notified = false;
  try {
    const notifyScript = String(masterCfg?.notifyScript || "").trim();
    const meshScript = String(masterCfg?.meshScript || "").trim();
    if (conversationId && notifyScript && existsSync(notifyScript)) {
      const ps = process.platform === "win32" ? "powershell" : "pwsh";
      const child = spawnFn(
        ps,
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", notifyScript, "send", conversationId, body, "-Title", "Workspace Merge Queue"],
        spawnOpts
      );
      child?.unref?.();
      notified = true;
    } else if (agentId && meshScript && existsSync(meshScript)) {
      const child = spawnFn(
        process.execPath,
        [meshScript, "notify", agentId, body, "--title", "Workspace Merge Queue"],
        spawnOpts
      );
      child?.unref?.();
      notified = true;
    }
  } catch {}

  return { queued: true, branch, sha, subject, worktree: resolvedWorktree, queuePath, notified };
}

function readHookStdinText() {
  if (process.stdin.isTTY) return "";
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function runCli() {
  const mode = process.argv[2] || "";
  if (mode === "setup") {
    const res = ensureGitHooksConfigured(REPO_ROOT);
    if (!res.configured && res.error) {
      console.error(`[git-hook] setup warning: ${res.error}`);
    }
    return;
  }
  if (mode === "pre-commit") {
    const res = checkPreCommitGate({ rootDir: REPO_ROOT, env: process.env });
    for (const w of res.warnings) {
      console.warn(w);
    }
    if (!res.ok) {
      console.error(`\n${res.message}\n`);
      process.exit(1);
    }
    return;
  }
  if (mode === "commit-msg") {
    const msgFile = process.argv[3];
    if (!msgFile || !existsSync(msgFile)) {
      console.error("[commit-msg] Missing commit message file path.");
      process.exit(1);
    }
    const text = readFileSync(msgFile, "utf8");
    const res = validateCommitMessageText(text);
    if (!res.ok) {
      console.error(`\n[commit-msg] ${res.reason}`);
      console.error(`${res.hint}\n`);
      process.exit(1);
    }
    return;
  }
  if (mode === "pre-push") {
    const stdinText = readHookStdinText();
    const res = checkPrePushGate({
      rootDir: REPO_ROOT,
      stdinText,
      env: process.env,
      stdio: "inherit",
    });
    if (!res.ok) {
      console.error(`\n${res.message}\n`);
      process.exit(res.exitCode || 1);
    }
    return;
  }
  if (mode === "post-commit") {
    runPostCommitMergeNotify({ rootDir: REPO_ROOT, env: process.env });
    return;
  }
  console.error("Usage: node scripts/git-hook.mjs <setup|pre-commit|commit-msg|pre-push|post-commit>");
  process.exit(1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  runCli();
}
