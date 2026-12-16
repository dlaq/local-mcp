export const COMPRESS_THRESHOLD_BYTES = 250 * 1024;
export const COMPRESS_MAX_LONG_EDGE = 1920;
export const COMPRESS_QUALITY = 0.82;
export const UPLOAD_CONCURRENCY = 4;
export const SNIPPET_AUTO_COLLAPSE_CHARS = 3000;
export const MAX_CLIENT_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const STATIC_COMPRESSIBLE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg"]);
const STATIC_COMPRESSIBLE_EXTS = /\.(png|jpe?g)$/i;
const EXCLUDED_MIMES = new Set(["image/gif", "image/svg+xml", "image/webp"]);
const EXCLUDED_EXTS = /\.(gif|svg|webp)$/i;

export function shouldCompressStaticImage(file) {
  if (!file || typeof file !== "object") return false;
  const size = Number(file.size || 0);
  if (!Number.isFinite(size) || size <= COMPRESS_THRESHOLD_BYTES) return false;
  const mime = String(file.type || "").split(";")[0].trim().toLowerCase();
  const name = String(file.name || "").trim();
  if (EXCLUDED_MIMES.has(mime) || EXCLUDED_EXTS.test(name)) return false;
  if (STATIC_COMPRESSIBLE_MIMES.has(mime)) return true;
  if ((!mime || mime === "application/octet-stream") && STATIC_COMPRESSIBLE_EXTS.test(name)) {
    return true;
  }
  return false;
}

export function computeScaledDimensions(width, height, maxEdge = COMPRESS_MAX_LONG_EDGE) {
  const w = Number(width);
  const h = Number(height);
  const cap = Math.max(1, Number(maxEdge) || COMPRESS_MAX_LONG_EDGE);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { width: 1, height: 1, scaled: false };
  }
  const longSide = Math.max(w, h);
  if (longSide <= cap) {
    return { width: Math.round(w), height: Math.round(h), scaled: false };
  }
  const ratio = cap / longSide;
  return {
    width: Math.max(1, Math.round(w * ratio)),
    height: Math.max(1, Math.round(h * ratio)),
    scaled: true,
  };
}

export function buildCompressedFileName(originalName, outputMime = "image/webp") {
  const raw = String(originalName || "image").trim() || "image";
  const ext = outputMime === "image/jpeg" ? ".jpg" : ".webp";
  if (/\.[a-z0-9]{1,8}$/i.test(raw)) {
    return raw.replace(/\.[a-z0-9]{1,8}$/i, ext);
  }
  return `${raw}${ext}`;
}

export function shouldCollapsePastedText(text, threshold = SNIPPET_AUTO_COLLAPSE_CHARS) {
  return typeof text === "string" && text.length > threshold;
}

export function buildPastedSnippet(text, index = 1) {
  const content = String(text || "");
  const lines = content.split(/\r?\n/);
  const firstNonEmpty = lines.find((l) => l.trim().length > 0)?.trim() || "";
  const title = firstNonEmpty
    ? firstNonEmpty.length > 34
      ? `${firstNonEmpty.slice(0, 34)}...`
      : firstNonEmpty
    : `Snippet ${index}`;
  return {
    id: `snip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title,
    content,
    charCount: content.length,
    lineCount: lines.length,
    expanded: false,
  };
}

export function extractClipboardFiles(clipboardData) {
  const files = [];
  if (!clipboardData) return files;
  const items = clipboardData.items ? Array.from(clipboardData.items) : [];
  for (const item of items) {
    if (item && item.kind === "file" && typeof item.getAsFile === "function") {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length === 0 && clipboardData.files) {
    for (const f of Array.from(clipboardData.files)) {
      if (f) files.push(f);
    }
  }
  return files.map((f, idx) => {
    if (f.name) return f;
    const ext = f.type === "image/jpeg" ? "jpg" : f.type === "image/webp" ? "webp" : "png";
    try {
      return new File([f], `pasted-${Date.now()}-${idx + 1}.${ext}`, {
        type: f.type || "image/png",
        lastModified: Date.now(),
      });
    } catch {
      return f;
    }
  });
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob || null), mime, quality);
    } catch {
      resolve(null);
    }
  });
}

async function decodeImageElement(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file);
      return {
        width: bmp.width,
        height: bmp.height,
        draw: (ctx, w, h) => ctx.drawImage(bmp, 0, 0, w, h),
        close: () => bmp.close?.(),
      };
    } catch {}
  }
  if (typeof Image === "undefined" || typeof URL === "undefined") return null;
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = url;
    });
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      close: () => URL.revokeObjectURL(url),
    };
  } catch {
    URL.revokeObjectURL(url);
    return null;
  }
}

export async function runWithConcurrency(items, concurrency = UPLOAD_CONCURRENCY, worker) {
  const list = Array.isArray(items) ? items : Array.from(items || []);
  if (list.length === 0 || typeof worker !== "function") return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || UPLOAD_CONCURRENCY, list.length));
  const results = new Array(list.length);
  let cursor = 0;

  async function runWorker() {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = { status: "fulfilled", value: await worker(list[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function createRenderSurface(width, height) {
  if (typeof OffscreenCanvas === "function") {
    try {
      const oc = new OffscreenCanvas(width, height);
      const ctx = oc.getContext("2d", { alpha: true });
      if (ctx) {
        return {
          ctx,
          encode: (mime, quality) =>
            typeof oc.convertToBlob === "function"
              ? oc.convertToBlob({ type: mime, quality }).catch(() => null)
              : Promise.resolve(null),
        };
      }
    } catch {}
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      return {
        ctx,
        encode: (mime, quality) => canvasToBlob(canvas, mime, quality),
      };
    }
  }
  return null;
}

export async function compressImageFileForUpload(
  file,
  {
    maxEdge = COMPRESS_MAX_LONG_EDGE,
    quality = COMPRESS_QUALITY,
  } = {}
) {
  const origSize = Number(file?.size || 0);
  if (!shouldCompressStaticImage(file)) {
    return { file, compressed: false, originalSize: origSize, finalSize: origSize };
  }
  if (typeof OffscreenCanvas === "undefined" && typeof document === "undefined") {
    return { file, compressed: false, originalSize: origSize, finalSize: origSize };
  }
  const decoded = await decodeImageElement(file);
  if (!decoded) {
    return { file, compressed: false, originalSize: origSize, finalSize: origSize };
  }
  try {
    const dims = computeScaledDimensions(decoded.width, decoded.height, maxEdge);
    const surface = createRenderSurface(dims.width, dims.height);
    if (!surface) {
      return { file, compressed: false, originalSize: origSize, finalSize: origSize };
    }
    const { ctx } = surface;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    decoded.draw(ctx, dims.width, dims.height);

    let blob = await surface.encode("image/webp", quality);
    let outMime = "image/webp";
    if (!blob || blob.type !== "image/webp") {
      ctx.save();
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, dims.width, dims.height);
      ctx.restore();
      blob = await surface.encode("image/jpeg", quality);
      outMime = "image/jpeg";
    }

    if (!blob || blob.size === 0 || blob.size >= origSize) {
      return {
        file,
        compressed: false,
        originalSize: origSize,
        finalSize: origSize,
        width: decoded.width,
        height: decoded.height,
      };
    }

    const outName = buildCompressedFileName(file.name, outMime);
    const outFile = new File([blob], outName, {
      type: outMime,
      lastModified: Date.now(),
    });
    return {
      file: outFile,
      compressed: true,
      originalSize: origSize,
      finalSize: outFile.size,
      width: dims.width,
      height: dims.height,
    };
  } finally {
    decoded.close?.();
  }
}
