import "../src/core/require-node24.js";
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { computeMainProcessHash, computeRuntimeAbi } = require("../desktop/hot-updater.cjs");
const { pruneNodeModules } = require("../desktop/build/build-release.cjs");
const {
  buildBundledPackageManifest,
  copyPackagedMetaFiles,
  getPackagedBinVersions,
} = require("../desktop/build/release-bins.cjs");

function parseCliArgs(argv) {
  const opts = {
    appDir: "",
    outDir: path.join(ROOT_DIR, "release-out"),
    electronVersion: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--app-dir" && argv[i + 1]) opts.appDir = path.resolve(argv[++i]);
    else if (a === "--out-dir" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (a === "--electron-version" && argv[i + 1]) opts.electronVersion = String(argv[++i]);
  }
  return opts;
}

function createZipArchive(srcDir, zipPath) {
  if (existsSync(zipPath)) rmSync(zipPath, { force: true });
  try {
    execFileSync("7z", ["a", "-tzip", "-mmt=on", "-mx=5", "-mcu=on", zipPath, "."], {
      cwd: srcDir,
      stdio: "inherit",
    });
    return;
  } catch {}
  if (process.platform === "win32") {
    execFileSync(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:ZIP_SRC, $env:ZIP_DEST, [System.IO.Compression.CompressionLevel]::Optimal, $false, [System.Text.Encoding]::UTF8)",
      ],
      {
        stdio: "inherit",
        env: { ...process.env, ZIP_SRC: srcDir, ZIP_DEST: zipPath },
      }
    );
    return;
  }
  execFileSync("/usr/bin/zip", ["-r", "-q", zipPath, "."], {
    cwd: srcDir,
    stdio: "inherit",
  });
}

/**
 * Package lightweight pure-JS/WASM App-Layer delta archive and matching LocalMCP-app-manifest.json.
 */
export function buildAppDeltaBundle({
  rootDir = ROOT_DIR,
  appDir = "",
  outDir = path.join(ROOT_DIR, "release-out"),
  electronVersion = "",
} = {}) {
  mkdirSync(outDir, { recursive: true });
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), "localmcp-app-delta-"));
  try {
    const { prodPkg, electronVersion: resolvedElectron, electronMajor } = buildBundledPackageManifest({
      rootDir,
      productName: "LocalMCP",
      electronVersion,
    });
    const bins = getPackagedBinVersions();

    mkdirSync(path.join(stageRoot, "desktop"), { recursive: true });
    writeFileSync(path.join(stageRoot, "package.json"), JSON.stringify(prodPkg, null, 2) + "\n", "utf8");
    copyPackagedMetaFiles(rootDir, stageRoot);

    for (const fileName of readdirSync(path.join(rootDir, "desktop"))) {
      if (fileName.endsWith(".cjs") || fileName === "win-uninstall-cleanup.ps1") {
        copyFileSync(path.join(rootDir, "desktop", fileName), path.join(stageRoot, "desktop", fileName));
      }
    }
    const rendererDistSrc = path.join(rootDir, "desktop", "renderer-dist");
    if (existsSync(rendererDistSrc)) {
      cpSync(rendererDistSrc, path.join(stageRoot, "desktop", "renderer-dist"), { recursive: true });
    }
    cpSync(path.join(rootDir, "src"), path.join(stageRoot, "src"), { recursive: true });

    for (const forbidden of ["GUIDE.md", ".env"]) {
      if (existsSync(path.join(stageRoot, forbidden))) {
        throw new Error(`Refusing to include local private file in app-delta bundle: ${forbidden}`);
      }
    }

    const srcModules = appDir && existsSync(path.join(appDir, "node_modules")) ? path.join(appDir, "node_modules") : "";
    if (srcModules) {
      cpSync(srcModules, path.join(stageRoot, "node_modules"), { recursive: true });
    } else {
      execSync("npm install --omit=dev --ignore-scripts --no-audit --no-fund", {
        cwd: stageRoot,
        stdio: "inherit",
      });
    }
    pruneNodeModules(path.join(stageRoot, "node_modules"));

    const version = String(prodPkg.version || "").trim();
    const assetName = `LocalMCP-${version}-app.zip`;
    const aliasName = "LocalMCP-app.zip";
    const assetPath = path.join(outDir, assetName);
    const aliasPath = path.join(outDir, aliasName);

    createZipArchive(stageRoot, assetPath);
    copyFileSync(assetPath, aliasPath);

    const sha256 = createHash("sha256").update(readFileSync(assetPath)).digest("hex").toLowerCase();
    const size = statSync(assetPath).size;
    const runtimeAbi = computeRuntimeAbi(prodPkg, resolvedElectron, bins);
    const mainProcessHash = computeMainProcessHash(stageRoot);

    const manifest = {
      schemaVersion: 1,
      version,
      runtimeAbi,
      mainProcessHash,
      assetName,
      aliasName,
      sha256,
      size,
      electronMajor,
      bins,
      generatedAt: new Date().toISOString(),
    };
    const manifestPath = path.join(outDir, "LocalMCP-app-manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    return { assetPath, aliasPath, manifestPath, manifest };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const res = buildAppDeltaBundle({
    appDir: opts.appDir,
    outDir: opts.outDir,
    electronVersion: opts.electronVersion,
  });
  console.log(
    `[pack-app-delta] Built ${path.basename(res.assetPath)} (${res.manifest.size} bytes, abi=${res.manifest.runtimeAbi})`
  );
}
