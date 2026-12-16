import "../src/core/require-node24.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWebUi } from "./build-web-ui.mjs";
import { computeUiSourceDigest } from "../src/ui/static-assets.js";

const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));

const STATIC_PUBLIC_COPY_LIST = Object.freeze([
  "fonts/chakra-petch-500.woff2",
  "fonts/chakra-petch-600.woff2",
  "fonts/chakra-petch-700.woff2",
  "icon.svg",
  "favicon.png",
  "favicon.ico",
  "manifest.json",
  "presets/cloud.png",
  "presets/linux.png",
  "presets/mac.png",
  "presets/server.png",
  "presets/windows.png",
]);

const BUNDLED_DIST_ASSETS = Object.freeze([
  "app.js",
  "workspace-kit.js",
  "styles.css",
  "theme-init.js",
]);

function copyFileEnsured(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return fs.statSync(dest).size;
}

function isWebBundleFresh({ publicDir, publicDistDir, uiDir }) {
  const metaPath = path.join(publicDistDir, ".build-meta.json");
  if (!fs.existsSync(metaPath)) return false;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const expected = computeUiSourceDigest({ publicDir, uiDir });
    if (meta?.sourceDigest !== expected) return false;
    for (const rel of ["index.html", ...BUNDLED_DIST_ASSETS]) {
      if (!fs.existsSync(path.join(publicDistDir, rel))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function syncAndroidAssets({
  rootDir = DEFAULT_ROOT,
  autoBuild = true,
  silent = false,
} = {}) {
  const root = path.resolve(rootDir);
  const uiDir = path.join(root, "src", "ui");
  const publicDir = path.join(uiDir, "public");
  const publicDistDir = path.join(uiDir, "public-dist");
  const shellSrcDir = path.join(root, "android", "shell-src");
  const outDir = path.join(root, "android", "app", "src", "main", "assets", "web");

  if (!isWebBundleFresh({ publicDir, publicDistDir, uiDir })) {
    if (!autoBuild) {
      throw new Error("Missing or stale src/ui/public-dist bundle; run `npm run ui:web` first.");
    }
    await buildWebUi({ silent });
  }

  const stageDir = `${outDir}.staging-${process.pid}`;
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const filesManifest = [];
  const hasher = createHash("sha256");

  try {
    const recordCopied = (relTarget, size, buf = null) => {
      const normalized = relTarget.replace(/\\/g, "/");
      filesManifest.push({ path: normalized, bytes: size });
      hasher.update(normalized);
      hasher.update("\0");
      hasher.update(buf || fs.readFileSync(path.join(stageDir, normalized)));
      hasher.update("\0");
    };

    const indexSrc = path.join(publicDistDir, "index.html");
    const indexSize = copyFileEnsured(indexSrc, path.join(stageDir, "index.html"));
    recordCopied("index.html", indexSize);

    const connectSrc = path.join(shellSrcDir, "connect.html");
    if (!fs.existsSync(connectSrc)) {
      throw new Error(`Missing Android shell onboarding page: ${connectSrc}`);
    }
    const connectSize = copyFileEnsured(connectSrc, path.join(stageDir, "connect.html"));
    recordCopied("connect.html", connectSize);

    for (const rel of BUNDLED_DIST_ASSETS) {
      const src = path.join(publicDistDir, rel);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing bundled web asset: ${src}`);
      }
      const targetRel = path.posix.join("assets", rel);
      const sz = copyFileEnsured(src, path.join(stageDir, targetRel));
      recordCopied(targetRel, sz);
    }

    for (const rel of STATIC_PUBLIC_COPY_LIST) {
      const src = path.join(publicDir, rel);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing static web asset: ${src}`);
      }
      const targetRel = path.posix.join("assets", rel);
      const sz = copyFileEnsured(src, path.join(stageDir, targetRel));
      recordCopied(targetRel, sz);
    }

    const totalBytes = filesManifest.reduce((sum, item) => sum + item.bytes, 0);
    const sourceDigest = computeUiSourceDigest({ publicDir, uiDir });
    const bundleDigest = hasher.digest("hex").slice(0, 16);
    const meta = {
      sourceDigest,
      bundleDigest,
      syncedAt: new Date().toISOString(),
      fileCount: filesManifest.length,
      totalBytes,
      files: filesManifest,
    };
    fs.writeFileSync(
      path.join(stageDir, ".android-assets-meta.json"),
      JSON.stringify(meta, null, 2) + "\n",
      "utf8"
    );

    fs.mkdirSync(path.dirname(outDir), { recursive: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(stageDir, outDir);

    if (!silent) {
      console.log(
        `Synced Android web assets -> ${path.relative(root, outDir)} (${filesManifest.length} files, ${(totalBytes / 1024).toFixed(1)} KB, digest=${bundleDigest})`
      );
    }
    return { outDir, ...meta };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  await syncAndroidAssets({
    autoBuild: !process.argv.includes("--no-build"),
    silent: process.argv.includes("--silent"),
  });
}
