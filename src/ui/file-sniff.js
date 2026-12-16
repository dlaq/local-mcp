import { open } from "node:fs/promises";
import path from "node:path";

export const MAGIC_SNIFF_BYTES = 1024;
export const DEFAULT_SNIFF_BYTES = 4096;

export const TRANSCODABLE_IMAGE_MIME = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
});

export const PASSTHROUGH_IMAGE_MIME = Object.freeze({
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
});

export const ALL_IMAGE_MIME = Object.freeze({
  ...TRANSCODABLE_IMAGE_MIME,
  ...PASSTHROUGH_IMAGE_MIME,
});

export const VIDEO_MEDIA_MIME = Object.freeze({
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
});

export const AUDIO_MEDIA_MIME = Object.freeze({
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/opus",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
});

export const UNSUPPORTED_MEDIA_MIME = Object.freeze({
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".rmvb": "application/vnd.rn-realmedia-vbr",
  ".rm": "application/vnd.rn-realmedia",
  ".vob": "video/dvd",
  ".3gp": "video/3gpp",
  ".wma": "audio/x-ms-wma",
  ".ape": "audio/ape",
});

export const AMBIGUOUS_MPEG_TS_EXTS = new Set([".ts", ".mts", ".m2ts"]);

const PNG_SIG_8 = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ASF_GUID = [
  0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
  0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
];
const OLE2_SIG = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function matchBytesAt(buf, offset, sig) {
  if (!Buffer.isBuffer(buf) || offset < 0 || offset + sig.length > buf.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Read up to maxBytes from the beginning of a file without loading the entire file.
 */
export async function readFileHead(filePath, maxBytes = DEFAULT_SNIFF_BYTES) {
  const cap = Math.max(0, Number(maxBytes) || 0);
  if (cap === 0) return Buffer.alloc(0);
  let fh = null;
  try {
    fh = await open(filePath, "r");
    const buf = Buffer.allocUnsafe(cap);
    const { bytesRead } = await fh.read(buf, 0, cap, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh?.close?.().catch(() => {});
  }
}

/**
 * Classify a file extension alone without reading file bytes.
 * Ambiguous extensions (.ts/.mts/.m2ts) are left as "other" until content sniffing confirms MPEG-TS.
 */
export function classifyExtensionMedia(filePath) {
  const raw = String(filePath || "").trim();
  const ext =
    raw.startsWith(".") && !raw.includes("/") && !raw.includes("\\") && raw.indexOf(".", 1) === -1
      ? raw.toLowerCase()
      : path.extname(raw).toLowerCase();
  if (TRANSCODABLE_IMAGE_MIME[ext]) {
    return {
      category: "image",
      ext,
      mime: TRANSCODABLE_IMAGE_MIME[ext],
      transcodableImage: true,
    };
  }
  if (PASSTHROUGH_IMAGE_MIME[ext]) {
    return {
      category: "image",
      ext,
      mime: PASSTHROUGH_IMAGE_MIME[ext],
      transcodableImage: false,
    };
  }
  if (VIDEO_MEDIA_MIME[ext]) {
    return {
      category: "video",
      ext,
      mime: VIDEO_MEDIA_MIME[ext],
      transcodableImage: false,
    };
  }
  if (AUDIO_MEDIA_MIME[ext]) {
    return {
      category: "audio",
      ext,
      mime: AUDIO_MEDIA_MIME[ext],
      transcodableImage: false,
    };
  }
  if (UNSUPPORTED_MEDIA_MIME[ext]) {
    return {
      category: "unsupported_media",
      ext,
      mime: UNSUPPORTED_MEDIA_MIME[ext],
      transcodableImage: false,
    };
  }
  return {
    category: "other",
    ext,
    mime: "application/octet-stream",
    transcodableImage: false,
  };
}

/**
 * Check whether a buffer exhibits 188-byte MPEG-TS or 192-byte BDAV/M2TS 0x47 sync-byte periodicity.
 */
export function isMpegTsBuffer(buf) {
  if (!Buffer.isBuffer(buf)) return "";
  if (
    buf.length >= 189 &&
    buf[0] === 0x47 &&
    buf[188] === 0x47 &&
    (buf.length < 377 || buf[376] === 0x47)
  ) {
    return "ts188";
  }
  if (
    buf.length >= 197 &&
    buf[4] === 0x47 &&
    buf[196] === 0x47 &&
    (buf.length < 389 || buf[388] === 0x47)
  ) {
    return "m2ts192";
  }
  return "";
}

function validateUtf8Bytes(buf, startOffset, truncated) {
  let i = startOffset;
  while (i < buf.length) {
    const b0 = buf[i];
    if (b0 <= 0x7f) {
      i += 1;
      continue;
    }
    let need = 0;
    if (b0 >= 0xc2 && b0 <= 0xdf) need = 2;
    else if (b0 >= 0xe0 && b0 <= 0xef) need = 3;
    else if (b0 >= 0xf0 && b0 <= 0xf4) need = 4;
    else return false;

    if (i + need > buf.length) {
      return Boolean(truncated);
    }
    const b1 = buf[i + 1];
    if (b1 < 0x80 || b1 > 0xbf) return false;
    if (need === 3) {
      if (b0 === 0xe0 && b1 < 0xa0) return false;
      if (b0 === 0xed && b1 > 0x9f) return false;
      if (buf[i + 2] < 0x80 || buf[i + 2] > 0xbf) return false;
    } else if (need === 4) {
      if (b0 === 0xf0 && b1 < 0x90) return false;
      if (b0 === 0xf4 && b1 > 0x8f) return false;
      if (buf[i + 2] < 0x80 || buf[i + 2] > 0xbf) return false;
      if (buf[i + 3] < 0x80 || buf[i + 3] > 0xbf) return false;
    }
    i += need;
  }
  return true;
}

function tryDecodeGb18030(buf, startOffset, truncated) {
  try {
    const decoder = new TextDecoder("gb18030", { fatal: true });
    let slice = startOffset > 0 ? buf.subarray(startOffset) : buf;
    if (truncated && slice.length > 4) {
      for (let trim = 0; trim <= 3; trim += 1) {
        try {
          decoder.decode(trim > 0 ? slice.subarray(0, slice.length - trim) : slice);
          return true;
        } catch {
          // Retry trimming up to 3 bytes for truncated multi-byte trailing char
        }
      }
      return false;
    }
    decoder.decode(slice);
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine whether a head buffer represents readable plain text (UTF-8 or common legacy encoding)
 * without NUL bytes or excessive non-printable control characters.
 */
export function analyzePlainTextBuffer(buf, { totalSize = buf?.length ?? 0, strictUtf8 = false } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { isText: true, empty: true, hasNul: false, validUtf8: true, encoding: "utf-8", controlCount: 0 };
  }

  const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const startOffset = hasUtf8Bom ? 3 : 0;
  let controlCount = 0;

  for (let i = startOffset; i < buf.length; i += 1) {
    const b = buf[i];
    if (b === 0x00) {
      return { isText: false, empty: false, hasNul: true, validUtf8: false, encoding: "binary", controlCount: 1 };
    }
    if (b < 0x20) {
      if (b === 0x08 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d) continue;
      if (b === 0x1b && i + 1 < buf.length && (buf[i + 1] === 0x5b || buf[i + 1] === 0x5d || buf[i + 1] === 0x28)) {
        continue;
      }
      controlCount += 1;
    } else if (b === 0x7f) {
      controlCount += 1;
    }
  }

  const truncated = totalSize > buf.length;
  const tooManyControls = controlCount > 0 && (buf.length < 256 || controlCount / buf.length > 0.01);
  if (tooManyControls) {
    return { isText: false, empty: false, hasNul: false, validUtf8: false, encoding: "binary", controlCount };
  }

  const validUtf8 = validateUtf8Bytes(buf, startOffset, truncated);
  if (validUtf8) {
    return { isText: true, empty: false, hasNul: false, validUtf8: true, encoding: "utf-8", controlCount };
  }

  if (!strictUtf8 && !hasUtf8Bom && controlCount === 0 && tryDecodeGb18030(buf, startOffset, truncated)) {
    return { isText: true, empty: false, hasNul: false, validUtf8: false, encoding: "gb18030", controlCount: 0 };
  }

  return { isText: false, empty: false, hasNul: false, validUtf8: false, encoding: "binary", controlCount };
}

/**
 * Inspect magic header bytes for common raster images, PDFs, audio/video containers,
 * MPEG-TS streams, and binary archives/executables.
 */
export function detectMagicBytes(buf, ext = "") {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null;
  const normExt = String(ext || "").toLowerCase();

  if (
    (buf.length >= 8 && matchBytesAt(buf, 0, PNG_SIG_8)) ||
    (buf.length >= 4 && buf.length < 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
  ) {
    return { category: "image", mime: "image/png", format: "PNG", transcodableImage: true };
  }

  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { category: "image", mime: "image/jpeg", format: "JPEG", transcodableImage: true };
  }

  if (buf.length >= 4) {
    const head4 = buf.toString("ascii", 0, 4);
    const head6 = buf.length >= 6 ? buf.toString("ascii", 0, 6) : "";
    if (head6 === "GIF87a" || head6 === "GIF89a" || (buf.length < 6 && head4 === "GIF8")) {
      return { category: "image", mime: "image/gif", format: "GIF", transcodableImage: false };
    }
    if (head4 === "RIFF" && buf.length >= 12) {
      const sub = buf.toString("ascii", 8, 12);
      if (sub === "WEBP") {
        return { category: "image", mime: "image/webp", format: "WEBP", transcodableImage: false };
      }
      if (sub === "AVI ") {
        return { category: "unsupported_media", mime: "video/x-msvideo", format: "AVI", transcodableImage: false };
      }
      if (sub === "WAVE") {
        return { category: "audio", mime: "audio/wav", format: "WAV", transcodableImage: false };
      }
    }
  }

  if (
    buf[0] === 0x42 &&
    buf[1] === 0x4d &&
    ((buf.length >= 14 && buf.readUInt32LE(6) === 0 && buf.readUInt32LE(10) >= 14 && buf.readUInt32LE(2) >= 14) ||
      (normExt === ".bmp" && buf.includes(0x00)))
  ) {
    return { category: "image", mime: "image/bmp", format: "BMP", transcodableImage: false };
  }

  if (
    buf.length >= 6 &&
    buf[0] === 0x00 &&
    buf[1] === 0x00 &&
    (buf[2] === 0x01 || buf[2] === 0x02) &&
    buf[3] === 0x00 &&
    buf.readUInt16LE(4) > 0
  ) {
    return { category: "image", mime: "image/x-icon", format: "ICO", transcodableImage: false };
  }

  const pdfOffset =
    buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  if (
    (buf.length >= pdfOffset + 5 && buf.toString("ascii", pdfOffset, pdfOffset + 5) === "%PDF-") ||
    (normExt === ".pdf" && buf.subarray(0, Math.min(buf.length, MAGIC_SNIFF_BYTES)).includes("%PDF-"))
  ) {
    return { category: "pdf", mime: "application/pdf", format: "PDF", transcodableImage: false };
  }

  if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp") {
    const boxSize = buf.readUInt32BE(0);
    if (boxSize < 12 || boxSize > 65536) {
      // Invalid or plain-text ftyp box size (e.g. leading ASCII spaces)
    } else {
      const brand = buf.toString("ascii", 8, 12);
    if (brand === "avif" || brand === "avis") {
      return { category: "image", mime: "image/avif", format: "AVIF", transcodableImage: false };
    }
    if (brand === "qt  ") {
      return { category: "video", mime: "video/quicktime", format: "MOV", transcodableImage: false };
    }
    if (brand === "M4A " || brand === "M4B " || brand === "M4P ") {
      return { category: "audio", mime: "audio/mp4", format: "M4A", transcodableImage: false };
    }
    if (brand.startsWith("3gp") || brand.startsWith("3g2")) {
      return { category: "unsupported_media", mime: "video/3gpp", format: "3GP", transcodableImage: false };
    }
    if (normExt === ".m4a") {
      return { category: "audio", mime: "audio/mp4", format: "M4A", transcodableImage: false };
    }
    if (normExt === ".mov") {
      return { category: "video", mime: "video/quicktime", format: "MOV", transcodableImage: false };
    }
      return {
        category: "video",
        mime: "video/mp4",
        format: normExt === ".m4v" ? "M4V" : "MP4",
        transcodableImage: false,
      };
    }
  }

  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const headLatin = buf.subarray(0, Math.min(buf.length, 128)).toString("latin1").toLowerCase();
    const isWebm = headLatin.includes("webm") || (!headLatin.includes("matroska") && normExt === ".webm");
    return isWebm
      ? { category: "video", mime: "video/webm", format: "WEBM", transcodableImage: false }
      : { category: "unsupported_media", mime: "video/x-matroska", format: "MKV", transcodableImage: false };
  }

  if (buf.length >= 4 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) {
    const headLatin = buf.subarray(0, Math.min(buf.length, 96)).toString("latin1");
    if (headLatin.includes("OpusHead")) {
      return { category: "audio", mime: "audio/opus", format: "OPUS", transcodableImage: false };
    }
    if (headLatin.includes("\x80theora") || normExt === ".ogv") {
      return { category: "video", mime: "video/ogg", format: "OGV", transcodableImage: false };
    }
    return { category: "audio", mime: "audio/ogg", format: "OGG", transcodableImage: false };
  }

  if (buf.length >= 4 && buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) {
    return { category: "audio", mime: "audio/flac", format: "FLAC", transcodableImage: false };
  }

  if (
    buf.length >= 10 &&
    buf[0] === 0x49 &&
    buf[1] === 0x44 &&
    buf[2] === 0x33 &&
    buf[3] <= 0x04 &&
    buf[4] === 0x00 &&
    (buf[6] & 0x80) === 0 &&
    (buf[7] & 0x80) === 0 &&
    (buf[8] & 0x80) === 0 &&
    (buf[9] & 0x80) === 0
  ) {
    return { category: "audio", mime: "audio/mpeg", format: "MP3", transcodableImage: false };
  }

  if (
    buf.length >= 4 &&
    buf[0] === 0xff &&
    (buf[1] & 0xf6) === 0xf0 &&
    ((buf[2] >> 2) & 0x0f) < 13
  ) {
    return { category: "audio", mime: "audio/aac", format: "AAC", transcodableImage: false };
  }

  if (
    buf.length >= 2 &&
    buf[0] === 0xff &&
    (buf[1] & 0xe0) === 0xe0 &&
    (buf[1] & 0x18) !== 0x08 &&
    (buf[1] & 0x06) !== 0x00 &&
    (buf.length < 4 || ((buf[2] & 0xf0) !== 0xf0 && (buf[2] & 0x0c) !== 0x0c))
  ) {
    return { category: "audio", mime: "audio/mpeg", format: "MP3", transcodableImage: false };
  }

  if (matchBytesAt(buf, 0, ASF_GUID)) {
    return normExt === ".wma"
      ? { category: "audio", mime: "audio/x-ms-wma", format: "WMA", transcodableImage: false }
      : { category: "unsupported_media", mime: "video/x-ms-wmv", format: "WMV", transcodableImage: false };
  }

  if (buf.length >= 4 && buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56 && buf[3] === 0x01) {
    return { category: "unsupported_media", mime: "video/x-flv", format: "FLV", transcodableImage: false };
  }

  if (buf.length >= 4 && buf[0] === 0x2e && buf[1] === 0x52 && buf[2] === 0x4d && buf[3] === 0x46) {
    return normExt === ".rm"
      ? { category: "unsupported_media", mime: "application/vnd.rn-realmedia", format: "RM", transcodableImage: false }
      : { category: "unsupported_media", mime: "application/vnd.rn-realmedia-vbr", format: "RMVB", transcodableImage: false };
  }

  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0xba) {
    return { category: "unsupported_media", mime: "video/dvd", format: "VOB", transcodableImage: false };
  }

  const tsKind = isMpegTsBuffer(buf);
  if (tsKind && normExt !== ".cts") {
    const plainCheck = analyzePlainTextBuffer(buf, { totalSize: buf.length, strictUtf8: true });
    if (!plainCheck.isText) {
      return {
        category: "video",
        mime: "video/mp2t",
        format: tsKind === "m2ts192" || normExt === ".m2ts" ? "M2TS" : normExt === ".mts" ? "MTS" : "TS",
        transcodableImage: false,
      };
    }
  }

  if (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06) || (buf[2] === 0x07 && buf[3] === 0x08))
  ) {
    return {
      category: "binary",
      mime: "application/zip",
      format: normExt ? normExt.slice(1).toUpperCase() : "ZIP",
      transcodableImage: false,
    };
  }

  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return { category: "binary", mime: "application/gzip", format: "GZIP", transcodableImage: false };
  }

  if (matchBytesAt(buf, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    return { category: "binary", mime: "application/x-7z-compressed", format: "7Z", transcodableImage: false };
  }

  if (matchBytesAt(buf, 0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
    return { category: "binary", mime: "application/vnd.rar", format: "RAR", transcodableImage: false };
  }

  if (matchBytesAt(buf, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) {
    return { category: "binary", mime: "application/x-xz", format: "XZ", transcodableImage: false };
  }

  if (matchBytesAt(buf, 0, [0x28, 0xb5, 0x2f, 0xfd])) {
    return { category: "binary", mime: "application/zstd", format: "ZSTD", transcodableImage: false };
  }

  if (matchBytesAt(buf, 0, [0x00, 0x61, 0x73, 0x6d])) {
    return { category: "binary", mime: "application/wasm", format: "WASM", transcodableImage: false };
  }

  if (matchBytesAt(buf, 0, [0x7f, 0x45, 0x4c, 0x46])) {
    return { category: "binary", mime: "application/x-elf", format: "ELF", transcodableImage: false };
  }

  if (buf.length >= 16 && buf.toString("ascii", 0, 16) === "SQLite format 3\0") {
    return { category: "binary", mime: "application/vnd.sqlite3", format: "SQLITE", transcodableImage: false };
  }

  if (matchBytesAt(buf, 0, OLE2_SIG)) {
    return {
      category: "binary",
      mime: "application/x-ole-storage",
      format: normExt ? normExt.slice(1).toUpperCase() : "OLE2",
      transcodableImage: false,
    };
  }

  if (buf.length >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOff = buf.readUInt32LE(0x3c);
    if ((peOff >= 64 && peOff + 4 <= buf.length && buf.toString("ascii", peOff, peOff + 4) === "PE\0\0") || buf.includes(0x00)) {
      return { category: "binary", mime: "application/vnd.microsoft.portable-executable", format: "PE", transcodableImage: false };
    }
  }

  return null;
}

/**
 * Sniff a file header buffer and classify it using magic bytes, SVG markup checks,
 * plain-text UTF-8/legacy encoding detection, and extension fallback rules.
 */
export function sniffFileBuffer(buf, { filePath = "", ext = "", size = buf?.length ?? 0 } = {}) {
  const safeBuf = Buffer.isBuffer(buf) ? buf : Buffer.alloc(0);
  const normExt = String(ext || path.extname(String(filePath || ""))).toLowerCase();
  const extClaim = classifyExtensionMedia(filePath || normExt);

  const magic = detectMagicBytes(safeBuf, normExt);
  if (magic) {
    return {
      ...magic,
      ext: normExt,
      sniffed: true,
      magicMatched: true,
      isText: false,
      isSvgText: false,
      encoding: "binary",
    };
  }

  if (normExt === ".svg") {
    const strictText = analyzePlainTextBuffer(safeBuf, { totalSize: size, strictUtf8: true });
    if (strictText.isText) {
      const headText = safeBuf.toString("utf8");
      const hasSvgTag = /<svg\b/i.test(headText) || (/^\s*(?:<\?xml\b|<!doctype\s+svg\b)/i.test(headText));
      if (hasSvgTag) {
        return {
          category: "image",
          ext: normExt,
          mime: "image/svg+xml",
          format: "SVG",
          transcodableImage: false,
          sniffed: true,
          magicMatched: false,
          isText: true,
          isSvgText: true,
          encoding: strictText.encoding,
        };
      }
      return {
        category: "text",
        ext: normExt,
        mime: "text/plain; charset=utf-8",
        transcodableImage: false,
        downgradedFrom: "image",
        sniffed: true,
        magicMatched: false,
        isText: true,
        isSvgText: false,
        encoding: strictText.encoding,
      };
    }
    return {
      category: "binary",
      ext: normExt,
      mime: "application/octet-stream",
      format: "SVG",
      transcodableImage: false,
      sniffed: true,
      magicMatched: false,
      isText: false,
      isSvgText: false,
      encoding: "binary",
    };
  }

  if (extClaim.category !== "other" || normExt === ".pdf") {
    const strictText = analyzePlainTextBuffer(safeBuf, { totalSize: size, strictUtf8: true });
    if (strictText.isText) {
      return {
        category: "text",
        ext: normExt,
        mime: "text/plain; charset=utf-8",
        transcodableImage: false,
        downgradedFrom: normExt === ".pdf" ? "pdf" : extClaim.category,
        sniffed: true,
        magicMatched: false,
        isText: true,
        isSvgText: false,
        encoding: strictText.encoding,
      };
    }
    if (normExt === ".pdf") {
      return {
        category: "pdf",
        ext: normExt,
        mime: "application/pdf",
        format: "PDF",
        transcodableImage: false,
        sniffed: true,
        magicMatched: false,
        isText: false,
        isSvgText: false,
        encoding: "binary",
      };
    }
    return {
      ...extClaim,
      ext: normExt,
      sniffed: true,
      magicMatched: false,
      isText: false,
      isSvgText: false,
      encoding: "binary",
    };
  }

  const textCheck = analyzePlainTextBuffer(safeBuf, { totalSize: size, strictUtf8: false });
  if (textCheck.isText) {
    return {
      category: "text",
      ext: normExt,
      mime: "text/plain; charset=utf-8",
      transcodableImage: false,
      sniffed: true,
      magicMatched: false,
      isText: true,
      isSvgText: false,
      encoding: textCheck.encoding,
    };
  }

  return {
    category: "binary",
    ext: normExt,
    mime: "application/octet-stream",
    format: normExt ? normExt.slice(1).toUpperCase() : "",
    transcodableImage: false,
    sniffed: true,
    magicMatched: false,
    isText: false,
    isSvgText: false,
    encoding: "binary",
  };
}

/**
 * Read the leading bytes of a workspace file and classify it by content and magic headers.
 */
export async function sniffWorkspaceFile(filePath, { size, maxBytes = DEFAULT_SNIFF_BYTES } = {}) {
  const head = await readFileHead(filePath, maxBytes);
  const effectiveSize = Number.isFinite(size) ? size : head.length;
  return sniffFileBuffer(head, { filePath, size: effectiveSize });
}
