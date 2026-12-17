"use strict";

const { execFileSync, execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  buildBundledPackageManifest,
  copyPackagedMetaFiles,
  ensureCloudflaredBinary,
  ensureCuaDriverBinaries,
  ensureReleaseTsfunnelBinary,
} = require("./release-bins.cjs");

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const RELEASE_DIR = path.join(ROOT_DIR, "dist-release");
const DISPLAY_NAME = "本地智控";
const ASCII_NAME = "LocalMCP";
const PKG_VERSION =
  String(process.env.LOCALMCP_BUILD_VERSION || "").trim() ||
  JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")).version ||
  "0.0.2";

function copyFileChecked(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required file: ${src}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function pruneNodeModules(modulesDir) {
  if (!fs.existsSync(modulesDir)) return { removedFiles: 0, removedDirs: 0 };
  const dropDirNames = new Set(["test", "tests", "__tests__", "docs", ".github", "example", "examples"]);
  const keepLegalRe = /^(?:license|notice)(?:[.\-_].*)?$/i;
  const dropFileRe = /(?:\.d\.[cm]?ts|\.map)$/i;
  const dropDocFileRe = /^(?:readme|changelog|history)(?:[.\-_].*)?$/i;
  let removedFiles = 0;
  let removedDirs = 0;

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dropDirNames.has(entry.name.toLowerCase())) {
          fs.rmSync(full, { recursive: true, force: true });
          removedDirs += 1;
        } else {
          walk(full);
        }
      } else if (entry.isFile()) {
        if (keepLegalRe.test(entry.name)) continue;
        if (dropFileRe.test(entry.name) || dropDocFileRe.test(entry.name)) {
          fs.rmSync(full, { force: true });
          removedFiles += 1;
        }
      }
    }
  };
  walk(modulesDir);
  return { removedFiles, removedDirs };
}

function buildAppArmorProfile() {
  return [
    "# Managed by local-mcp (.deb) for Ubuntu 24.04+ unprivileged userns compatibility",
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    "profile local-mcp /opt/LocalMCP/local-mcp flags=(unconfined) {",
    "  userns,",
    "",
    "  include if exists <local/local-mcp>",
    "}",
    "",
  ].join("\n");
}

function buildDebAfterInstallScript() {
  return [
    "#!/bin/sh",
    "set -e",
    "if [ -f /opt/LocalMCP/resources/apparmor/local-mcp ] && [ -d /etc/apparmor.d ]; then",
    "  install -m 0644 /opt/LocalMCP/resources/apparmor/local-mcp /etc/apparmor.d/local-mcp",
    "  if command -v apparmor_parser >/dev/null 2>&1; then",
    "    apparmor_parser -r -W /etc/apparmor.d/local-mcp || true",
    "  fi",
    "fi",
    "if [ -f /opt/LocalMCP/chrome-sandbox ]; then",
    "  chown root:root /opt/LocalMCP/chrome-sandbox || true",
    "  chmod 4755 /opt/LocalMCP/chrome-sandbox || true",
    "fi",
    "if command -v update-desktop-database >/dev/null 2>&1; then",
    "  update-desktop-database -q /usr/share/applications || true",
    "fi",
    "",
  ].join("\n");
}

function buildDebAfterRemoveScript() {
  return [
    "#!/bin/sh",
    "set -e",
    "if [ -f /etc/apparmor.d/local-mcp ]; then",
    "  rm -f /etc/apparmor.d/local-mcp",
    "  if command -v apparmor_parser >/dev/null 2>&1; then",
    "    apparmor_parser -R /etc/apparmor.d/local-mcp 2>/dev/null || true",
    "  fi",
    "fi",
    "if command -v update-desktop-database >/dev/null 2>&1; then",
    "  update-desktop-database -q /usr/share/applications || true",
    "fi",
    "",
  ].join("\n");
}

async function main() {
  if (process.platform !== "linux") {
    throw new Error("Linux release build must run on Linux (e.g. Ubuntu 24.04).");
  }

  const targetArch = process.arch === "arm64" ? "arm64" : "x64";
  const debArch = targetArch === "arm64" ? "arm64" : "amd64";
  const appImageArch = targetArch === "arm64" ? "arm64" : "x64";

  console.log("[linux-release] Building renderer UI and Web UI bundle...");
  execSync("npm run desktop:ui", { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true });
  execSync("npm run ui:web", { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true });

  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const stageDir = path.join(RELEASE_DIR, "_linux-stage");
  const binDir = path.join(RELEASE_DIR, "_linux-extra-bin");
  const apparmorDir = path.join(RELEASE_DIR, "_linux-apparmor");
  const iconsDir = path.join(RELEASE_DIR, "_linux-icons");
  const afterInstallPath = path.join(RELEASE_DIR, "_linux-postinst.sh");
  const afterRemovePath = path.join(RELEASE_DIR, "_linux-postrm.sh");
  const ebConfigPath = path.join(RELEASE_DIR, "_eb-linux.cjs");

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
  fs.rmSync(apparmorDir, { recursive: true, force: true });
  fs.rmSync(iconsDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "desktop"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(apparmorDir, { recursive: true });
  fs.mkdirSync(iconsDir, { recursive: true });

  try {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
    const { prodPkg } = buildBundledPackageManifest({ rootDir: ROOT_DIR, productName: ASCII_NAME });
    prodPkg.description = rootPkg.description || "LocalMCP Desktop Client";
    prodPkg.homepage = rootPkg.homepage || "";
    prodPkg.author = rootPkg.author || "Tong Li";
    fs.writeFileSync(path.join(stageDir, "package.json"), JSON.stringify(prodPkg, null, 2), "utf8");
    copyPackagedMetaFiles(ROOT_DIR, stageDir);

    for (const rel of [
      "desktop/main.cjs",
      "desktop/device-icon.cjs",
      "desktop/mac-menu.cjs",
      "desktop/hot-updater.cjs",
      "desktop/migration.cjs",
      "desktop/perf-profile.cjs",
      "desktop/preload.cjs",
      "desktop/protocol-handler.cjs",
      "desktop/runtime-manager.cjs",
      "desktop/tunnel-subdomain.cjs",
      "desktop/frp-helper.cjs",
      "desktop/tsfunnel-helper.cjs",
      "desktop/icon-gen.cjs",
    ]) {
      copyFileChecked(path.join(ROOT_DIR, rel), path.join(stageDir, rel));
    }

    fs.cpSync(path.join(ROOT_DIR, "desktop", "renderer-dist"), path.join(stageDir, "desktop", "renderer-dist"), {
      recursive: true,
    });
    fs.cpSync(path.join(ROOT_DIR, "src"), path.join(stageDir, "src"), { recursive: true });

    for (const forbidden of ["GUIDE.md", ".env"]) {
      if (fs.existsSync(path.join(stageDir, forbidden))) {
        throw new Error(`Refusing to package local private file: ${forbidden}`);
      }
    }

    console.log("[linux-release] Installing minimal production dependencies...");
    execSync("npm install --omit=dev --ignore-scripts --no-audit --no-fund", {
      cwd: stageDir,
      stdio: "inherit",
      windowsHide: true,
    });
    const pruned = pruneNodeModules(path.join(stageDir, "node_modules"));
    console.log(`[linux-release] Pruned ${pruned.removedFiles} non-runtime files and ${pruned.removedDirs} dirs from node_modules.`);

    const cfSrc = await ensureCloudflaredBinary({ rootDir: ROOT_DIR, platform: "linux", arch: targetArch });
    copyFileChecked(cfSrc, path.join(binDir, "cloudflared"));
    fs.chmodSync(path.join(binDir, "cloudflared"), 0o755);

    const tsfSrc = await ensureReleaseTsfunnelBinary({ rootDir: ROOT_DIR, platform: "linux", arch: targetArch });
    copyFileChecked(tsfSrc, path.join(binDir, "localmcp-tsfunnel"));
    fs.chmodSync(path.join(binDir, "localmcp-tsfunnel"), 0o755);

    const cuaBins = await ensureCuaDriverBinaries({ rootDir: ROOT_DIR, platform: "linux", arch: targetArch });
    for (const item of cuaBins) {
      copyFileChecked(item.full, path.join(binDir, item.name));
      fs.chmodSync(path.join(binDir, item.name), 0o755);
    }

    fs.writeFileSync(path.join(apparmorDir, "local-mcp"), buildAppArmorProfile(), "utf8");
    fs.writeFileSync(afterInstallPath, buildDebAfterInstallScript(), { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(afterInstallPath, 0o755);
    fs.writeFileSync(afterRemovePath, buildDebAfterRemoveScript(), { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(afterRemovePath, 0o755);

    const { createAppIconPng } = require("../icon-gen.cjs");
    for (const size of [16, 32, 48, 64, 128, 256, 512]) {
      fs.writeFileSync(path.join(iconsDir, `${size}x${size}.png`), createAppIconPng(size, null));
    }

    const ebConfig = {
      appId: "dev.localmcp.desktop",
      productName: ASCII_NAME,
      publish: null,
      asar: false,
      directories: {
        app: stageDir,
        output: RELEASE_DIR,
      },
      electronLanguages: ["en", "zh_CN", "zh_TW", "ja"],
      extraResources: [
        { from: binDir, to: "bin", filter: ["cloudflared", "cua-driver", "localmcp-tsfunnel"] },
        { from: apparmorDir, to: "apparmor", filter: ["local-mcp"] },
      ],
      linux: {
        executableName: "local-mcp",
        category: "Development;Utility;",
        icon: iconsDir,
        maintainer: "LocalMCP Maintainers <noreply@github.com>",
        vendor: "LocalMCP",
        desktop: {
          entry: {
            Name: ASCII_NAME,
            "Name[zh_CN]": DISPLAY_NAME,
            Comment: "Guarded stateless MCP server and desktop client",
            "Comment[zh_CN]": "本地智控 · 一键连接云端 AI 的开源桌面端",
            StartupWMClass: "local-mcp",
            Categories: "Development;Utility;",
            MimeType: "x-scheme-handler/localmcp;",
          },
        },
        target: [
          { target: "deb", arch: [targetArch] },
          { target: "AppImage", arch: [targetArch] },
        ],
      },
      deb: {
        packageName: "local-mcp",
        artifactName: `${ASCII_NAME}-${PKG_VERSION}-linux-${debArch}.deb`,
        afterInstall: afterInstallPath,
        afterRemove: afterRemovePath,
        depends: [
          "libgtk-3-0t64 | libgtk-3-0",
          "libnotify4",
          "libnss3",
          "libxss1",
          "libxtst6",
          "xdg-utils",
          "libatspi2.0-0t64 | libatspi2.0-0",
          "libuuid1",
          "libsecret-1-0",
          "libayatana-appindicator3-1 | libappindicator3-1",
          "unzip",
        ],
      },
      appImage: {
        artifactName: `${ASCII_NAME}-${PKG_VERSION}-linux-${appImageArch}.AppImage`,
      },
    };

    fs.writeFileSync(ebConfigPath, `"use strict";\nmodule.exports = ${JSON.stringify(ebConfig, null, 2)};\n`, "utf8");

    console.log(`[linux-release] Packaging Linux (${targetArch}) .deb & .AppImage via electron-builder...`);
    const ebBin = path.join(ROOT_DIR, "node_modules", ".bin", "electron-builder");
    execFileSync(ebBin, ["--linux", `--${targetArch}`, "--publish", "never", "--config", ebConfigPath], {
      cwd: ROOT_DIR,
      stdio: "inherit",
      windowsHide: true,
    });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(apparmorDir, { recursive: true, force: true });
    fs.rmSync(iconsDir, { recursive: true, force: true });
    fs.rmSync(afterInstallPath, { force: true });
    fs.rmSync(afterRemovePath, { force: true });
    fs.rmSync(ebConfigPath, { force: true });
  }
  console.log("[linux-release] Done! Output directory:", RELEASE_DIR);
}

main().catch((err) => {
  console.error("[linux-release] Failed:", err);
  process.exit(1);
});
