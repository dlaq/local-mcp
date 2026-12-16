import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { parseWindowsVersionParts } = require("../../desktop/build/build-release.cjs");
const { buildBundledPackageManifest } = require("../../desktop/build/release-bins.cjs");

test("parseWindowsVersionParts maps stable and SemVer 2.0 phased prereleases into monotonic 4-part Windows numeric versions", () => {
  assert.deepEqual(parseWindowsVersionParts("0.2.10"), {
    numeric: "0.2.10.0",
    buildNumber: "",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-alpha.1"), {
    numeric: "0.3.0.1001",
    buildNumber: "1001",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-beta.1"), {
    numeric: "0.3.0.2001",
    buildNumber: "2001",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-beta.10"), {
    numeric: "0.3.0.2010",
    buildNumber: "2010",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-rc.2"), {
    numeric: "0.3.0.3002",
    buildNumber: "3002",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-preview.42"), {
    numeric: "0.3.0.42",
    buildNumber: "42",
  });
  assert.deepEqual(parseWindowsVersionParts("v0.3.0-preview.70000"), {
    numeric: "0.3.0.65535",
    buildNumber: "65535",
  });
});

test("buildBundledPackageManifest honors versionOverride without mutating repository package.json", () => {
  const repoPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const { prodPkg } = buildBundledPackageManifest({
    rootDir: REPO_ROOT,
    versionOverride: "0.3.0-preview.99",
  });
  assert.equal(prodPkg.version, "0.3.0-preview.99");
  const repoPkgAfter = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(repoPkgAfter.version, repoPkg.version);
});

test("scripts/pack-npm.js applies LOCALMCP_BUILD_VERSION only in temporary CLI package directory", () => {
  const repoPkgBefore = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const outDir = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "pack-npm.js")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      LOCALMCP_BUILD_VERSION: "0.3.0-preview.123",
    },
  }).trim();
  try {
    assert.ok(outDir && existsSync(path.join(outDir, "package.json")), "Expected packed CLI directory");
    const cliPkg = JSON.parse(readFileSync(path.join(outDir, "package.json"), "utf8"));
    assert.equal(cliPkg.name, "localmcp-cli");
    assert.equal(cliPkg.version, "0.3.0-preview.123");
    const repoPkgAfter = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(repoPkgAfter.version, repoPkgBefore.version);
  } finally {
    if (outDir && existsSync(outDir)) {
      rmSync(outDir, { recursive: true, force: true });
    }
  }
});

test("preview-release.yml & release.yml cover all 4 platforms, lock npm --tag preview via OIDC, keep prerelease isolated, and avoid duplicate Android pushes", () => {
  const previewWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "preview-release.yml"), "utf8");
  const releaseWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(previewWf, /^  workflow_call:/m);
  assert.match(previewWf, /^  workflow_dispatch:/m);
  assert.doesNotMatch(previewWf, /^  push:/m, "preview-release.yml should be invoked via release.yml on preview push to avoid duplicate runs");
  assert.match(previewWf, /cancel-in-progress:\s*true/);
  assert.match(previewWf, /contents:\s*write/);
  assert.match(previewWf, /LocalMCP-android-preview\.apk/);
  assert.match(previewWf, /LocalMCP-preview-win-x64\.msi/);
  assert.match(previewWf, /LocalMCP-preview-win-x64-portable\.zip/);
  assert.match(previewWf, /LocalMCP-preview-mac-arm64\.dmg/);
  assert.match(previewWf, /LocalMCP-preview-mac-arm64\.zip/);
  assert.match(previewWf, /SHA256SUMS-preview\.txt/);
  assert.match(previewWf, /preview-version\.json/);
  assert.match(previewWf, /npm run desktop:ui\s*\n\s*npm run ui:web\s*\n\s*npm run check/);
  assert.match(previewWf, /prerelease_stage:/);
  assert.match(previewWf, /prerelease_version:/);
  assert.match(previewWf, /\^\[\s*0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+-\(alpha\|beta\|rc\)\\\.\[1-9\]\[0-9\]\*\$/);
  assert.match(previewWf, /generate-android-version\.mjs --compute-code/);
  assert.match(previewWf, /refs\/tags\/\$\{ARCHIVE_TAG\}:refs\/tags\/\$\{ARCHIVE_TAG\}/);
  assert.match(previewWf, /refs\/tags\/preview:refs\/tags\/preview/);
  assert.match(previewWf, /--prerelease/);
  assert.doesNotMatch(previewWf, /gh release (?:create|edit)[^\n]*--latest/);
  assert.match(previewWf, /npx localmcp-cli@preview/);
  assert.match(previewWf, /\btargets:/);
  assert.match(previewWf, /\brun_android:/);
  assert.match(previewWf, /\brun_win:/);
  assert.match(previewWf, /\brun_mac:/);
  assert.match(previewWf, /\brun_npm:/);
  assert.match(previewWf, /needs\.prepare\.outputs\.run_android\s*==\s*'true'/);
  assert.match(previewWf, /needs\.prepare\.outputs\.run_win\s*==\s*'true'/);
  assert.match(previewWf, /needs\.prepare\.outputs\.run_mac\s*==\s*'true'/);
  assert.match(previewWf, /needs\.prepare\.outputs\.run_npm\s*==\s*'true'/);
  assert.match(previewWf, /always\(\) && inputs\.dry_run != true && needs\.prepare\.result == 'success'/);
  assert.match(previewWf, /platformVersions/);

  assert.match(releaseWf, /branches:\s*\n\s*-\s*preview/);
  assert.match(releaseWf, /!\(startsWith\(github\.ref, 'refs\/tags\/v'\) && contains\(github\.ref_name, '-'\)\)/);
  assert.match(releaseWf, /uses:\s*\.\/\.github\/workflows\/preview-release\.yml/);
  assert.match(releaseWf, /targets:\s*"all"/);
  assert.match(releaseWf, /always\(\) && needs\.preview-pipeline\.result == 'success' && needs\.preview-pipeline\.outputs\.run_npm == 'true'/);
  assert.match(releaseWf, /npm run desktop:ui\s*\n\s*npm run ui:web/);
  assert.match(releaseWf, /id-token:\s*write/);
  assert.match(releaseWf, /npm publish "\$TGZ_PATH" --tag preview --provenance --access public/);
  assert.match(releaseWf, /github\.ref != 'refs\/heads\/preview'/);

  const androidWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "android-apk.yml"), "utf8");
  assert.doesNotMatch(androidWf, /^  push:/m, "android-apk.yml should not duplicate push builds on preview");
  assert.match(androidWf, /^  pull_request:/m);
});

test("buildPreviewChangelogNotes extracts categorized trilingual highlights and preview-release.yml integrates it", async () => {
  const { buildPreviewChangelogNotes } = await import("../format-release-notes.mjs");
  const out = buildPreviewChangelogNotes({
    commits: [
      { sha: "adc5ca9", subject: "feat(ui): 补全用户多类型附件展示与会话内嵌子代理抽屉交互" },
      { sha: "e14bd25", subject: "fix(sessions): 修复 POSIX 平台下 Windows 路径附件去重一致性" },
      { sha: "9999999", subject: "chore(merge): 合入临时分支" },
    ],
    previewVersion: "0.3.0-beta.5",
    shortSha: "e14bd25",
    builtTargets: ["android", "win", "mac", "npm"],
    prevTag: "v0.3.0-beta.4",
  });
  assert.equal(out.notesI18n.zh.length, 2);
  assert.ok(out.notesI18n.zh[0].startsWith("[新增] "));
  assert.ok(out.notesI18n.zh[1].startsWith("[修复] "));
  assert.ok(out.notesI18n.en[0].startsWith("[Feat] "));
  assert.ok(out.notesI18n.ja[0].startsWith("[新機能] "));
  assert.notEqual(out.summary, out.highlights[0]);
  assert.ok(out.markdown.includes("adc5ca9"));

  const wf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "preview-release.yml"), "utf8");
  assert.ok(wf.includes("buildPreviewChangelogNotes"));
  assert.ok(wf.includes("preview-changelog.md"));
  assert.ok(wf.includes("format-release-notes.mjs"));
  assert.ok(wf.includes("--mode preview"));
});

test("buildPreviewReleaseNotesMarkdown renders language-neutral table without macOS ZIP and trilingual collapsible sections", async () => {
  const { buildPreviewReleaseNotesMarkdown } = await import("../format-release-notes.mjs");
  const sums = [
    "526ef1ff465a342e29c32ee31120818eea8675b583b21329c8e05156becf0d9d  LocalMCP-android-preview.apk",
    "d6404cbfc037159aecd2e5b3b7776483c9b5b3ee4790c8d96f09bbffbeb11e33  LocalMCP-preview-mac-arm64.dmg",
    "1b73b41148227c1071c3fbb926d6dc2890f43f58769d5eae27a032585eaba07c  LocalMCP-preview-mac-arm64.zip",
    "1c3069dd230ddfb116ac3b650ecb92be809486a9f5cf52453ea8a3c227727c0e  LocalMCP-preview-win-x64-portable.zip",
    "2f6867464fc82159349fac60a9e03bb84314287771db487bac601ee72f0e8cf6  LocalMCP-preview-win-x64.msi",
  ];
  const commits = [
    { sha: "ad191df", subject: "fix(ui): 根治后台轮询高频写盘与 WAL 暴涨问题" },
    { sha: "c6ebce9", subject: "feat(mobile): 打通单中控一跳配对与全网设备透明转发" },
  ];

  const rollingMd = buildPreviewReleaseNotesMarkdown({
    variant: "rolling",
    tagName: "preview",
    versionMeta: {
      version: "0.3.0-beta.17",
      stage: "beta",
      archiveTag: "v0.3.0-beta.17",
      targets: ["android", "win", "mac", "npm"],
      sourceVersion: "0.2.10",
      shortSha: "ad191df",
      commitSha: "ad191df68b7d3659e20cf42d68ea16957f564ebe",
      buildTime: "2026-12-15 15:18:53 UTC",
    },
    commits,
    checksumLines: sums,
    androidVersionCode: "30050",
    runNumber: "98",
    runUrl: "https://github.com/ssesweb/local-mcp/actions/runs/49574139661",
  });

  const beforeDetails = rollingMd.split("<details>")[0];
  assert.ok(beforeDetails.includes("| **Android** | [**LocalMCP-android-preview.apk**]"));
  assert.doesNotMatch(beforeDetails, /android-version\.json|manifest/i);
  assert.ok(beforeDetails.includes("| **Windows x64 (MSI)** |"));
  assert.ok(beforeDetails.includes("| **Windows x64 (Portable)** |"));
  assert.ok(beforeDetails.includes("| **macOS Apple Silicon (DMG)** |"));
  assert.ok(beforeDetails.includes("| **Linux / CLI (npm `@preview`)** |"));
  assert.ok(beforeDetails.includes("| **Checksums** |"));
  assert.doesNotMatch(beforeDetails, /macOS Apple Silicon \(ZIP\)|mac-arm64\.zip/i);

  assert.ok(rollingMd.includes("<summary><b>English — Preview Notes & Changelog</b></summary>"));
  assert.ok(rollingMd.includes("<summary><b>简体中文 — 预览版说明与更新内容</b></summary>"));
  assert.ok(rollingMd.includes("<summary><b>日本語 — プレビュー版案内・更新内容</b></summary>"));
  assert.ok(rollingMd.includes("滚动预览通道"));
  assert.ok(rollingMd.includes("ローリングプレビューチャンネル"));
  assert.ok(rollingMd.includes("**Fix(ui)**: 根治后台轮询高频写盘与 WAL 暴涨问题"));
  assert.ok(rollingMd.includes("**修复(ui)**：根治后台轮询高频写盘与 WAL 暴涨问题"));
  assert.ok(rollingMd.includes("**修正(ui)**：根治后台轮询高频写盘与 WAL 暴涨问题"));
  assert.ok(rollingMd.includes("1b73b41148227c1071c3fbb926d6dc2890f43f58769d5eae27a032585eaba07c  LocalMCP-preview-mac-arm64.zip"));

  const partialArchiveMd = buildPreviewReleaseNotesMarkdown({
    variant: "archive",
    tagName: "v0.3.0-beta.18",
    versionMeta: {
      version: "0.3.0-beta.18",
      stage: "beta",
      archiveTag: "v0.3.0-beta.18",
      targets: ["win"],
      sourceVersion: "0.2.10",
      shortSha: "1234567",
      notesI18n: {
        en: ["[Fix] Fixed Windows installer edge case (1234567)"],
        zh: ["[修复] 修复 Windows 安装包边界场景 (1234567)"],
        ja: ["[修正] Windows インストーラーの境界ケースを修正 (1234567)"],
      },
    },
    checksumLines: ["2f6867464fc82159349fac60a9e03bb84314287771db487bac601ee72f0e8cf6  LocalMCP-0.3.0-beta.18-win-x64.msi"],
  });
  const partialTable = partialArchiveMd.split("<details>")[0];
  assert.ok(partialTable.includes("LocalMCP-0.3.0-beta.18-win-x64.msi"));
  assert.doesNotMatch(partialTable, /mac-arm64|android\.apk|localmcp-cli/i);
  assert.ok(partialArchiveMd.includes("**Fix**: Fixed Windows installer edge case"));
  assert.ok(partialArchiveMd.includes("**修复**：修复 Windows 安装包边界场景"));
  assert.ok(partialArchiveMd.includes("**修正**：Windows インストーラーの境界ケースを修正"));
});
