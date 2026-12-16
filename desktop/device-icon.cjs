"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PUBLIC_DIR = path.resolve(__dirname, "../src/ui/public");
const PRESETS_DIR = path.join(PUBLIC_DIR, "presets");

const PRESET_IDS = ["default", "windows", "mac", "linux", "server", "cloud"];
const TARGET_PNG_SIZE = 128;
const ICO_SIZES = [32, 48];

function getIconDir(baseDir) {
  return baseDir ? path.resolve(baseDir) : path.join(os.homedir(), ".local-mcp");
}

function getIconPaths(baseDir) {
  const dir = getIconDir(baseDir);
  return {
    dir,
    png: path.join(dir, "custom-icon.png"),
    ico: path.join(dir, "custom-icon.ico"),
    svg: path.join(dir, "custom-icon.svg"),
    meta: path.join(dir, "custom-icon.json"),
  };
}

function buildMultiSizeIco(entries) {
  const valid = entries.filter((e) => e && Buffer.isBuffer(e.png) && e.png.length > 0);
  if (valid.length === 0) throw new Error("No PNG frames provided for ICO");
  const count = valid.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  let offset = header.length;
  for (let i = 0; i < count; i++) {
    const { size, png } = valid[i];
    const dim = size >= 256 || size <= 0 ? 0 : size;
    const entryOff = 6 + i * 16;
    header[entryOff] = dim;
    header[entryOff + 1] = dim;
    header[entryOff + 2] = 0;
    header[entryOff + 3] = 0;
    header.writeUInt16LE(1, entryOff + 4);
    header.writeUInt16LE(32, entryOff + 6);
    header.writeUInt32LE(png.length, entryOff + 8);
    header.writeUInt32LE(offset, entryOff + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...valid.map((e) => e.png)]);
}

function toPngDataUrl(buf) {
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function readPresetPng(presetId) {
  if (presetId === "default") {
    return fs.readFileSync(path.join(PUBLIC_DIR, "favicon.png"));
  }
  const file = path.join(PRESETS_DIR, `${presetId}.png`);
  if (!fs.existsSync(file)) throw new Error(`Unknown preset icon: ${presetId}`);
  return fs.readFileSync(file);
}

function buildPresetList() {
  return PRESET_IDS.map((id) => ({
    id,
    previewDataUrl: toPngDataUrl(readPresetPng(id)),
  }));
}

function safeUnlink(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup error
  }
}

function buildIcoFromNativeImage(squareImg, fallbackPngBuf) {
  if (squareImg && typeof squareImg.resize === "function") {
    const frames = ICO_SIZES.map((size) => ({
      size,
      png: squareImg.resize({ width: size, height: size, quality: "best" }).toPNG(),
    }));
    return buildMultiSizeIco(frames);
  }
  return buildMultiSizeIco([{ size: TARGET_PNG_SIZE, png: fallbackPngBuf }]);
}

function getDeviceIconState({ baseDir } = {}) {
  const paths = getIconPaths(baseDir);
  const presets = buildPresetList();
  let meta = null;
  try {
    if (fs.existsSync(paths.meta)) {
      meta = JSON.parse(fs.readFileSync(paths.meta, "utf8"));
    }
  } catch {
    meta = null;
  }

  const hasCustomPng = fs.existsSync(paths.png);
  if (!hasCustomPng) {
    const defaultPng = readPresetPng("default");
    const defaultIco = fs.readFileSync(path.join(PUBLIC_DIR, "favicon.ico"));
    return {
      mode: "default",
      presetId: "default",
      pngBytes: defaultPng.length,
      icoBytes: defaultIco.length,
      previewDataUrl: toPngDataUrl(defaultPng),
      presets,
    };
  }

  const pngBuf = fs.readFileSync(paths.png);
  const icoBytes = fs.existsSync(paths.ico) ? fs.statSync(paths.ico).size : 0;
  const presetId =
    meta && PRESET_IDS.includes(meta.presetId) && meta.mode === "preset" ? meta.presetId : "custom";

  return {
    mode: presetId === "custom" ? "custom" : "preset",
    presetId,
    pngBytes: pngBuf.length,
    icoBytes,
    previewDataUrl: toPngDataUrl(pngBuf),
    presets,
  };
}

function resetDeviceIcon({ baseDir } = {}) {
  const paths = getIconPaths(baseDir);
  safeUnlink(paths.png);
  safeUnlink(paths.ico);
  safeUnlink(paths.svg);
  safeUnlink(paths.meta);
  return getDeviceIconState({ baseDir });
}

function setDeviceIconPreset(presetId, { nativeImage, baseDir } = {}) {
  const id = String(presetId || "").trim().toLowerCase();
  if (!PRESET_IDS.includes(id)) {
    throw new Error(`Invalid device icon preset: ${presetId}`);
  }
  if (id === "default") {
    return resetDeviceIcon({ baseDir });
  }
  const paths = getIconPaths(baseDir);
  fs.mkdirSync(paths.dir, { recursive: true });
  const pngBuf = readPresetPng(id);
  let squareImg = null;
  if (nativeImage && typeof nativeImage.createFromBuffer === "function") {
    const img = nativeImage.createFromBuffer(pngBuf);
    if (img && !img.isEmpty()) squareImg = img;
  }
  const icoBuf = buildIcoFromNativeImage(squareImg, pngBuf);
  fs.writeFileSync(paths.png, pngBuf);
  fs.writeFileSync(paths.ico, icoBuf);
  safeUnlink(paths.svg);
  fs.writeFileSync(
    paths.meta,
    JSON.stringify(
      {
        mode: "preset",
        presetId: id,
        updatedAt: Date.now(),
        pngBytes: pngBuf.length,
        icoBytes: icoBuf.length,
      },
      null,
      2
    ),
    "utf8"
  );
  return getDeviceIconState({ baseDir });
}

function importCustomDeviceIcon(filePath, { nativeImage, baseDir } = {}) {
  const resolved = path.resolve(String(filePath || "").trim());
  if (!resolved || !fs.existsSync(resolved)) {
    throw new Error("Selected icon file does not exist");
  }
  if (!nativeImage || typeof nativeImage.createFromPath !== "function") {
    throw new Error("Electron nativeImage is required to process custom icons");
  }
  const rawImg = nativeImage.createFromPath(resolved);
  if (!rawImg || rawImg.isEmpty()) {
    throw new Error("Unsupported or unreadable image file");
  }
  const { width, height } = rawImg.getSize();
  if (!width || !height) {
    throw new Error("Image has invalid dimensions");
  }
  const side = Math.min(width, height);
  const x = Math.floor((width - side) / 2);
  const y = Math.floor((height - side) / 2);
  const squareImg = width === height ? rawImg : rawImg.crop({ x, y, width: side, height: side });
  const png128 = squareImg.resize({ width: TARGET_PNG_SIZE, height: TARGET_PNG_SIZE, quality: "best" }).toPNG();
  const icoBuf = buildIcoFromNativeImage(squareImg, png128);

  const paths = getIconPaths(baseDir);
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.png, png128);
  fs.writeFileSync(paths.ico, icoBuf);
  safeUnlink(paths.svg);
  fs.writeFileSync(
    paths.meta,
    JSON.stringify(
      {
        mode: "custom",
        presetId: "custom",
        updatedAt: Date.now(),
        pngBytes: png128.length,
        icoBytes: icoBuf.length,
      },
      null,
      2
    ),
    "utf8"
  );
  return getDeviceIconState({ baseDir });
}

module.exports = {
  PRESET_IDS,
  TARGET_PNG_SIZE,
  ICO_SIZES,
  buildMultiSizeIco,
  getDeviceIconState,
  setDeviceIconPreset,
  importCustomDeviceIcon,
  resetDeviceIcon,
};
