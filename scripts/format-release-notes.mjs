import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function buildReleaseNotesMarkdown({
  tagName,
  repoUrl = "https://github.com/dlaq/local-mcp",
  versionMeta = {},
  checksumLines = [],
} = {}) {
  const cleanRepo = String(repoUrl || "https://github.com/dlaq/local-mcp")
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  const rawBase = cleanRepo.replace(/^https?:\/\/github\.com\//i, "https://raw.githubusercontent.com/");
  const tag = String(tagName || `v${versionMeta.version || "0.1.0"}`).trim();
  const ver = tag.replace(/^v/i, "");
  const dlBase = `${cleanRepo}/releases/download/${tag}`;

  const winMsiName = `LocalMCP-${ver}-win-x64.msi`;
  const macDmgName = `LocalMCP-${ver}-mac-arm64.dmg`;
  const winZipName = `LocalMCP-${ver}-win-x64-portable.zip`;
  const linuxDebName = `LocalMCP-${ver}-linux-amd64.deb`;
  const linuxAppImageName = `LocalMCP-${ver}-linux-x64.AppImage`;

  const zhNotes = Array.isArray(versionMeta?.notesI18n?.zh) && versionMeta.notesI18n.zh.length > 0
    ? versionMeta.notesI18n.zh
    : Array.isArray(versionMeta?.notes)
      ? versionMeta.notes
      : [];
  const enNotes = Array.isArray(versionMeta?.notesI18n?.en) && versionMeta.notesI18n.en.length > 0
    ? versionMeta.notesI18n.en
    : zhNotes;
  const jaNotes = Array.isArray(versionMeta?.notesI18n?.ja) && versionMeta.notesI18n.ja.length > 0
    ? versionMeta.notesI18n.ja
    : enNotes;

  const lines = [];

  // Top: Language-neutral direct downloads + platform install commands
  lines.push("| Platform | Download | Notes |");
  lines.push("| :--- | :--- | :--- |");
  lines.push(`| **Windows** | [**${winMsiName}**](${dlBase}/${winMsiName}) | Windows 10/11 (x64) |`);
  lines.push(`| **macOS** | [**${macDmgName}**](${dlBase}/${macDmgName}) | Apple Silicon (arm64) |`);
  lines.push(`| **Windows Portable** | [**${winZipName}**](${dlBase}/${winZipName}) | Portable ZIP |`);
  lines.push(`| **Ubuntu 24.04 / Debian (x64)** | [**${linuxDebName}**](${dlBase}/${linuxDebName}) | Recommended desktop installer |`);
  lines.push(`| **Linux AppImage (x64)** | [**${linuxAppImageName}**](${dlBase}/${linuxAppImageName}) | Portable desktop app |`);
  lines.push("");
  lines.push("**Linux (Ubuntu 24.04+)**");
  lines.push("```bash");
  lines.push(`curl -fsSL ${rawBase}/main/scripts/install.sh | bash`);
  lines.push("```");
  lines.push("");
  lines.push("**macOS**");
  lines.push("```bash");
  lines.push(`curl -fsSL ${rawBase}/main/scripts/install.sh | bash`);
  lines.push("```");
  lines.push("");
  lines.push("**Windows (PowerShell)**");
  lines.push("```powershell");
  lines.push(`irm ${rawBase}/main/scripts/install.ps1 | iex`);
  lines.push("```");
  lines.push("");

  // 1. English changelog
  lines.push("<details>");
  lines.push("<summary><b>English — Release Notes</b></summary>");
  lines.push("");
  for (const item of enNotes) {
    lines.push(`- ${String(item).trim()}`);
  }
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // 2. Simplified Chinese changelog
  lines.push("<details>");
  lines.push("<summary><b>简体中文 — 更新说明</b></summary>");
  lines.push("");
  for (const item of zhNotes) {
    lines.push(`- ${String(item).trim()}`);
  }
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // 3. Japanese changelog
  lines.push("<details>");
  lines.push("<summary><b>日本語 — 更新内容</b></summary>");
  lines.push("");
  for (const item of jaNotes) {
    lines.push(`- ${String(item).trim()}`);
  }
  lines.push("");
  lines.push("</details>");

  const cleanSums = (Array.isArray(checksumLines) ? checksumLines : [])
    .map((l) => String(l || "").trim())
    .filter(Boolean);
  if (cleanSums.length > 0) {
    lines.push("");
    lines.push("<details>");
    lines.push("<summary><b>SHA-256 Checksums</b></summary>");
    lines.push("");
    lines.push("```text");
    for (const s of cleanSums) {
      lines.push(s);
    }
    lines.push("```");
    lines.push("");
    lines.push("</details>");
  }

  return lines.join("\n") + "\n";
}

const COMMIT_TYPE_LABELS = {
  feat: { zh: "新增", en: "Feat", ja: "新機能" },
  fix: { zh: "修复", en: "Fix", ja: "修正" },
  perf: { zh: "性能", en: "Perf", ja: "高速化" },
  refactor: { zh: "重构", en: "Refactor", ja: "改善" },
  docs: { zh: "文档", en: "Docs", ja: "文書" },
  chore: { zh: "维护", en: "Chore", ja: "保守" },
  test: { zh: "测试", en: "Test", ja: "テスト" },
  style: { zh: "样式", en: "Style", ja: "UI" },
};

function cleanRepoUrl(repoUrl) {
  return String(repoUrl || "https://github.com/dlaq/local-mcp")
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

/**
 * Build rich trilingual preview changelog notes, summary, highlights, and markdown
 * from git commits since the previous preview/stable tag.
 */
export function buildPreviewChangelogNotes({
  commits = [],
  previewVersion = "",
  shortSha = "",
  builtTargets = [],
  prevTag = "",
  repoUrl = "https://github.com/dlaq/local-mcp",
  maxItems = 6,
} = {}) {
  const cleanRepo = cleanRepoUrl(repoUrl);
  const pv = String(previewVersion || "").trim();
  const sha = String(shortSha || "").trim();
  const targetsStr = (Array.isArray(builtTargets) ? builtTargets : []).filter(Boolean).join(",");

  const parsed = [];
  const seenSubjects = new Set();
  for (const raw of Array.isArray(commits) ? commits : []) {
    const shaToken = typeof raw === "string" ? "" : String(raw?.sha || "").trim().slice(0, 7);
    const subjectRaw = typeof raw === "string" ? raw : String(raw?.subject || "");
    const subject = subjectRaw.trim();
    if (!subject) continue;
    const m = subject.match(/^(feat|fix|perf|refactor|docs|chore|test|style)(?:\(([^)]+)\))?:\s*(.+)$/i);
    const type = m ? m[1].toLowerCase() : "other";
    const scope = m && m[2] ? m[2].trim() : "";
    const text = (m ? m[3] : subject).trim();
    const dedupeKey = text.toLowerCase();
    if (!text || seenSubjects.has(dedupeKey)) continue;
    seenSubjects.add(dedupeKey);
    const isNoise = type === "chore" && /^(?:merge|release|bump|sync)/i.test(scope || text);
    parsed.push({ sha: shaToken, type, scope, text, isNoise });
  }

  const primary = parsed.filter((c) => !c.isNoise);
  const chosen = (primary.length > 0 ? primary : parsed).slice(0, Math.max(1, Number(maxItems) || 6));

  if (chosen.length === 0) {
    const zhFallback = `预览版 ${pv}（提交 ${sha}${targetsStr ? `，构建端: ${targetsStr}` : ""}）`;
    const enFallback = `Preview ${pv} (commit ${sha}${targetsStr ? `, targets: ${targetsStr}` : ""})`;
    const jaFallback = `プレビュー版 ${pv}（コミット ${sha}${targetsStr ? `、対象: ${targetsStr}` : ""}）`;
    return {
      summary: zhFallback,
      summaryI18n: { zh: zhFallback, en: enFallback, ja: jaFallback },
      highlights: [zhFallback],
      notes: [enFallback],
      notesI18n: { zh: [zhFallback], en: [enFallback], ja: [jaFallback] },
      markdown: `- ${enFallback}\n`,
      markdownI18n: {
        zh: `- ${zhFallback}\n`,
        en: `- ${enFallback}\n`,
        ja: `- ${jaFallback}\n`,
      },
    };
  }

  const fmtLine = (c, lang) => {
    const lbl = COMMIT_TYPE_LABELS[c.type]?.[lang];
    const tag = lbl ? `[${lbl}] ` : "";
    const suffix = c.sha ? ` (${c.sha})` : "";
    return `${tag}${c.text}${suffix}`;
  };

  const zhNotes = chosen.map((c) => fmtLine(c, "zh"));
  const enNotes = chosen.map((c) => fmtLine(c, "en"));
  const jaNotes = chosen.map((c) => fmtLine(c, "ja"));

  const zhSummary = prevTag
    ? `较 ${prevTag} 共 ${chosen.length} 项更新（${sha}）`
    : `预览版 ${pv} 共 ${chosen.length} 项更新（${sha}）`;
  const enSummary = prevTag
    ? `${chosen.length} changes since ${prevTag} (${sha})`
    : `Preview ${pv}: ${chosen.length} changes (${sha})`;
  const jaSummary = prevTag
    ? `${prevTag} から ${chosen.length} 件の更新（${sha}）`
    : `プレビュー版 ${pv}：${chosen.length} 件の更新（${sha}）`;

  const fmtMarkdownLines = (lang, fallbackLabel) =>
    chosen.map((c) => {
      const lbl = COMMIT_TYPE_LABELS[c.type]?.[lang] || fallbackLabel;
      const scopePart = c.scope ? `(${c.scope})` : "";
      const sep = lang === "en" ? ": " : "：";
      const shaLink = c.sha ? ` ([\`${c.sha}\`](${cleanRepo}/commit/${c.sha}))` : "";
      return `- **${lbl}${scopePart}**${sep}${c.text}${shaLink}`;
    });

  const mdEnLines = fmtMarkdownLines("en", "Change");
  const mdZhLines = fmtMarkdownLines("zh", "更新");
  const mdJaLines = fmtMarkdownLines("ja", "変更");

  return {
    summary: zhSummary,
    summaryI18n: {
      zh: zhSummary,
      en: enSummary,
      ja: jaSummary,
    },
    highlights: zhNotes.slice(0, 5),
    notes: enNotes,
    notesI18n: {
      zh: zhNotes,
      en: enNotes,
      ja: jaNotes,
    },
    markdown: `${mdEnLines.join("\n")}\n`,
    markdownI18n: {
      zh: `${mdZhLines.join("\n")}\n`,
      en: `${mdEnLines.join("\n")}\n`,
      ja: `${mdJaLines.join("\n")}\n`,
    },
  };
}

function normalizePreviewTargets(rawTargets, fallbackTargets = []) {
  const order = ["android", "win", "mac", "npm"];
  const src = rawTargets !== null && rawTargets !== undefined && rawTargets !== ""
    ? rawTargets
    : fallbackTargets;
  if (Array.isArray(src)) {
    const set = new Set(src.map((t) => String(t || "").trim().toLowerCase()).filter((t) => order.includes(t)));
    return order.filter((t) => set.has(t));
  }
  const str = String(src || "").trim().toLowerCase();
  if (!str || str === "all") return [...order];
  const alias = { android: "android", apk: "android", win: "win", windows: "win", mac: "mac", macos: "mac", darwin: "mac", npm: "npm", cli: "npm" };
  const set = new Set();
  for (const tok of str.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (tok === "all") return [...order];
    if (alias[tok]) set.add(alias[tok]);
  }
  return order.filter((t) => set.has(t));
}

function formatPreviewNoteBullet(rawItem, cleanRepo, lang) {
  let line = String(rawItem || "").trim();
  if (!line) return "";
  line = line.replace(/^[-*]\s+/, "");
  const sep = lang === "en" ? ": " : "：";
  // Convert trailing commit hash "(abcdef0)" to a clickable commit link when not already linked
  line = line.replace(/\(([0-9a-f]{7,40})\)$/i, (_, hash) => {
    const short = hash.slice(0, 7);
    return `([\`${short}\`](${cleanRepo}/commit/${hash}))`;
  });
  // Convert leading "[Tag] body" into "**Tag**: body" or "**Tag**：body"
  const tagMatch = line.match(/^\[([^\]]+)\]\s*(.+)$/);
  if (tagMatch) {
    return `- **${tagMatch[1].trim()}**${sep}${tagMatch[2].trim()}`;
  }
  return `- ${line}`;
}

function hasCustomTranslatedNotes(notesI18n) {
  if (!notesI18n || typeof notesI18n !== "object") return false;
  const stripTag = (arr) =>
    (Array.isArray(arr) ? arr : []).map((s) => String(s || "").replace(/^\[[^\]]+\]\s*/, "").trim());
  const zh = stripTag(notesI18n.zh);
  const en = stripTag(notesI18n.en);
  const ja = stripTag(notesI18n.ja);
  if (zh.length === 0) return false;
  return (en.length > 0 && en.join("\n") !== zh.join("\n")) || (ja.length > 0 && ja.join("\n") !== zh.join("\n"));
}

/**
 * Build unified language-neutral download table + trilingual collapsible preview release notes
 * (English / Simplified Chinese / Japanese) aligned with stable release UX while hiding macOS ZIP.
 */
export function buildPreviewReleaseNotesMarkdown({
  variant = "",
  tagName = "",
  repoUrl = "https://github.com/dlaq/local-mcp",
  versionMeta = {},
  commits = [],
  checksumLines = [],
  previewVersion = "",
  stage = "",
  archiveTag = "",
  sourceVersion = "",
  targets = null,
  shortSha = "",
  commitSha = "",
  buildTime = "",
  androidVersionCode = "",
  runNumber = "",
  runUrl = "",
  prevTag = "",
} = {}) {
  const cleanRepo = cleanRepoUrl(repoUrl);
  const cleanTag = String(tagName || "").trim();
  const resolvedVariant = variant
    ? String(variant).trim().toLowerCase()
    : cleanTag === "preview"
      ? "rolling"
      : "archive";
  const isRolling = resolvedVariant === "rolling";

  const pv = String(previewVersion || versionMeta?.version || cleanTag.replace(/^v/i, "") || "").trim();
  const archTag = String(archiveTag || versionMeta?.archiveTag || (pv ? `v${pv}` : cleanTag)).trim();
  const inferredStage = pv.match(/-(alpha|beta|rc)\./i)?.[1]?.toLowerCase() || "beta";
  const stg = String(stage || versionMeta?.stage || inferredStage).trim();
  const srcVer = String(sourceVersion || versionMeta?.sourceVersion || "").trim();
  const targetList = normalizePreviewTargets(targets, versionMeta?.targets);
  const targetsDisplay = targetList.length === 4 || targetList.length === 0 ? "all" : targetList.join(",");
  const hasBuiltTarget = (name) => isRolling || targetList.length === 0 || targetList.includes(name);

  const fullSha = String(commitSha || versionMeta?.commitSha || "").trim();
  const sSha = String(shortSha || versionMeta?.shortSha || (fullSha ? fullSha.slice(0, 7) : "")).trim();
  const bTime = String(buildTime || versionMeta?.buildTime || "").trim();
  const aCode = String(androidVersionCode || versionMeta?.androidVersionCode || "").trim();
  const rNum = String(runNumber || "").trim();
  const rUrl = String(runUrl || "").trim();

  const dlBase = isRolling
    ? `${cleanRepo}/releases/download/preview`
    : `${cleanRepo}/releases/download/${archTag}`;
  const sumsName = isRolling ? "SHA256SUMS-preview.txt" : "SHA256SUMS.txt";

  const lines = [];

  // Top: Language-neutral concise download table for end users (explicitly excludes macOS ZIP)
  lines.push("| Platform | Artifact / Command |");
  lines.push("| :--- | :--- |");
  if (hasBuiltTarget("android")) {
    const apkName = isRolling ? "LocalMCP-android-preview.apk" : `LocalMCP-${pv}-android.apk`;
    lines.push(`| **Android** | [**${apkName}**](${dlBase}/${apkName}) |`);
  }
  if (hasBuiltTarget("win")) {
    const msiName = isRolling ? "LocalMCP-preview-win-x64.msi" : `LocalMCP-${pv}-win-x64.msi`;
    const zipName = isRolling ? "LocalMCP-preview-win-x64-portable.zip" : `LocalMCP-${pv}-win-x64-portable.zip`;
    lines.push(`| **Windows x64 (MSI)** | [**${msiName}**](${dlBase}/${msiName}) |`);
    lines.push(`| **Windows x64 (Portable)** | [**${zipName}**](${dlBase}/${zipName}) |`);
  }
  if (hasBuiltTarget("mac")) {
    const dmgName = isRolling ? "LocalMCP-preview-mac-arm64.dmg" : `LocalMCP-${pv}-mac-arm64.dmg`;
    lines.push(`| **macOS Apple Silicon (DMG)** | [**${dmgName}**](${dlBase}/${dmgName}) |`);
  }
  if (hasBuiltTarget("npm")) {
    const npmCmd = isRolling
      ? "`npx localmcp-cli@preview` / `npm i -g localmcp-cli@preview`"
      : `\`npx localmcp-cli@${pv}\` / \`npx localmcp-cli@preview\``;
    lines.push(`| **Linux / CLI (npm \`@preview\`)** | ${npmCmd} |`);
  }
  lines.push(`| **Checksums** | [**${sumsName}**](${dlBase}/${sumsName}) |`);
  lines.push("");

  // Resolve trilingual changelog bullets: prefer structured translated notesI18n when present, else commits
  const commitList = Array.isArray(commits) ? commits : [];
  const generatedChangelog = commitList.length > 0
    ? buildPreviewChangelogNotes({
        commits: commitList,
        previewVersion: pv,
        shortSha: sSha,
        builtTargets: targetList,
        prevTag,
        repoUrl: cleanRepo,
      })
    : null;

  const metaNotesI18n = versionMeta?.notesI18n;
  const preferMetaNotes = !generatedChangelog || hasCustomTranslatedNotes(metaNotesI18n);

  const getLangBullets = (lang) => {
    if (!preferMetaNotes && generatedChangelog?.markdownI18n?.[lang]) {
      return generatedChangelog.markdownI18n[lang].trim().split(/\r?\n/).filter(Boolean);
    }
    const rawList = Array.isArray(metaNotesI18n?.[lang]) && metaNotesI18n[lang].length > 0
      ? metaNotesI18n[lang]
      : Array.isArray(metaNotesI18n?.zh) && metaNotesI18n.zh.length > 0
        ? metaNotesI18n.zh
        : Array.isArray(versionMeta?.notes) && versionMeta.notes.length > 0
          ? versionMeta.notes
          : [];
    if (rawList.length > 0) {
      return rawList.map((item) => formatPreviewNoteBullet(item, cleanRepo, lang)).filter(Boolean);
    }
    if (generatedChangelog?.markdownI18n?.[lang]) {
      return generatedChangelog.markdownI18n[lang].trim().split(/\r?\n/).filter(Boolean);
    }
    const fallback = buildPreviewChangelogNotes({
      commits: [],
      previewVersion: pv,
      shortSha: sSha,
      builtTargets: targetList,
      prevTag,
      repoUrl: cleanRepo,
    });
    return fallback.markdownI18n[lang].trim().split(/\r?\n/).filter(Boolean);
  };

  const archiveUrl = `${cleanRepo}/releases/tag/${archTag}`;
  const commitLink = sSha ? `[\`${sSha}\`](${cleanRepo}/commit/${fullSha || sSha})` : "";
  const runLabel = rNum ? `Actions #${rNum}` : "GitHub Actions";

  const localeConfigs = [
    {
      lang: "en",
      summaryTitle: "English — Preview Notes & Changelog",
      notice: isRolling
        ? `> **Rolling Preview Channel** — Fixed entry pointing to the latest phased pre-release ([\`${archTag}\`](${archiveUrl}), targets: \`${targetsDisplay}\`). Untouched platforms retain their latest valid preview artifacts. Does **not** affect stable \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""} downloads or stable auto-updates.`
        : `> **SemVer 2.0 Phased Pre-release (\`${archTag}\`)** — Immutable archive build for the \`${stg}\` stage (targets: \`${targetsDisplay}\`). Does **not** affect stable \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}.`,
      metaHeading: "#### Build Metadata",
      versionLabel: `- **Preview Version**: \`${pv}\` (stage: \`${stg}\`, targets: \`${targetsDisplay}\`${isRolling ? `, archive: [\`${archTag}\`](${archiveUrl})` : ""})`,
      androidLabel: `- **Android versionCode**: \`${aCode}\``,
      commitLabel: `- **Commit SHA**: ${commitLink}${fullSha ? ` (\`${fullSha}\`)` : ""}`,
      buildTimeLabel: `- **Build Time**: \`${bTime}\``,
      runLabelLine: `- **Workflow Run**: [${runLabel}](${rUrl})`,
      changesHeading: "#### What's Changed",
    },
    {
      lang: "zh",
      summaryTitle: "简体中文 — 预览版说明与更新内容",
      notice: isRolling
        ? `> **滚动预览通道（Rolling Preview）** — 固定指向最新分阶段预发布版本（[\`${archTag}\`](${archiveUrl})，本次构建端：\`${targetsDisplay}\`）。未重新构建的平台保留同通道最新有效产物，**不会**影响正式版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}下载或正式版自动更新。`
        : `> **SemVer 2.0 分阶段预发布归档（\`${archTag}\`）** — \`${stg}\` 阶段不可变归档构建（构建端：\`${targetsDisplay}\`），**不会**影响正式版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}。`,
      metaHeading: "#### 构建信息",
      versionLabel: `- **预览版本**：\`${pv}\`（阶段：\`${stg}\`，构建端：\`${targetsDisplay}\`${isRolling ? `，归档标签：[\`${archTag}\`](${archiveUrl})` : ""}）`,
      androidLabel: `- **Android versionCode**：\`${aCode}\``,
      commitLabel: `- **提交哈希**：${commitLink}${fullSha ? `（\`${fullSha}\`）` : ""}`,
      buildTimeLabel: `- **构建时间**：\`${bTime}\``,
      runLabelLine: `- **工作流运行**：[${runLabel}](${rUrl})`,
      changesHeading: "#### 更新内容",
    },
    {
      lang: "ja",
      summaryTitle: "日本語 — プレビュー版案内・更新内容",
      notice: isRolling
        ? `> **ローリングプレビューチャンネル（Rolling Preview）** — 最新の段階的プレリリース（[\`${archTag}\`](${archiveUrl})、対象：\`${targetsDisplay}\`）を指します。今回未ビルドのプラットフォームは最新の有効なプレビュー版を維持し、安定版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}や通常版自動更新には影響しません。`
        : `> **SemVer 2.0 段階的プレリリースアーカイブ（\`${archTag}\`）** — \`${stg}\` 段階の不変アーカイブビルドです（対象：\`${targetsDisplay}\`）。安定版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}には影響しません。`,
      metaHeading: "#### ビルド情報",
      versionLabel: `- **プレビュー版**：\`${pv}\`（段階：\`${stg}\`、対象：\`${targetsDisplay}\`${isRolling ? `、アーカイブ：[\`${archTag}\`](${archiveUrl})` : ""}）`,
      androidLabel: `- **Android versionCode**：\`${aCode}\``,
      commitLabel: `- **コミット SHA**：${commitLink}${fullSha ? `（\`${fullSha}\`）` : ""}`,
      buildTimeLabel: `- **ビルド日時**：\`${bTime}\``,
      runLabelLine: `- **ワークフロー実行**：[${runLabel}](${rUrl})`,
      changesHeading: "#### 更新内容",
    },
  ];

  localeConfigs.forEach((cfg, idx) => {
    if (idx > 0) lines.push("");
    lines.push("<details>");
    lines.push(`<summary><b>${cfg.summaryTitle}</b></summary>`);
    lines.push("");
    lines.push(cfg.notice);
    lines.push("");
    lines.push(cfg.metaHeading);
    lines.push("");
    lines.push(cfg.versionLabel);
    if (aCode && hasBuiltTarget("android")) lines.push(cfg.androidLabel);
    if (commitLink) lines.push(cfg.commitLabel);
    if (bTime) lines.push(cfg.buildTimeLabel);
    if (rUrl) lines.push(cfg.runLabelLine);
    lines.push("");
    lines.push(cfg.changesHeading);
    lines.push("");
    lines.push(...getLangBullets(cfg.lang));
    lines.push("");
    lines.push("</details>");
  });

  const cleanSums = (Array.isArray(checksumLines) ? checksumLines : [])
    .map((l) => String(l || "").trim())
    .filter(Boolean);
  if (cleanSums.length > 0) {
    lines.push("");
    lines.push("<details>");
    lines.push(`<summary><b>SHA-256 Checksums (${sumsName})</b></summary>`);
    lines.push("");
    lines.push("```text");
    for (const s of cleanSums) {
      lines.push(s);
    }
    lines.push("```");
    lines.push("");
    lines.push("</details>");
  }

  return lines.join("\n") + "\n";
}

function parseArgs(argv) {
  const opts = {
    mode: "stable",
    variant: "",
    tag: "",
    sums: "",
    out: "",
    versionJson: path.join(ROOT, "version.json"),
    packageJson: path.join(ROOT, "package.json"),
    commitsFile: "",
    previewVersion: "",
    stage: "",
    archiveTag: "",
    sourceVersion: "",
    targets: "",
    shortSha: "",
    commitSha: "",
    buildTime: "",
    androidVersionCode: "",
    runNumber: "",
    runUrl: "",
    prevTag: "",
    repoUrl: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === "--variant" && argv[i + 1]) opts.variant = argv[++i];
    else if (arg === "--tag" && argv[i + 1]) opts.tag = argv[++i];
    else if (arg === "--sums" && argv[i + 1]) opts.sums = argv[++i];
    else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (arg === "--version-json" && argv[i + 1]) opts.versionJson = argv[++i];
    else if (arg === "--commits-file" && argv[i + 1]) opts.commitsFile = argv[++i];
    else if (arg === "--preview-version" && argv[i + 1]) opts.previewVersion = argv[++i];
    else if (arg === "--stage" && argv[i + 1]) opts.stage = argv[++i];
    else if (arg === "--archive-tag" && argv[i + 1]) opts.archiveTag = argv[++i];
    else if (arg === "--source-version" && argv[i + 1]) opts.sourceVersion = argv[++i];
    else if (arg === "--targets" && argv[i + 1]) opts.targets = argv[++i];
    else if (arg === "--short-sha" && argv[i + 1]) opts.shortSha = argv[++i];
    else if (arg === "--commit-sha" && argv[i + 1]) opts.commitSha = argv[++i];
    else if (arg === "--build-time" && argv[i + 1]) opts.buildTime = argv[++i];
    else if (arg === "--android-version-code" && argv[i + 1]) opts.androidVersionCode = argv[++i];
    else if (arg === "--run-number" && argv[i + 1]) opts.runNumber = argv[++i];
    else if (arg === "--run-url" && argv[i + 1]) opts.runUrl = argv[++i];
    else if (arg === "--prev-tag" && argv[i + 1]) opts.prevTag = argv[++i];
    else if (arg === "--repo-url" && argv[i + 1]) opts.repoUrl = argv[++i];
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = existsSync(opts.packageJson) ? JSON.parse(readFileSync(opts.packageJson, "utf8")) : {};
  const vj = existsSync(opts.versionJson) ? JSON.parse(readFileSync(opts.versionJson, "utf8")) : {};
  const repoUrl = opts.repoUrl || pkg.repository?.url || "https://github.com/dlaq/local-mcp";
  const checksumLines = opts.sums && existsSync(opts.sums)
    ? readFileSync(opts.sums, "utf8").split(/\r?\n/)
    : [];

  let tagName = opts.tag;
  let md = "";
  if (String(opts.mode || "").toLowerCase() === "preview") {
    tagName = tagName || (opts.variant === "archive" ? vj.archiveTag || `v${vj.version || ""}` : "preview");
    const commits = opts.commitsFile && existsSync(opts.commitsFile)
      ? JSON.parse(readFileSync(opts.commitsFile, "utf8"))
      : [];
    md = buildPreviewReleaseNotesMarkdown({
      variant: opts.variant,
      tagName,
      repoUrl,
      versionMeta: vj,
      commits: Array.isArray(commits) ? commits : [],
      checksumLines,
      previewVersion: opts.previewVersion,
      stage: opts.stage,
      archiveTag: opts.archiveTag,
      sourceVersion: opts.sourceVersion,
      targets: opts.targets || null,
      shortSha: opts.shortSha,
      commitSha: opts.commitSha,
      buildTime: opts.buildTime,
      androidVersionCode: opts.androidVersionCode,
      runNumber: opts.runNumber,
      runUrl: opts.runUrl,
      prevTag: opts.prevTag,
    });
  } else {
    tagName = tagName || `v${pkg.version || vj.version || "0.1.0"}`;
    md = buildReleaseNotesMarkdown({
      tagName,
      repoUrl,
      versionMeta: vj,
      checksumLines,
    });
  }

  if (opts.out) {
    writeFileSync(opts.out, md, "utf8");
    console.log(`Wrote formatted trilingual release notes for ${tagName} to ${opts.out}`);
  } else {
    process.stdout.write(md);
  }
}
