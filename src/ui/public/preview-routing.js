// Preview route classification and delimited table parsing aligned with JListFlow (up_amz 462f13b).

export const RASTER_IMAGE_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

export const IMAGE_MIME_BY_EXT = {
  ...RASTER_IMAGE_MIME_BY_EXT,
  ".svg": "image/svg+xml",
};

export const VIDEO_MIME_BY_EXT = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
};

export const AUDIO_MIME_BY_EXT = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
};

export const KNOWN_UNPREVIEWABLE_EXTS = new Set([
  ".doc", ".xls", ".ppt", ".rtf", ".odt", ".ods", ".odp",
  ".pages", ".numbers", ".key", ".rar", ".7z", ".tar", ".gz",
  ".tgz", ".bz2", ".xz", ".tif", ".tiff", ".psd", ".ai",
  ".sketch", ".fig", ".xd", ".exe", ".msi", ".dmg", ".pkg",
  ".appimage", ".deb", ".rpm", ".apk", ".ipa", ".dll", ".so",
  ".dylib", ".wasm", ".bin",
]);

export function stripFileLocationAnchor(rawPath) {
  let cleaned = String(rawPath || "").trim();
  if (!cleaned) return "";

  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\/(?:localhost)?/i, "");
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // preserve raw text when URI escape is malformed
    }
    if (/^\/[a-zA-Z]:[\\/]/.test(cleaned)) {
      cleaned = cleaned.slice(1);
    }
  }

  cleaned = cleaned.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "");

  const lineSuffix = /^(.+?):(\d+)(?::(\d+))?$/.exec(cleaned);
  if (lineSuffix) {
    const candidate = lineSuffix[1];
    if (!/^[a-zA-Z]$/.test(candidate)) {
      cleaned = candidate;
    }
  }

  return cleaned.trim();
}

export function extractNormalizedExtension(filePathOrExt) {
  const cleaned = stripFileLocationAnchor(filePathOrExt);
  if (!cleaned) return "";
  if (cleaned.startsWith(".") && !cleaned.includes("/") && !cleaned.includes("\\")) {
    return cleaned.toLowerCase();
  }
  const base = cleaned.split(/[\\/]/).pop() || cleaned;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "";
  return base.slice(dotIdx).toLowerCase();
}

export function isHtmlFileName(pathOrName) {
  const ext = extractNormalizedExtension(pathOrName);
  return ext === ".html" || ext === ".htm";
}

export function isSvgFileName(pathOrName) {
  return extractNormalizedExtension(pathOrName) === ".svg";
}

export function isMarkdownFileName(pathOrName) {
  const ext = extractNormalizedExtension(pathOrName);
  return ext === ".md" || ext === ".markdown" || ext === ".mdx";
}

export function isDelimitedTableFileName(pathOrName) {
  const ext = extractNormalizedExtension(pathOrName);
  return ext === ".csv" || ext === ".tsv";
}

export function resolveCsvDelimiter(pathOrName) {
  return extractNormalizedExtension(pathOrName) === ".tsv" ? "\t" : ",";
}

export function resolvePreviewRouteKind(filePathOrExt, serverMeta = null) {
  if (serverMeta && typeof serverMeta === "object") {
    const serverKind = String(serverMeta.kind || "").toLowerCase();
    if (serverKind === "image") return "image";
    if (serverKind === "video") return "video";
    if (serverKind === "audio") return "audio";
    if (serverKind === "download") return "binary";
    if (serverKind === "text") {
      const explicitRoute = String(serverMeta.routeKind || "").toLowerCase();
      if (explicitRoute) return explicitRoute;
      const extKind = resolvePreviewRouteKind(filePathOrExt);
      if (
        extKind === "markdown" ||
        extKind === "csv" ||
        extKind === "svg" ||
        extKind === "html"
      ) {
        return extKind;
      }
      return "text";
    }
  }
  const ext = extractNormalizedExtension(filePathOrExt);
  if (!ext) return "text";
  if (ext === ".svg") return "svg";
  if (RASTER_IMAGE_MIME_BY_EXT[ext]) return "image";
  if (VIDEO_MIME_BY_EXT[ext]) return "video";
  if (AUDIO_MIME_BY_EXT[ext]) return "audio";
  if (ext === ".pdf") return "pdf";
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".xlsx" || ext === ".xlsm") return "excel";
  if (ext === ".csv" || ext === ".tsv") return "csv";
  if (ext === ".docx") return "docx";
  if (ext === ".zip") return "zip";
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return "markdown";
  if (KNOWN_UNPREVIEWABLE_EXTS.has(ext) || ext === ".pptx") return "binary";
  return "text";
}

export function getDefaultPreviewMode(kind) {
  switch (kind) {
    case "excel":
    case "csv":
    case "zip":
      return "table";
    case "text":
    case "binary":
      return "source";
    default:
      return "visual";
  }
}

export function supportsSourceEditingToggle(kind) {
  return kind === "html" || kind === "svg" || kind === "csv" || kind === "markdown";
}

export function isVisualPreviewRouteKind(kind) {
  return kind === "markdown" || kind === "csv" || kind === "svg" || kind === "html";
}

const NUMERIC_CELL_RE = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/;

export function parseDelimitedTable(rawText, delimiter = ",", { maxRows = 500, maxCols = 48 } = {}) {
  const raw = String(rawText ?? "");
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const rows = [];
  let totalRows = 0;

  let currentRow = [];
  let currentCell = "";
  let inQuotes = false;

  const flushRow = () => {
    currentRow.push(currentCell);
    currentCell = "";
    const hasContent = currentRow.some((c) => c.length > 0);
    if (hasContent || totalRows === 0) {
      totalRows += 1;
      if (rows.length < maxRows) {
        rows.push(currentRow.slice(0, maxCols));
      }
    }
    currentRow = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentCell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"' && currentCell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      currentRow.push(currentCell);
      currentCell = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      flushRow();
    } else if (ch === "\n") {
      flushRow();
    } else {
      currentCell += ch;
    }
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    flushRow();
  }

  const colCount = rows.reduce((max, r) => Math.max(max, r.length), 0);
  const normalizedRows = rows.map((r) => {
    if (r.length >= colCount) return r;
    return [...r, ...Array(colCount - r.length).fill("")];
  });

  const numericCols = Array.from({ length: colCount }, (_, cIdx) => {
    if (normalizedRows.length <= 1) return false;
    let seenNonEmpty = false;
    for (let rIdx = 1; rIdx < normalizedRows.length; rIdx += 1) {
      const val = String(normalizedRows[rIdx][cIdx] || "").trim();
      if (!val) continue;
      seenNonEmpty = true;
      if (!NUMERIC_CELL_RE.test(val)) return false;
    }
    return seenNonEmpty;
  });

  return {
    rows: normalizedRows,
    totalRows,
    colCount,
    truncated: totalRows > normalizedRows.length,
    numericCols,
  };
}
