export function isExplicitFilePath(value) {
  return /^(?:[\\/]|\.{1,2}[\\/]|[a-z]:[\\/])/i.test(String(value || ""));
}

/**
 * Decode a file destination with an optional #L10 / #L10-L20 fragment or :line[:col] suffix.
 * Rejects queries, control chars, malformed escapes, and non-file absolute URLs.
 */
export function parseFileLink(value) {
  const raw = String(value || "");
  if (!raw) return undefined;
  const hash = raw.indexOf("#");
  let destination = hash < 0 ? raw : raw.slice(0, hash);
  if (destination.includes("?")) return undefined;

  const isFileScheme = /^file:\/\//i.test(destination);
  if (isFileScheme) {
    destination = destination.replace(/^file:\/\/(?:localhost)?/i, "");
  }

  let filePath;
  try {
    filePath = decodeURIComponent(destination);
  } catch {
    return undefined;
  }

  if (/^\/[a-z]:[\\/]/i.test(filePath)) {
    filePath = filePath.slice(1);
  }
  if (filePath.length === 0 || /[\u0000-\u001f\u007f]/.test(filePath)) {
    return undefined;
  }
  if (!isFileScheme && !isExplicitFilePath(filePath) && URL.canParse(filePath)) {
    return undefined;
  }

  const suffix = hash < 0 ? /:(\d+)(?::\d+|-(\d+))?$/.exec(destination) : null;
  if (suffix !== null) {
    filePath = filePath.slice(0, -suffix[0].length);
  }
  if (filePath.length === 0) return undefined;

  const fragment = hash < 0 ? "" : raw.slice(hash + 1);
  const match = suffix ?? (hash < 0 ? null : /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(fragment));
  if (match === null) return { path: filePath };

  const line = Number(match[1]);
  const end = match[2] === undefined ? line : Number(match[2]);
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(end) || line < 1 || end < line) {
    return { path: filePath };
  }
  return end > line ? { path: filePath, line, endLine: end } : { path: filePath, line };
}
