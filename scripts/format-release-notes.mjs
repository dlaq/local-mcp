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

  const linuxDebName = `LocalMCP-${ver}-linux-amd64.deb`;
  const linuxAppImageName = `LocalMCP-${ver}-linux-x64.AppImage`;

  const linuxDebUrl = `${dlBase}/${linuxDebName}`;
  const linuxAppImageUrl = `${dlBase}/${linuxAppImageName}`;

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

  // Top: Direct downloads + 1-line install (always visible, outside language <details>)
  lines.push("| 平台 / Platform | 下载 / Download | 说明 / Notes |");
  lines.push("| :--- | :--- | :--- |");
  lines.push(`| **Ubuntu 24.04 / Debian (x64)** | [**${linuxDebName}**](${linuxDebUrl}) | Ubuntu 24.04+ 推荐（含 AppArmor 配置与系统托盘依赖） |`);
  lines.push(`| **Linux AppImage (x64)** | [**${linuxAppImageName}**](${linuxAppImageUrl}) | 通用便携版（赋予执行权限即运行） |`);
  lines.push("");
  lines.push("**Ubuntu 24.04 一行安装（自动 SHA-256 校验与安装）**");
  lines.push("```bash");
  lines.push(`curl -fsSL ${rawBase}/main/scripts/install.sh | bash`);
  lines.push("```");
  lines.push("");

  // 1. Simplified Chinese changelog (expanded by default)
  lines.push("<details open>");
  lines.push("<summary><b>简体中文 — 更新说明</b></summary>");
  lines.push("");
  for (const item of zhNotes) {
    lines.push(`- ${String(item).trim()}`);
  }
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // 2. English changelog
  lines.push("<details>");
  lines.push("<summary><b>English — Release Notes</b></summary>");
  lines.push("");
  for (const item of enNotes) {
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

function parseArgs(argv) {
  const opts = {
    tag: "",
    sums: "",
    out: "",
    versionJson: path.join(ROOT, "version.json"),
    packageJson: path.join(ROOT, "package.json"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag" && argv[i + 1]) opts.tag = argv[++i];
    else if (arg === "--sums" && argv[i + 1]) opts.sums = argv[++i];
    else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (arg === "--version-json" && argv[i + 1]) opts.versionJson = argv[++i];
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = existsSync(opts.packageJson) ? JSON.parse(readFileSync(opts.packageJson, "utf8")) : {};
  const vj = existsSync(opts.versionJson) ? JSON.parse(readFileSync(opts.versionJson, "utf8")) : {};
  const tagName = opts.tag || `v${pkg.version || vj.version || "0.1.0"}`;
  const checksumLines = opts.sums && existsSync(opts.sums)
    ? readFileSync(opts.sums, "utf8").split(/\r?\n/)
    : [];
  const md = buildReleaseNotesMarkdown({
    tagName,
    repoUrl: pkg.repository?.url || "https://github.com/dlaq/local-mcp",
    versionMeta: vj,
    checksumLines,
  });
  if (opts.out) {
    writeFileSync(opts.out, md, "utf8");
    console.log(`Wrote formatted trilingual release notes for ${tagName} to ${opts.out}`);
  } else {
    process.stdout.write(md);
  }
}
