import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { isUuid } from "../agents/providers/bin-resolve.js";
import { isPathInside } from "../core/config.js";
import {
  ALL_IMAGE_MIME,
  AUDIO_MEDIA_MIME,
  classifyExtensionMedia,
  detectMagicBytes,
  PASSTHROUGH_IMAGE_MIME,
  readFileHead,
  sniffWorkspaceFile,
  TRANSCODABLE_IMAGE_MIME,
  UNSUPPORTED_MEDIA_MIME,
  VIDEO_MEDIA_MIME,
} from "./file-sniff.js";

const require = createRequire(import.meta.url);

export {
  ALL_IMAGE_MIME,
  AUDIO_MEDIA_MIME,
  PASSTHROUGH_IMAGE_MIME,
  TRANSCODABLE_IMAGE_MIME,
  UNSUPPORTED_MEDIA_MIME,
  VIDEO_MEDIA_MIME,
};

export const PREVIEW_TRANSCODE_THRESHOLD_BYTES = 512 * 1024;
export const DEFAULT_PREVIEW_MAX_WIDTH = 1600;
export const MIN_PREVIEW_MAX_WIDTH = 64;
export const MAX_PREVIEW_MAX_WIDTH = 4096;
export const DEFAULT_PREVIEW_WEBP_QUALITY = 82;
export const DEFAULT_IMG_CACHE_MAX_BYTES = 100 * 1024 * 1024;
export const MAX_TRANSCODE_SOURCE_BYTES = 50 * 1024 * 1024;
export const MAX_PASSTHROUGH_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_TRANSCODE_PIXELS = 48_000_000;

/**
 * Classify a workspace file extension into a media category and MIME type.
 */
export function classifyWorkspaceMedia(filePath) {
  return classifyExtensionMedia(filePath);
}

function clampPreviewMaxWidth(rawWidth) {
  if (rawWidth === null || rawWidth === undefined || rawWidth === "") {
    return DEFAULT_PREVIEW_MAX_WIDTH;
  }
  const num = Number(rawWidth);
  if (!Number.isFinite(num)) return DEFAULT_PREVIEW_MAX_WIDTH;
  return Math.min(MAX_PREVIEW_MAX_WIDTH, Math.max(MIN_PREVIEW_MAX_WIDTH, Math.round(num)));
}

function formatExtensionLabel(ext, mime) {
  if (ext === ".jpg" || ext === ".jpeg" || mime === "image/jpeg") return "jpeg";
  if (ext === ".svg" || mime === "image/svg+xml") return "svg";
  if (ext.startsWith(".")) return ext.slice(1);
  return "raw";
}

function buildContentDisposition(name, inline) {
  const safeFallbackName = String(name || "file")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
  const mode = inline ? "inline" : "attachment";
  return `${mode}; filename="${safeFallbackName}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * Inspect PNG header dimensions and detect whether APNG acTL chunk precedes IDAT.
 */
export function parsePngMeta(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== PNG_SIG[i]) return null;
  }
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  let isAnimated = false;
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.toString("ascii", offset + 4, offset + 8);
    if (chunkType === "acTL") {
      isAnimated = true;
      break;
    }
    if (chunkType === "IDAT" || chunkType === "IEND") break;
    const nextOffset = offset + 12 + chunkLen;
    if (nextOffset <= offset || nextOffset > buf.length) break;
    offset = nextOffset;
  }
  return { width, height, isAnimated };
}

/**
 * Inspect JPEG SOF markers to obtain pixel dimensions before full WASM decode.
 */
export function parseJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7 && offset + 7 <= buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segLen;
  }
  return null;
}

function detectImageSignature(buf) {
  const magic = detectMagicBytes(buf);
  if (!magic || magic.category !== "image") return "";
  if (magic.mime === "image/png") return "png";
  if (magic.mime === "image/jpeg") return "jpeg";
  if (magic.mime === "image/gif") return "gif";
  if (magic.mime === "image/webp") return "webp";
  return "";
}

let wasmCodecsPromise = null;

async function loadWasmCodecs() {
  if (!wasmCodecsPromise) {
    wasmCodecsPromise = (async () => {
      const [
        pngMod,
        jpegMod,
        resizeMod,
        webpMod,
        { simd },
      ] = await Promise.all([
        import("@jsquash/png/decode.js"),
        import("@jsquash/jpeg/decode.js"),
        import("@jsquash/resize"),
        import("@jsquash/webp/encode.js"),
        import("wasm-feature-detect"),
      ]);

      const useSimd = await simd().catch(() => false);
      const pngWasmPath = require.resolve("@jsquash/png/codec/pkg/squoosh_png_bg.wasm");
      const jpegWasmPath = require.resolve("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm");
      const resizeWasmPath = require.resolve("@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm");
      const webpWasmPath = require.resolve(
        useSimd
          ? "@jsquash/webp/codec/enc/webp_enc_simd.wasm"
          : "@jsquash/webp/codec/enc/webp_enc.wasm"
      );

      const [pngBytes, jpegBytes, resizeBytes, webpBytes] = await Promise.all([
        readFile(pngWasmPath),
        readFile(jpegWasmPath),
        readFile(resizeWasmPath),
        readFile(webpWasmPath),
      ]);

      const [pngWasm, jpegWasm, resizeWasm, webpWasm] = await Promise.all([
        WebAssembly.compile(pngBytes),
        WebAssembly.compile(jpegBytes),
        WebAssembly.compile(resizeBytes),
        WebAssembly.compile(webpBytes),
      ]);

      await Promise.all([
        pngMod.init(pngWasm),
        jpegMod.init(jpegWasm),
        resizeMod.initResize(resizeWasm),
        webpMod.init(webpWasm),
      ]);

      return {
        decodePng: pngMod.default,
        decodeJpeg: jpegMod.default,
        resizeImage: resizeMod.default,
        encodeWebp: webpMod.default,
      };
    })().catch((err) => {
      wasmCodecsPromise = null;
      throw err;
    });
  }
  return wasmCodecsPromise;
}

let transcodeQueueTail = Promise.resolve();

function enqueueTranscode(task) {
  const run = transcodeQueueTail.then(task, task);
  transcodeQueueTail = run.then(
    () => {},
    () => {}
  );
  return run;
}

const WORKER_SCRIPT_URL = new URL("./media-transcode-worker.js", import.meta.url);
const WORKER_IDLE_TTL_MS = 300_000;
let transcodeWorker = null;
let transcodeWorkerIdleTimer = null;
let transcodeWorkerSeq = 0;
const transcodeWorkerPending = new Map();

function clearWorkerIdleTimer() {
  if (transcodeWorkerIdleTimer) {
    clearTimeout(transcodeWorkerIdleTimer);
    transcodeWorkerIdleTimer = null;
  }
}

function scheduleWorkerIdleShutdown() {
  clearWorkerIdleTimer();
  if (!transcodeWorker || transcodeWorkerPending.size > 0) return;
  transcodeWorkerIdleTimer = setTimeout(() => {
    transcodeWorkerIdleTimer = null;
    if (transcodeWorker && transcodeWorkerPending.size === 0) {
      const w = transcodeWorker;
      transcodeWorker = null;
      void w.terminate().catch(() => {});
    }
  }, WORKER_IDLE_TTL_MS);
  if (typeof transcodeWorkerIdleTimer.unref === "function") {
    transcodeWorkerIdleTimer.unref();
  }
}

function rejectAllWorkerPending(err) {
  for (const [, entry] of transcodeWorkerPending.entries()) {
    entry.reject(err);
  }
  transcodeWorkerPending.clear();
}

function getTranscodeWorker() {
  if (transcodeWorker) return transcodeWorker;
  const worker = new Worker(WORKER_SCRIPT_URL, { type: "module" });
  worker.on("message", (msg) => {
    const entry = transcodeWorkerPending.get(msg?.id);
    if (!entry) return;
    transcodeWorkerPending.delete(msg.id);
    if (transcodeWorkerPending.size === 0) {
      worker.unref();
      scheduleWorkerIdleShutdown();
    }
    if (msg.ok) {
      entry.resolve(msg);
    } else {
      entry.reject(new Error(msg.error || "Worker transcode failed"));
    }
  });
  worker.on("error", (err) => {
    clearWorkerIdleTimer();
    if (transcodeWorker === worker) transcodeWorker = null;
    rejectAllWorkerPending(err);
  });
  worker.on("exit", (code) => {
    clearWorkerIdleTimer();
    if (transcodeWorker === worker) transcodeWorker = null;
    if (transcodeWorkerPending.size > 0) {
      rejectAllWorkerPending(new Error(`Transcode worker exited (${code})`));
    }
  });
  worker.unref();
  transcodeWorker = worker;
  return worker;
}

function transcodeInWorker({ srcBuf, format, maxWidth, quality }) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = getTranscodeWorker();
    } catch (err) {
      reject(err);
      return;
    }
    clearWorkerIdleTimer();
    const id = ++transcodeWorkerSeq;
    transcodeWorkerPending.set(id, { resolve, reject });
    const copy = new Uint8Array(srcBuf.length);
    copy.set(srcBuf);
    try {
      worker.postMessage({ id, bytes: copy, format, maxWidth, quality }, [copy.buffer]);
    } catch (err) {
      transcodeWorkerPending.delete(id);
      if (transcodeWorkerPending.size === 0) {
        worker.unref();
        scheduleWorkerIdleShutdown();
      }
      reject(err);
    }
  });
}

/**
 * Transcode a PNG or JPEG buffer into a resized WebP preview preserving alpha.
 */
export async function transcodeToWebpPreview(
  srcBuf,
  {
    maxWidth = DEFAULT_PREVIEW_MAX_WIDTH,
    quality = DEFAULT_PREVIEW_WEBP_QUALITY,
    expectedFormat = "",
  } = {}
) {
  if (!Buffer.isBuffer(srcBuf) || srcBuf.length === 0) {
    throw new Error("Empty image buffer");
  }
  const sig = detectImageSignature(srcBuf);
  if (sig === "gif" || sig === "webp") {
    return {
      skipped: true,
      reason: `signature_${sig}`,
      mime: sig === "gif" ? "image/gif" : "image/webp",
      format: sig,
    };
  }
  const format = sig || expectedFormat;
  if (format !== "png" && format !== "jpeg") {
    throw new Error(`Unsupported raster signature for transcode: ${format || "unknown"}`);
  }

  if (format === "png") {
    const pngMeta = parsePngMeta(srcBuf);
    if (!pngMeta || pngMeta.width <= 0 || pngMeta.height <= 0) {
      throw new Error("Invalid PNG header");
    }
    if (pngMeta.isAnimated) {
      return {
        skipped: true,
        reason: "animated_png",
        mime: "image/png",
        format: "png",
      };
    }
    if (pngMeta.width * pngMeta.height > MAX_TRANSCODE_PIXELS) {
      throw new Error(`Image pixel count exceeds limit (${pngMeta.width}x${pngMeta.height})`);
    }
  } else {
    const jpgMeta = parseJpegDimensions(srcBuf);
    if (jpgMeta && jpgMeta.width * jpgMeta.height > MAX_TRANSCODE_PIXELS) {
      throw new Error(`Image pixel count exceeds limit (${jpgMeta.width}x${jpgMeta.height})`);
    }
  }

  try {
    const workerRes = await transcodeInWorker({ srcBuf, format, maxWidth, quality });
    const outBuf = Buffer.from(workerRes.bytes);
    if (detectImageSignature(outBuf) !== "webp") {
      throw new Error("WebP encoder produced invalid output");
    }
    return {
      skipped: false,
      buffer: outBuf,
      format: "webp",
      mime: "image/webp",
      width: workerRes.width,
      height: workerRes.height,
      originalWidth: workerRes.originalWidth,
      originalHeight: workerRes.originalHeight,
      originalType: workerRes.originalType || (format === "png" ? "image/png" : "image/jpeg"),
    };
  } catch {
    // Fallback to in-process WASM if worker thread cannot initialize.
  }

  return enqueueTranscode(async () => {
    const codecs = await loadWasmCodecs();
    const arrayBuf = srcBuf.buffer.slice(srcBuf.byteOffset, srcBuf.byteOffset + srcBuf.byteLength);
    const decoded =
      format === "png"
        ? await codecs.decodePng(arrayBuf)
        : await codecs.decodeJpeg(arrayBuf, { preserveOrientation: true });

    if (!decoded || !decoded.width || !decoded.height || !decoded.data?.length) {
      throw new Error("Decoded image data is empty");
    }
    if (decoded.width * decoded.height > MAX_TRANSCODE_PIXELS) {
      throw new Error(`Decoded pixel count exceeds limit (${decoded.width}x${decoded.height})`);
    }

    const origWidth = decoded.width;
    const origHeight = decoded.height;
    const longEdge = Math.max(origWidth, origHeight);
    let working = decoded;
    let outWidth = origWidth;
    let outHeight = origHeight;

    if (longEdge > maxWidth) {
      const scale = maxWidth / longEdge;
      outWidth = Math.max(1, Math.round(origWidth * scale));
      outHeight = Math.max(1, Math.round(origHeight * scale));
      working = await codecs.resizeImage(decoded, {
        width: outWidth,
        height: outHeight,
        method: "triangle",
        premultiply: false,
        linearRGB: false,
      });
    }

    const encoded = await codecs.encodeWebp(working, {
      quality,
      method: 2,
      alpha_compression: 1,
      alpha_filtering: 1,
      alpha_quality: 100,
    });
    const outBuf = Buffer.from(encoded);
    if (detectImageSignature(outBuf) !== "webp") {
      throw new Error("WebP encoder produced invalid output");
    }

    return {
      skipped: false,
      buffer: outBuf,
      format: "webp",
      mime: "image/webp",
      width: outWidth,
      height: outHeight,
      originalWidth: origWidth,
      originalHeight: origHeight,
      originalType: format === "png" ? "image/png" : "image/jpeg",
    };
  });
}

/**
 * Build a stable cache key for (realpath, mtimeMs, size, maxWidth).
 */
export function buildImageCacheKey(realPath, mtimeMs, size, maxWidth) {
  const mtimeUs = Math.round((Number(mtimeMs) || 0) * 1000);
  const input = `${realPath}\0${mtimeUs}\0${Number(size) || 0}\0${Number(maxWidth) || DEFAULT_PREVIEW_MAX_WIDTH}\0v1`;
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Create a bounded disk LRU cache for transcoded WebP preview images.
 */
export function createImagePreviewCache({
  homeDir = "",
  cacheDir = "",
  maxBytes = DEFAULT_IMG_CACHE_MAX_BYTES,
} = {}) {
  const resolvedCacheDir =
    cacheDir ||
    process.env.LOCALMCP_IMG_CACHE_DIR ||
    path.join(homeDir || os.homedir(), ".local-mcp", "img-cache");
  const limitBytes = Math.max(1024, Number(maxBytes) || DEFAULT_IMG_CACHE_MAX_BYTES);

  const entries = new Map();
  let totalBytes = 0;
  let seqCounter = 0;
  let lastTimestampMs = 0;
  let initPromise = null;

  function nextStampMs() {
    const now = Date.now();
    lastTimestampMs = now > lastTimestampMs ? now : lastTimestampMs + 1;
    return lastTimestampMs;
  }

  async function ensureLoaded() {
    if (!initPromise) {
      initPromise = (async () => {
        await mkdir(resolvedCacheDir, { recursive: true });
        const names = await readdir(resolvedCacheDir).catch(() => []);
        const webpFiles = new Set(names.filter((n) => n.endsWith(".webp")));
        for (const name of names) {
          if (name.endsWith(".tmp")) {
            await rm(path.join(resolvedCacheDir, name), { force: true }).catch(() => {});
            continue;
          }
          if (name.endsWith(".json")) {
            const key = name.slice(0, -5);
            if (!webpFiles.has(`${key}.webp`)) {
              await rm(path.join(resolvedCacheDir, name), { force: true }).catch(() => {});
            }
            continue;
          }
          if (!name.endsWith(".webp")) continue;
          const key = name.slice(0, -5);
          const webpPath = path.join(resolvedCacheDir, name);
          const metaPath = path.join(resolvedCacheDir, `${key}.json`);
          try {
            const st = await stat(webpPath);
            if (!st.isFile() || st.size === 0) {
              await rm(webpPath, { force: true }).catch(() => {});
              await rm(metaPath, { force: true }).catch(() => {});
              continue;
            }
            let meta = {};
            try {
              meta = JSON.parse(await readFile(metaPath, "utf8"));
            } catch {}
            const accessMs = Math.max(Number(meta.lastAccessMs) || 0, Math.trunc(st.mtimeMs) || 0);
            lastTimestampMs = Math.max(lastTimestampMs, accessMs);
            seqCounter += 1;
            entries.set(key, {
              key,
              bytes: st.size,
              lastAccessMs: accessMs,
              seq: seqCounter,
              meta,
            });
            totalBytes += st.size;
          } catch {}
        }
        await evictIfNeeded("");
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  }

  async function evictIfNeeded(protectKey) {
    if (totalBytes <= limitBytes) return;
    const candidates = Array.from(entries.values())
      .filter((e) => e.key !== protectKey)
      .sort((a, b) => a.lastAccessMs - b.lastAccessMs || a.seq - b.seq);

    for (const victim of candidates) {
      if (totalBytes <= limitBytes) break;
      entries.delete(victim.key);
      totalBytes = Math.max(0, totalBytes - victim.bytes);
      await rm(path.join(resolvedCacheDir, `${victim.key}.webp`), { force: true }).catch(() => {});
      await rm(path.join(resolvedCacheDir, `${victim.key}.json`), { force: true }).catch(() => {});
    }
  }

  async function get(key) {
    await ensureLoaded();
    const entry = entries.get(key);
    if (!entry) return null;
    const webpPath = path.join(resolvedCacheDir, `${key}.webp`);
    try {
      const buffer = await readFile(webpPath);
      if (buffer.length === 0) {
        entries.delete(key);
        totalBytes = Math.max(0, totalBytes - entry.bytes);
        await rm(webpPath, { force: true }).catch(() => {});
        await rm(path.join(resolvedCacheDir, `${key}.json`), { force: true }).catch(() => {});
        return null;
      }
      const accessMs = nextStampMs();
      seqCounter += 1;
      entry.lastAccessMs = accessMs;
      entry.seq = seqCounter;
      const t = new Date(accessMs);
      await utimes(webpPath, t, t).catch(() => {});
      return { buffer, meta: entry.meta };
    } catch {
      entries.delete(key);
      totalBytes = Math.max(0, totalBytes - entry.bytes);
      return null;
    }
  }

  async function put(key, buffer, meta = {}) {
    await ensureLoaded();
    if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > limitBytes) {
      return false;
    }
    const prev = entries.get(key);
    if (prev) {
      totalBytes = Math.max(0, totalBytes - prev.bytes);
      entries.delete(key);
    }

    const webpPath = path.join(resolvedCacheDir, `${key}.webp`);
    const metaPath = path.join(resolvedCacheDir, `${key}.json`);
    const tmpWebp = path.join(resolvedCacheDir, `${key}.${process.pid}.${Date.now()}.webp.tmp`);
    const tmpMeta = path.join(resolvedCacheDir, `${key}.${process.pid}.${Date.now()}.json.tmp`);

    const accessMs = nextStampMs();
    seqCounter += 1;
    const storedMeta = {
      ...meta,
      size: buffer.length,
      lastAccessMs: accessMs,
    };

    try {
      await writeFile(tmpWebp, buffer);
      await writeFile(tmpMeta, JSON.stringify(storedMeta));
      await rename(tmpWebp, webpPath);
      await rename(tmpMeta, metaPath);
      const t = new Date(accessMs);
      await utimes(webpPath, t, t).catch(() => {});

      entries.set(key, {
        key,
        bytes: buffer.length,
        lastAccessMs: accessMs,
        seq: seqCounter,
        meta: storedMeta,
      });
      totalBytes += buffer.length;
      await evictIfNeeded(key);
      return true;
    } catch {
      await rm(tmpWebp, { force: true }).catch(() => {});
      await rm(tmpMeta, { force: true }).catch(() => {});
      return false;
    }
  }

  async function stats() {
    await ensureLoaded();
    return {
      cacheDir: resolvedCacheDir,
      maxBytes: limitBytes,
      totalBytes,
      entryCount: entries.size,
      keys: Array.from(entries.keys()),
    };
  }

  return {
    cacheDir: resolvedCacheDir,
    maxBytes: limitBytes,
    get,
    put,
    stats,
  };
}

/**
 * Parse an HTTP Range header against a known total file size.
 */
export function parseByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== "string" || !rangeHeader.trim()) {
    return { type: "none" };
  }
  const trimmed = rangeHeader.trim();
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx <= 0) return { type: "ignore" };
  const unit = trimmed.slice(0, eqIdx).trim().toLowerCase();
  if (unit !== "bytes") return { type: "ignore" };

  const spec = trimmed.slice(eqIdx + 1).trim();
  if (!spec) return { type: "unsatisfiable" };
  if (spec.includes(",")) {
    return { type: "ignore" };
  }

  const dashIdx = spec.indexOf("-");
  if (dashIdx < 0) return { type: "unsatisfiable" };
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();

  if (totalSize <= 0) {
    return { type: "unsatisfiable" };
  }

  if (startRaw === "") {
    if (!/^\d+$/.test(endRaw)) return { type: "unsatisfiable" };
    const suffixLen = Number(endRaw);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { type: "unsatisfiable" };
    }
    const start = Math.max(0, totalSize - suffixLen);
    return { type: "partial", start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(startRaw)) return { type: "unsatisfiable" };
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { type: "unsatisfiable" };
  }

  if (endRaw === "") {
    return { type: "partial", start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(endRaw)) return { type: "unsatisfiable" };
  const rawEnd = Number(endRaw);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { type: "unsatisfiable" };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return { type: "partial", start, end };
}

function buildStrongEtag(parts) {
  const digest = createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
  return `"${digest}"`;
}

function isIfNoneMatchHit(ifNoneMatchHeader, etag) {
  if (typeof ifNoneMatchHeader !== "string" || !ifNoneMatchHeader.trim()) return false;
  const target = etag.replace(/^W\//i, "").trim();
  for (const raw of ifNoneMatchHeader.split(",")) {
    const candidate = raw.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    if (candidate.replace(/^W\//i, "").trim() === target) return true;
  }
  return false;
}

function shouldRespectIfRange(ifRangeHeader, etag, mtimeMs) {
  if (typeof ifRangeHeader !== "string" || !ifRangeHeader.trim()) return true;
  const raw = ifRangeHeader.trim();
  if (raw.startsWith('"') || raw.startsWith('W/"')) {
    return raw.replace(/^W\//i, "") === etag.replace(/^W\//i, "");
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return Math.trunc(mtimeMs / 1000) * 1000 <= parsed;
  }
  return false;
}

/**
 * Describe a workspace file for /api/ui/workspace/file metadata response.
 */
export function buildWorkspaceMediaDescriptor({ realPath, name, st, media = null }) {
  const resolvedMedia = media || classifyWorkspaceMedia(realPath);
  const encPath = encodeURIComponent(realPath);
  const versionStamp = Math.trunc(st.mtimeMs || 0);
  const downloadUrl = `/api/ui/workspace/file-raw?path=${encPath}&mode=raw&download=1`;

  if (resolvedMedia.category === "image") {
    const maxAllowed = resolvedMedia.transcodableImage ? MAX_TRANSCODE_SOURCE_BYTES : MAX_PASSTHROUGH_IMAGE_BYTES;
    if (st.size > maxAllowed) {
      return {
        ok: true,
        kind: "download",
        reason: "too_large",
        name,
        path: realPath,
        mime: resolvedMedia.mime,
        size: st.size,
        mtimeMs: st.mtimeMs,
        downloadUrl,
      };
    }
    const willTranscodePreview = Boolean(
      resolvedMedia.transcodableImage && st.size > PREVIEW_TRANSCODE_THRESHOLD_BYTES
    );
    return {
      ok: true,
      kind: "image",
      name,
      path: realPath,
      mime: resolvedMedia.mime,
      size: st.size,
      mtimeMs: st.mtimeMs,
      willTranscodePreview,
      previewMaxWidth: DEFAULT_PREVIEW_MAX_WIDTH,
      previewUrl: `/api/ui/workspace/file-raw?path=${encPath}&mode=preview&w=${DEFAULT_PREVIEW_MAX_WIDTH}&v=${versionStamp}`,
      rawUrl: `/api/ui/workspace/file-raw?path=${encPath}&mode=raw&v=${versionStamp}`,
      downloadUrl,
    };
  }

  if (resolvedMedia.category === "video" || resolvedMedia.category === "audio") {
    return {
      ok: true,
      kind: resolvedMedia.category,
      name,
      path: realPath,
      mime: resolvedMedia.mime,
      size: st.size,
      mtimeMs: st.mtimeMs,
      streamUrl: `/api/ui/workspace/file-raw?path=${encPath}&mode=raw&v=${versionStamp}`,
      downloadUrl,
    };
  }

  if (resolvedMedia.category === "unsupported_media") {
    return {
      ok: true,
      kind: "download",
      reason: "unsupported_media",
      mediaFormat: resolvedMedia.format || resolvedMedia.ext.slice(1).toUpperCase(),
      name,
      path: realPath,
      mime: resolvedMedia.mime,
      size: st.size,
      mtimeMs: st.mtimeMs,
      downloadUrl,
    };
  }

  if (resolvedMedia.category === "pdf" || resolvedMedia.category === "binary") {
    return {
      ok: true,
      kind: "download",
      reason: "binary",
      ...(resolvedMedia.format ? { mediaFormat: resolvedMedia.format } : {}),
      name,
      path: realPath,
      mime: resolvedMedia.mime,
      size: st.size,
      mtimeMs: st.mtimeMs,
      downloadUrl,
    };
  }

  return null;
}

/**
 * Sniff file contents and resolve either a media/binary descriptor or null for text preview.
 */
export async function resolveWorkspaceMediaDescriptor({
  realPath,
  name,
  st,
  maxTextPreviewBytes = 512 * 1024,
}) {
  const sniff = await sniffWorkspaceFile(realPath, { size: st.size });
  if (sniff.isSvgText && st.size <= maxTextPreviewBytes) {
    return { descriptor: null, sniff };
  }
  if (sniff.category === "text") {
    return { descriptor: null, sniff };
  }
  return {
    descriptor: buildWorkspaceMediaDescriptor({ realPath, name, st, media: sniff }),
    sniff,
  };
}

/**
 * Stream workspace file bytes, WebP preview, SVG sandboxed inline, or HTTP 206 Range media.
 */
const BLOCKED_ATTACHMENT_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  "auth.json",
  "config.json",
  "settings.json",
  "secrets.json",
]);

/**
 * Resolve a read-only workspace media path OR an explicitly trusted user-session upload directory
 * (such as Antigravity brain .user_uploaded or LocalMCP attachments) without weakening root boundaries.
 */
export async function resolveWorkspaceOrSessionMediaPath(
  config,
  rawPath,
  { cwd = "", homeDir = os.homedir() } = {}
) {
  const raw = String(rawPath || "").trim();
  if (!raw) throw new Error("Missing path");
  const normalizedRawPath =
    process.platform === "win32" && /^\/[a-zA-Z]:[\\/]/.test(raw) ? raw.slice(1) : raw;
  let targetInput = normalizedRawPath;
  if (cwd && !path.isAbsolute(normalizedRawPath)) {
    const baseDir = await config.resolveAllowedPath(cwd, { mustExist: true, accessMode: "read" });
    targetInput = path.resolve(baseDir, normalizedRawPath);
  }
  try {
    return await config.resolveAllowedPath(targetInput, { mustExist: true, accessMode: "read" });
  } catch (workspaceErr) {
    if (!path.isAbsolute(targetInput)) throw workspaceErr;
    const realTarget = await realpath(targetInput).catch(() => "");
    if (!realTarget) throw workspaceErr;
    const st = await stat(realTarget).catch(() => null);
    if (!st || !st.isFile()) throw workspaceErr;

    const base = path.basename(realTarget).toLowerCase();
    if (
      BLOCKED_ATTACHMENT_BASENAMES.has(base) ||
      /\.(?:sqlite\d*|db|pem|key|p12|pfx)$/i.test(base)
    ) {
      throw workspaceErr;
    }

    const realHome = await realpath(homeDir).catch(() => path.resolve(homeDir));
    const agBrainReal = await realpath(path.join(realHome, ".gemini", "antigravity", "brain")).catch(() => "");
    if (agBrainReal && isPathInside(agBrainReal, realTarget)) {
      const rel = path.relative(agBrainReal, realTarget);
      const parts = rel.split(path.sep).filter(Boolean);
      if (parts.length >= 3 && isUuid(parts[0]) && (parts[1] === ".user_uploaded" || parts[1] === "scratch")) {
        return realTarget;
      }
      if (
        parts.length >= 5 &&
        isUuid(parts[0]) &&
        parts[1] === ".system_generated" &&
        parts[2] === "logs" &&
        parts[3] === "media"
      ) {
        return realTarget;
      }
      if (
        parts.length >= 2 &&
        isUuid(parts[0]) &&
        !parts[1].startsWith(".") &&
        !parts.some((seg) => seg === ".system_generated")
      ) {
        return realTarget;
      }
    }

    const trustedAttachmentDirs = [
      path.join(realHome, ".local-mcp", "attachments"),
      path.join(realHome, ".dsh", "attachments"),
      path.join(realHome, ".dsh", "uploads"),
      path.join(realHome, ".codex", "attachments"),
      path.join(realHome, ".codex", "uploads"),
      path.join(realHome, ".codex", "images"),
    ];
    for (const dir of trustedAttachmentDirs) {
      const realTrusted = await realpath(dir).catch(() => "");
      if (realTrusted && isPathInside(realTrusted, realTarget)) {
        return realTarget;
      }
    }
    throw workspaceErr;
  }
}

export async function handleWorkspaceMediaRequest(
  req,
  res,
  url,
  { config, cache, securityHeaders, sendJson }
) {
  try {
    const rawPath = String(url.searchParams.get("path") || "").trim();
    const rawCwd = String(url.searchParams.get("cwd") || "").trim();
    if (!rawPath) {
      sendJson(res, 400, { ok: false, error: "Missing path" }, securityHeaders);
      return true;
    }
    const realPath = await resolveWorkspaceOrSessionMediaPath(config, rawPath, { cwd: rawCwd });
    return serveResolvedMediaFile(req, res, url, {
      realPath,
      displayName: path.basename(realPath),
      cache,
      securityHeaders,
      sendJson,
      isLegacyDownload: url.pathname === "/api/ui/workspace/download",
      allowDownload: true,
      allowInlinePdf: false,
      sandboxHtml: false,
    });
  } catch (err) {
    sendJson(res, 403, { ok: false, error: err.message || "Failed to read media file" }, securityHeaders);
    return true;
  }
}

export async function serveResolvedMediaFile(
  req,
  res,
  url,
  {
    realPath,
    displayName = "",
    cache = null,
    securityHeaders = {},
    sendJson,
    isLegacyDownload = false,
    allowDownload = true,
    allowInlinePdf = false,
    sandboxHtml = false,
  }
) {
  const inFlight = (cache && cache.__inFlight) || new Map();
  if (cache && !cache.__inFlight) cache.__inFlight = inFlight;
  try {
    const st = await stat(realPath);
    if (!st.isFile()) {
      sendJson(res, 400, { ok: false, error: "Target is not a file" }, securityHeaders);
      return true;
    }

    const name = displayName || path.basename(realPath);
    const ext = path.extname(name).toLowerCase();
    const media = await sniffWorkspaceFile(realPath, { size: st.size });
    const wantDownload =
      url.searchParams.get("download") === "1" ||
      (isLegacyDownload && url.searchParams.get("inline") !== "1" && url.searchParams.get("mode") !== "preview");
    if (wantDownload && !allowDownload) {
      sendJson(res, 403, { ok: false, error: "Downloads are disabled for this share" }, securityHeaders);
      return true;
    }
    const rawMode = String(url.searchParams.get("mode") || "").trim().toLowerCase();
    const isPreviewMode = !wantDownload && rawMode === "preview";
    const hasVersionParam = url.searchParams.has("v");
    const cacheControl = hasVersionParam
      ? "private, max-age=3600, must-revalidate"
      : "private, max-age=300, must-revalidate";
    const isHead = req.method === "HEAD";

    if (
      isPreviewMode &&
      media.category === "image" &&
      media.transcodableImage &&
      st.size > PREVIEW_TRANSCODE_THRESHOLD_BYTES &&
      st.size <= MAX_TRANSCODE_SOURCE_BYTES
    ) {
      const maxWidth = clampPreviewMaxWidth(url.searchParams.get("w"));
      const cacheKey = buildImageCacheKey(realPath, st.mtimeMs, st.size, maxWidth);
      const previewEtag = `"${cacheKey.slice(0, 24)}"`;

      let cached = await cache?.get(cacheKey);
      let cacheStatus = cached ? "HIT" : "MISS";

      if (cached && isIfNoneMatchHit(req.headers["if-none-match"], previewEtag)) {
        res.writeHead(304, {
          ...securityHeaders,
          ETag: previewEtag,
          "Cache-Control": cacheControl,
          "X-Original-Size": String(st.size),
          "X-Original-Type": cached.meta?.originalType || media.mime,
          "X-Preview-Format": "webp",
          "X-Preview-Size": String(cached.buffer.length),
          "X-Cache-Status": "HIT",
        });
        res.end();
        return true;
      }

      const headBytes = cached ? Buffer.alloc(0) : await readFileHead(realPath, 64).catch(() => Buffer.alloc(0));
      const headSig = detectImageSignature(headBytes);
      const bypassForNativeAnimated = !cached && (headSig === "gif" || headSig === "webp");

      if (!bypassForNativeAnimated) {

        let transcodeResult = null;
        let transcodeFailed = false;
        if (cached) {
          transcodeResult = {
            skipped: false,
            buffer: cached.buffer,
            format: "webp",
            mime: "image/webp",
            width: cached.meta?.width,
            height: cached.meta?.height,
            originalWidth: cached.meta?.originalWidth,
            originalHeight: cached.meta?.originalHeight,
            originalType: cached.meta?.originalType || media.mime,
          };
        } else {
          try {
            let job = inFlight.get(cacheKey);
            if (!job) {
              job = (async () => {
                const srcBuf = await readFile(realPath);
                const result = await transcodeToWebpPreview(srcBuf, {
                  maxWidth,
                  quality: DEFAULT_PREVIEW_WEBP_QUALITY,
                  expectedFormat: media.mime === "image/png" ? "png" : "jpeg",
                });
                if (!result.skipped && result.buffer) {
                  await cache?.put(cacheKey, result.buffer, {
                    originalSize: st.size,
                    originalType: result.originalType,
                    width: result.width,
                    height: result.height,
                    originalWidth: result.originalWidth,
                    originalHeight: result.originalHeight,
                  });
                }
                return result;
              })().finally(() => {
                inFlight.delete(cacheKey);
              });
              inFlight.set(cacheKey, job);
            }
            transcodeResult = await job;
          } catch {
            transcodeFailed = true;
          }
        }

        if (transcodeResult && !transcodeResult.skipped && transcodeResult.buffer) {
          const previewBuf = transcodeResult.buffer;
          if (isIfNoneMatchHit(req.headers["if-none-match"], previewEtag)) {
            res.writeHead(304, {
              ...securityHeaders,
              ETag: previewEtag,
              "Cache-Control": cacheControl,
              "X-Original-Size": String(st.size),
              "X-Original-Type": transcodeResult.originalType || media.mime,
              "X-Preview-Format": "webp",
              "X-Preview-Size": String(previewBuf.length),
              "X-Cache-Status": cacheStatus,
            });
            res.end();
            return true;
          }

          const outHeaders = {
            ...securityHeaders,
            "Content-Type": "image/webp",
            "Content-Length": String(previewBuf.length),
            "Content-Disposition": buildContentDisposition(`${path.parse(name).name}.webp`, true),
            ETag: previewEtag,
            "Cache-Control": cacheControl,
            "X-Original-Size": String(st.size),
            "X-Original-Type": transcodeResult.originalType || media.mime,
            "X-Preview-Format": "webp",
            "X-Preview-Size": String(previewBuf.length),
            "X-Cache-Status": cacheStatus,
          };
          if (transcodeResult.width && transcodeResult.height) {
            outHeaders["X-Preview-Width"] = String(transcodeResult.width);
            outHeaders["X-Preview-Height"] = String(transcodeResult.height);
          }
          if (transcodeResult.originalWidth && transcodeResult.originalHeight) {
            outHeaders["X-Original-Width"] = String(transcodeResult.originalWidth);
            outHeaders["X-Original-Height"] = String(transcodeResult.originalHeight);
          }
          res.writeHead(200, outHeaders);
          res.end(isHead ? undefined : previewBuf);
          return true;
        }

        if (transcodeFailed || transcodeResult?.skipped) {
          return streamRawFile(req, res, {
            realPath,
            name,
            st,
            media,
            wantDownload: false,
            isPreviewPassthrough: true,
            previewFallback: transcodeFailed,
            overrideMime: transcodeResult?.mime || "",
            cacheControl,
            securityHeaders,
          });
        }
      }
    }

    const isPdfInline = !wantDownload && allowInlinePdf && (ext === ".pdf" || media.mime === "application/pdf");
    const isHtmlTarget = ext === ".html" || ext === ".htm";
    const effectiveHeaders = { ...securityHeaders };
    if (isPdfInline) {
      effectiveHeaders["X-Frame-Options"] = "SAMEORIGIN";
    }
    if (isHtmlTarget && sandboxHtml) {
      effectiveHeaders["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
    }

    return streamRawFile(req, res, {
      realPath,
      name,
      st,
      media: isPdfInline ? { ...media, category: "pdf", mime: "application/pdf" } : media,
      wantDownload: wantDownload || (isHtmlTarget && sandboxHtml),
      isPreviewPassthrough: isPreviewMode,
      previewFallback: false,
      overrideMime: isPdfInline ? "application/pdf" : "",
      cacheControl,
      securityHeaders: effectiveHeaders,
    });
  } catch (err) {
    sendJson(res, 403, { ok: false, error: err.message || "Failed to read media file" }, securityHeaders);
    return true;
  }
}

function streamRawFile(
  req,
  res,
  {
    realPath,
    name,
    st,
    media,
    wantDownload,
    isPreviewPassthrough,
    previewFallback,
    overrideMime,
    cacheControl,
    securityHeaders,
  }
) {
  const isHead = req.method === "HEAD";
  const isInlineCategory =
    media.category === "image" ||
    media.category === "video" ||
    media.category === "audio" ||
    media.category === "pdf" ||
    media.category === "unsupported_media" ||
    media.category === "text";
  const effectiveMime = overrideMime || (media.category !== "other" ? media.mime : "application/octet-stream");
  const isSvgInline = !wantDownload && effectiveMime === "image/svg+xml";
  const contentType = wantDownload
    ? "application/octet-stream"
    : isSvgInline
      ? "image/svg+xml; charset=utf-8"
      : effectiveMime;

  const rawEtag = buildStrongEtag([realPath, String(st.size), String(Math.trunc(st.mtimeMs)), wantDownload ? "dl" : "raw"]);
  const lastModified = new Date(st.mtimeMs).toUTCString();

  const metaHeaders = {};
  if (media.category === "image") {
    metaHeaders["X-Original-Size"] = String(st.size);
    metaHeaders["X-Original-Type"] = effectiveMime;
    if (isPreviewPassthrough || !wantDownload) {
      metaHeaders["X-Preview-Format"] = formatExtensionLabel(media.ext, effectiveMime);
      metaHeaders["X-Preview-Size"] = String(st.size);
    }
    if (previewFallback) {
      metaHeaders["X-Preview-Fallback"] = "1";
    }
  }
  if (isSvgInline) {
    metaHeaders["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  }

  const baseHeaders = {
    ...securityHeaders,
    ...metaHeaders,
    "Accept-Ranges": "bytes",
    "Content-Type": contentType,
    "Content-Disposition": buildContentDisposition(name, !wantDownload && isInlineCategory),
    ETag: rawEtag,
    "Last-Modified": lastModified,
    "Cache-Control": wantDownload ? "no-cache" : cacheControl,
  };

  const rangeHeader = !wantDownload ? req.headers.range : undefined;
  if (!rangeHeader && isIfNoneMatchHit(req.headers["if-none-match"], rawEtag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return true;
  }

  const respectRange =
    Boolean(rangeHeader) && shouldRespectIfRange(req.headers["if-range"], rawEtag, st.mtimeMs);
  const parsedRange = respectRange ? parseByteRange(rangeHeader, st.size) : { type: "none" };

  if (parsedRange.type === "unsatisfiable") {
    res.writeHead(416, {
      ...securityHeaders,
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes */${st.size}`,
      "Content-Length": "0",
    });
    res.end();
    return true;
  }

  if (parsedRange.type === "partial") {
    const { start, end } = parsedRange;
    const chunkLen = end - start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${st.size}`,
      "Content-Length": String(chunkLen),
    });
    if (isHead) {
      res.end();
      return true;
    }
    pipeRangeStream(res, realPath, { start, end });
    return true;
  }

  res.writeHead(200, {
    ...baseHeaders,
    "Content-Length": String(st.size),
  });
  if (isHead || st.size === 0) {
    res.end();
    return true;
  }
  pipeRangeStream(res, realPath);
  return true;
}

function pipeRangeStream(res, filePath, rangeOpts = undefined) {
  const streamOpts = rangeOpts ? { ...rangeOpts, highWaterMark: 256 * 1024 } : { highWaterMark: 256 * 1024 };
  const stream = createReadStream(filePath, streamOpts);
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once("close", cleanup);
  stream.once("error", () => {
    res.removeListener("close", cleanup);
    try {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    } catch {}
  });
  stream.once("end", () => {
    res.removeListener("close", cleanup);
  });
  stream.pipe(res);
}
