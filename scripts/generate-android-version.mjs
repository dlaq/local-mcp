import "../src/core/require-node24.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildAndroidVersionManifest,
  computeAndroidVersionCode,
  computeStableAndroidVersionCode,
  hasApkZipMagic,
  validateAndroidVersionManifest,
} from "../src/core/android-update-proxy.js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = "true";
    }
  }
  return args;
}

export function generateAndroidVersionManifestFile({
  channel,
  versionCode,
  versionName,
  apkPath,
  apkName,
  downloadUrl,
  publishedAt = new Date().toISOString(),
  outPath = "",
} = {}) {
  const absApk = path.resolve(apkPath);
  if (!fs.existsSync(absApk)) {
    throw new Error(`APK file not found: ${absApk}`);
  }
  const buf = fs.readFileSync(absApk);
  if (!hasApkZipMagic(buf)) {
    throw new Error(`File is not a valid ZIP/APK archive: ${absApk}`);
  }
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const sizeBytes = buf.length;
  const resolvedApkName = String(apkName || path.basename(absApk)).trim();
  const manifest = buildAndroidVersionManifest({
    channel,
    versionCode: Number(versionCode),
    versionName,
    apkName: resolvedApkName,
    downloadUrl,
    sha256,
    sizeBytes,
    publishedAt,
  });

  if (outPath) {
    const absOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }
  return manifest;
}

export function verifyAndroidVersionManifestAgainstApk(manifestPath, apkPath, { expectedChannel = "" } = {}) {
  const absManifest = path.resolve(manifestPath);
  const absApk = path.resolve(apkPath);
  const raw = JSON.parse(fs.readFileSync(absManifest, "utf8"));
  const manifest = validateAndroidVersionManifest(raw, { expectedChannel });
  const buf = fs.readFileSync(absApk);
  if (!hasApkZipMagic(buf)) {
    throw new Error(`APK missing ZIP magic header: ${absApk}`);
  }
  const actualSha = createHash("sha256").update(buf).digest("hex");
  if (actualSha !== manifest.sha256) {
    throw new Error(`APK SHA-256 mismatch: manifest=${manifest.sha256} actual=${actualSha}`);
  }
  if (buf.length !== manifest.sizeBytes) {
    throw new Error(`APK sizeBytes mismatch: manifest=${manifest.sizeBytes} actual=${buf.length}`);
  }
  return manifest;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = parseArgs(process.argv.slice(2));
  if (args["compute-stable-code"]) {
    process.stdout.write(`${computeStableAndroidVersionCode(args["compute-stable-code"])}\n`);
  } else if (args["compute-code"]) {
    process.stdout.write(`${computeAndroidVersionCode(args["compute-code"])}\n`);
  } else if (args.verify && args.manifest && args.apk) {
    const manifest = verifyAndroidVersionManifestAgainstApk(args.manifest, args.apk, {
      expectedChannel: args.channel || "",
    });
    console.log(
      `Verified android-version.json (${manifest.channel} v${manifest.versionName} code=${manifest.versionCode} sha256=${manifest.sha256.slice(0, 12)}... size=${manifest.sizeBytes})`
    );
  } else {
    const manifest = generateAndroidVersionManifestFile({
      channel: args.channel,
      versionCode: args["version-code"],
      versionName: args["version-name"],
      apkPath: args.apk,
      apkName: args["apk-name"],
      downloadUrl: args["download-url"],
      publishedAt: args["published-at"] || new Date().toISOString(),
      outPath: args.out || "",
    });
    if (!args.out) {
      process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    } else {
      console.log(
        `Generated ${args.out} (${manifest.channel} v${manifest.versionName} code=${manifest.versionCode} size=${manifest.sizeBytes} sha256=${manifest.sha256})`
      );
    }
  }
}
