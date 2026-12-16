import { open } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_WINDOW_LINES = 500;
export const MIN_WINDOW_LINES = 20;
export const MAX_WINDOW_LINES = 2000;
export const MAX_WINDOW_BYTES = 256 * 1024;
export const MAX_SINGLE_LINE_BYTES = 8 * 1024;
export const FUNCTION_ALIGN_LOOKBACK_LINES = 160;
export const FUNCTION_ALIGN_LEAD_CONTEXT = 8;
export const DEFAULT_ANCHOR_BEFORE_LINES = 80;
export const EXACT_LINE_COUNT_MAX_BYTES = 32 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

const JS_TS_EXTS = new Set([".js", ".cjs", ".mjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte"]);
const PY_EXTS = new Set([".py", ".pyw"]);
const GO_EXTS = new Set([".go"]);
const RUST_EXTS = new Set([".rs"]);
const C_LIKE_EXTS = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
  ".hxx",
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".swift",
  ".php",
  ".dart",
  ".m",
  ".mm",
]);
const SHELL_EXTS = new Set([".sh", ".bash", ".zsh", ".ksh", ".ps1", ".psm1"]);
const RUBY_LUA_EXTS = new Set([".rb", ".lua"]);
const MD_EXTS = new Set([".md", ".markdown", ".mdx"]);
const CSS_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const SQL_EXTS = new Set([".sql"]);

const CONTROL_KEYWORD_RE =
  /^\s*(?:if|else|for|while|switch|case|default|catch|try|finally|do|with|return|throw|new|await|yield|typeof|delete|void|import|export\s+from|from)\b/;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

function measureIndent(line) {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charCodeAt(i);
    if (ch === 32) {
      width += 1;
    } else if (ch === 9) {
      width += 2;
    } else {
      break;
    }
  }
  return width;
}

function isBlankOrCommentLine(trimmed) {
  if (!trimmed) return true;
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("*/") ||
    trimmed.startsWith("--") ||
    trimmed.startsWith("<!--")
  );
}

function trimIncompleteUtf8Tail(buf) {
  if (!buf.length) return buf;
  let end = buf.length;
  let cont = 0;
  while (end > 0 && cont < 3 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    cont += 1;
  }
  if (end === 0) return buf;
  const lead = buf[end - 1];
  let expected = 1;
  if ((lead & 0x80) === 0x00) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf.subarray(0, end - 1);
  if (cont + 1 < expected) {
    return buf.subarray(0, end - 1);
  }
  return buf;
}

function decodeLineBytes(chunks, totalBytes, encoding, stripBom, truncated) {
  if (totalBytes <= 0) return "";
  let buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
  if (stripBom && buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    buf = buf.subarray(3);
  }
  if (buf.length > 0 && buf[buf.length - 1] === 0x0d) {
    buf = buf.subarray(0, buf.length - 1);
  }
  if (truncated && encoding !== "gb18030") {
    buf = trimIncompleteUtf8Tail(buf);
  }
  let text;
  if (encoding === "gb18030") {
    try {
      text = new TextDecoder("gb18030").decode(buf);
    } catch {
      text = buf.toString("utf8");
    }
  } else {
    text = buf.toString("utf8");
  }
  return truncated ? `${text} ...` : text;
}

/**
 * Check whether a single source line looks like a function, method, class, or section header.
 */
export function matchDeclarationLabel(line, fileExt = "") {
  const raw = String(line ?? "");
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const ext = String(fileExt || "").toLowerCase();

  if (MD_EXTS.has(ext)) {
    const m = raw.match(/^(#{1,6}\s+.+)$/);
    return m ? m[1].trim().slice(0, 80) : "";
  }

  if (isBlankOrCommentLine(trimmed)) return "";

  if (PY_EXTS.has(ext)) {
    const m = raw.match(/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)\b/);
    return m ? trimmed.slice(0, 80) : "";
  }

  if (GO_EXTS.has(ext)) {
    const m = raw.match(/^(?:func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(|type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b)/);
    return m ? trimmed.slice(0, 80) : "";
  }

  if (RUST_EXTS.has(ext)) {
    const m = raw.match(
      /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]+"\s+)?(?:fn|struct|enum|trait|impl|mod)\s+[A-Za-z_][\w:<>,\s]*/
    );
    return m ? trimmed.slice(0, 80) : "";
  }

  if (SHELL_EXTS.has(ext)) {
    if (trimmed.startsWith("#")) return "";
    const m = raw.match(/^\s*(?:function\s+[A-Za-z_][\w:-]*|[A-Za-z_][\w-]*\s*\(\s*\)\s*\{?)/);
    return m ? trimmed.slice(0, 80) : "";
  }

  if (RUBY_LUA_EXTS.has(ext)) {
    if (trimmed.startsWith("#")) return "";
    const m = raw.match(/^\s*(?:(?:local\s+)?function|def|class|module)\s+[A-Za-z_][\w.:?!]*/);
    return m ? trimmed.slice(0, 80) : "";
  }

  if (CSS_EXTS.has(ext)) {
    const m = raw.match(/^(?:@(?:media|keyframes|layer|supports|container)\b|[.#]?[A-Za-z_][\w-]*[^{;]*\{)/);
    return m ? trimmed.slice(0, 80) : "";
  }

  if (SQL_EXTS.has(ext)) {
    const m = raw.match(
      /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|FUNCTION|PROCEDURE|TRIGGER|INDEX)\b/i
    );
    return m ? trimmed.slice(0, 80) : "";
  }

  if (JS_TS_EXTS.has(ext) || !ext) {
    if (CONTROL_KEYWORD_RE.test(raw)) return "";
    if (/^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function(?:\s*\*|\s+[A-Za-z_$][\w$]*|\s*\()/.test(raw)) {
      return trimmed.slice(0, 80);
    }
    if (/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(?:class|interface|type|enum)\s+[A-Za-z_$][\w$]*/.test(raw)) {
      return trimmed.slice(0, 80);
    }
    if (
      /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/.test(
        raw
      )
    ) {
      return trimmed.slice(0, 80);
    }
    if (
      /^\s{0,8}(?:(?:public|private|protected|static|readonly|override|get|set)\s+)*(?:async\s+)?[A-Za-z_$#][\w$]*\s*\([^;{}]*\)\s*(?::\s*[^={]+)?\{\s*$/.test(
        raw
      )
    ) {
      return trimmed.slice(0, 80);
    }
  }

  if (C_LIKE_EXTS.has(ext)) {
    if (CONTROL_KEYWORD_RE.test(raw)) return "";
    if (
      /^\s*(?:(?:public|private|protected|internal|static|final|virtual|override|inline|extern|async|suspend|abstract|sealed|synchronized)\s+)*(?:class|struct|interface|enum|namespace|func|fun|function)\s+[A-Za-z_]\w*/.test(
        raw
      )
    ) {
      return trimmed.slice(0, 80);
    }
    if (
      /^\s{0,6}(?:(?:public|private|protected|internal|static|final|virtual|override|inline|extern|async|suspend|const|unsigned|signed)\s+)*[A-Za-z_][\w:<>*&[\]?,\s]{0,60}\s+[A-Za-z_~][\w:]*\s*\([^;{}]*\)\s*(?:const\s*)?(?:throws\s+[^{]+)?\{\s*$/.test(
        raw
      )
    ) {
      return trimmed.slice(0, 80);
    }
  }

  return "";
}

/**
 * Find the nearest enclosing or preceding declaration line at or above targetLine.
 */
export function findEnclosingFunctionStart(entries, targetLine, fileExt = "") {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { line: null, symbol: "" };
  }
  const ext = String(fileExt || "").toLowerCase();
  const isMarkdown = MD_EXTS.has(ext);

  let targetIdx = entries.length - 1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].lineNo === targetLine) {
      targetIdx = i;
      break;
    }
  }

  let refIndent = measureIndent(entries[targetIdx].text);
  if (!entries[targetIdx].text.trim()) {
    for (let i = targetIdx - 1; i >= 0; i -= 1) {
      if (entries[i].text.trim()) {
        refIndent = measureIndent(entries[i].text);
        break;
      }
    }
  }

  let fallbackSameIndent = null;
  for (let i = targetIdx; i >= 0; i -= 1) {
    const entry = entries[i];
    const label = matchDeclarationLabel(entry.text, ext);
    if (!label) continue;
    if (isMarkdown || i === targetIdx) {
      return { line: entry.lineNo, symbol: label };
    }
    const declIndent = measureIndent(entry.text);
    if (refIndent > 0) {
      if (declIndent < refIndent) {
        return { line: entry.lineNo, symbol: label };
      }
      if (declIndent === refIndent && !fallbackSameIndent) {
        fallbackSameIndent = { line: entry.lineNo, symbol: label };
      }
    } else if (declIndent === 0) {
      return { line: entry.lineNo, symbol: label };
    }
  }

  return fallbackSameIndent || { line: null, symbol: "" };
}

function finalizeWindowSelection({
  preEntries,
  targetLine,
  targetEndLine,
  maxLines,
  alignFunction,
  fileExt,
  maxWindowBytes,
}) {
  let alignedToLine = null;
  let alignedSymbol = "";
  let desiredStart;

  if (alignFunction) {
    const found = findEnclosingFunctionStart(preEntries, targetLine, fileExt);
    if (found.line && found.line <= targetLine) {
      alignedToLine = found.line;
      alignedSymbol = found.symbol;
      desiredStart = Math.max(1, found.line - FUNCTION_ALIGN_LEAD_CONTEXT);
    } else {
      desiredStart = Math.max(1, targetLine - DEFAULT_ANCHOR_BEFORE_LINES);
    }
  } else {
    desiredStart = Math.max(1, targetLine - DEFAULT_ANCHOR_BEFORE_LINES);
  }

  let kept = preEntries.filter((e) => e.lineNo >= desiredStart);
  if (kept.length === 0 && preEntries.length > 0) {
    kept = [preEntries[preEntries.length - 1]];
  }

  // Ensure the anchor line itself always fits within the byte budget by trimming older leading lines if needed.
  let bytesUsed = kept.reduce((sum, e) => sum + e.byteLen + 1, 0);
  while (kept.length > 1 && bytesUsed > maxWindowBytes) {
    const dropped = kept.shift();
    bytesUsed -= dropped.byteLen + 1;
  }

  const effectiveStart = kept.length > 0 ? kept[0].lineNo : desiredStart;
  const minEnd = Math.max(targetLine, targetEndLine || targetLine);
  const desiredEnd = Math.max(minEnd, effectiveStart + maxLines - 1);
  const effectiveEnd = Math.min(effectiveStart + MAX_WINDOW_LINES - 1, desiredEnd);

  return {
    effectiveStart,
    effectiveEnd,
    collected: kept,
    collectedBytes: bytesUsed,
    alignedToLine,
    alignedSymbol,
  };
}

/**
 * Stream a workspace text file and extract a bounded line window without loading the entire file into RAM.
 */
export async function readWorkspaceTextWindow(
  filePath,
  {
    fileSize = null,
    encoding = "utf-8",
    fileExt = "",
    startLine = 0,
    endLine = 0,
    line = 0,
    highlightEndLine = 0,
    maxLines = DEFAULT_WINDOW_LINES,
    maxBytes = MAX_WINDOW_BYTES,
    maxSingleLineBytes = MAX_SINGLE_LINE_BYTES,
    alignFunction = true,
    exactCountMaxBytes = EXACT_LINE_COUNT_MAX_BYTES,
  } = {}
) {
  const safeMaxLines = clampInt(maxLines, MIN_WINDOW_LINES, MAX_WINDOW_LINES, DEFAULT_WINDOW_LINES);
  const safeMaxBytes = clampInt(maxBytes, 8 * 1024, 1024 * 1024, MAX_WINDOW_BYTES);
  const safeLineCap = clampInt(maxSingleLineBytes, 512, 64 * 1024, MAX_SINGLE_LINE_BYTES);
  const ext = String(fileExt || path.extname(String(filePath || ""))).toLowerCase();

  const hasExplicitStart = Number(startLine) > 0;
  const anchorMode = !hasExplicitStart && Number(line) > 0;
  const targetLine = anchorMode ? Math.max(1, Math.floor(Number(line))) : 0;
  const targetEndLine = anchorMode && Number(highlightEndLine) >= targetLine ? Math.floor(Number(highlightEndLine)) : targetLine;

  let effectiveStart = hasExplicitStart ? Math.max(1, Math.floor(Number(startLine))) : 1;
  let effectiveEnd = hasExplicitStart
    ? Number(endLine) >= effectiveStart
      ? Math.min(effectiveStart + MAX_WINDOW_LINES - 1, Math.floor(Number(endLine)))
      : effectiveStart + safeMaxLines - 1
    : effectiveStart + safeMaxLines - 1;

  const lookbackLines = alignFunction
    ? FUNCTION_ALIGN_LOOKBACK_LINES + FUNCTION_ALIGN_LEAD_CONTEXT + 8
    : DEFAULT_ANCHOR_BEFORE_LINES;
  const preCaptureStart = anchorMode ? Math.max(1, targetLine - lookbackLines) : effectiveStart;

  const hasKnownFileSize = fileSize !== null && fileSize !== undefined && Number.isFinite(Number(fileSize));
  const shouldCountExactTotal = !hasKnownFileSize || Number(fileSize) <= exactCountMaxBytes;

  if (hasKnownFileSize && Number(fileSize) === 0) {
    return {
      content: "",
      startLine: 1,
      endLine: 1,
      lineCount: 1,
      totalLines: 1,
      totalLinesExact: true,
      hasMoreAbove: false,
      hasMoreBelow: false,
      partial: false,
      truncatedByBytes: false,
      lineTruncated: false,
      hasBinaryBytes: false,
      alignedToLine: null,
      alignedSymbol: "",
      clamped: false,
    };
  }

  let fh = null;
  let currentLineNo = 1;
  let lineChunks = [];
  let lineBytes = 0;
  let lineTruncatedCur = false;
  let hasBytesOnCurrentLine = false;
  let anyLineTruncated = false;
  let truncatedByBytes = false;
  let hasBinaryBytes = false;
  let anchorResolved = !anchorMode;
  let alignedToLine = null;
  let alignedSymbol = "";
  let preEntries = [];
  let collected = [];
  let collectedBytes = 0;
  let sawMoreAfterWindow = false;
  let stopEarly = false;
  let lastByteWasNewline = false;

  const needBytesForLine = (ln) => {
    if (anchorMode && !anchorResolved) {
      return ln >= preCaptureStart && ln <= targetLine;
    }
    if (truncatedByBytes) return false;
    return ln >= effectiveStart && ln <= effectiveEnd;
  };

  const commitLine = (ln) => {
    if (!needBytesForLine(ln)) {
      lineChunks = [];
      lineBytes = 0;
      lineTruncatedCur = false;
      hasBytesOnCurrentLine = false;
      return;
    }

    const decoded = decodeLineBytes(lineChunks, lineBytes, encoding, ln === 1, lineTruncatedCur);
    if (lineTruncatedCur) anyLineTruncated = true;
    const byteLen = Buffer.byteLength(decoded, "utf8");
    const entry = { lineNo: ln, text: decoded, byteLen };

    lineChunks = [];
    lineBytes = 0;
    lineTruncatedCur = false;
    hasBytesOnCurrentLine = false;

    if (anchorMode && !anchorResolved) {
      preEntries.push(entry);
      if (ln === targetLine) {
        const sel = finalizeWindowSelection({
          preEntries,
          targetLine,
          targetEndLine,
          maxLines: safeMaxLines,
          alignFunction,
          fileExt: ext,
          maxWindowBytes: safeMaxBytes,
        });
        effectiveStart = sel.effectiveStart;
        effectiveEnd = sel.effectiveEnd;
        collected = sel.collected;
        collectedBytes = sel.collectedBytes;
        alignedToLine = sel.alignedToLine;
        alignedSymbol = sel.alignedSymbol;
        preEntries = [];
        anchorResolved = true;
        if (collectedBytes >= safeMaxBytes && effectiveEnd > ln) {
          truncatedByBytes = true;
        }
      }
      return;
    }

    if (collected.length > 0 && collectedBytes + byteLen + 1 > safeMaxBytes) {
      truncatedByBytes = true;
      sawMoreAfterWindow = true;
      return;
    }
    collected.push(entry);
    collectedBytes += byteLen + (collected.length > 1 ? 1 : 0);
  };

  try {
    fh = await open(filePath, "r");
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let offset = 0;

    while (!stopEarly) {
      const { bytesRead } = await fh.read(buf, 0, STREAM_CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      lastByteWasNewline = buf[bytesRead - 1] === 0x0a;

      let pos = 0;
      while (pos < bytesRead) {
        const pastWindow = anchorResolved && (currentLineNo > effectiveEnd || truncatedByBytes);

        if (pastWindow) {
          sawMoreAfterWindow = true;
          if (!shouldCountExactTotal) {
            stopEarly = true;
            break;
          }
          // Fast C++ memchr newline scan with zero allocations for exact totalLines.
          const nlIdx = buf.indexOf(0x0a, pos);
          if (nlIdx === -1 || nlIdx >= bytesRead) {
            hasBytesOnCurrentLine = true;
            pos = bytesRead;
          } else {
            currentLineNo += 1;
            hasBytesOnCurrentLine = false;
            pos = nlIdx + 1;
          }
          continue;
        }

        const capturing = needBytesForLine(currentLineNo);
        const nlIdx = buf.indexOf(0x0a, pos);
        const segEnd = nlIdx !== -1 && nlIdx < bytesRead ? nlIdx : bytesRead;

        if (segEnd > pos) {
          hasBytesOnCurrentLine = true;
          if (capturing) {
            const slice = buf.subarray(pos, segEnd);
            if (!hasBinaryBytes && slice.includes(0x00)) {
              hasBinaryBytes = true;
            }
            if (lineBytes < safeLineCap) {
              const remain = safeLineCap - lineBytes;
              const take = Math.min(slice.length, remain);
              lineChunks.push(Buffer.from(slice.subarray(0, take)));
              lineBytes += take;
              if (slice.length > remain) {
                lineTruncatedCur = true;
              }
            } else {
              lineTruncatedCur = true;
            }
          }
        }

        if (nlIdx !== -1 && nlIdx < bytesRead) {
          commitLine(currentLineNo);
          currentLineNo += 1;
          pos = nlIdx + 1;
        } else {
          pos = bytesRead;
        }
      }
    }

    if (!stopEarly && hasBytesOnCurrentLine) {
      commitLine(currentLineNo);
    }
  } finally {
    await fh?.close?.().catch(() => {});
  }

  let totalLines = null;
  if (!stopEarly) {
    totalLines = lastByteWasNewline ? Math.max(1, currentLineNo - 1) : Math.max(1, currentLineNo);
  }

  // If the requested startLine or targetLine exceeded EOF, clamp cleanly to the trailing window of the file.
  if (totalLines !== null && collected.length === 0) {
    const clampedStart = Math.max(1, totalLines - safeMaxLines + 1);
    const tail = await readWorkspaceTextWindow(filePath, {
      fileSize,
      encoding,
      fileExt: ext,
      startLine: clampedStart,
      endLine: totalLines,
      maxLines: safeMaxLines,
      maxBytes: safeMaxBytes,
      maxSingleLineBytes: safeLineCap,
      alignFunction: false,
      exactCountMaxBytes,
    });
    return {
      ...tail,
      clamped: true,
    };
  }

  const outStart = collected.length > 0 ? collected[0].lineNo : effectiveStart;
  const outEnd = collected.length > 0 ? collected[collected.length - 1].lineNo : outStart;
  const hasMoreAbove = outStart > 1;
  const hasMoreBelow = totalLines !== null ? outEnd < totalLines : sawMoreAfterWindow;
  const partial = hasMoreAbove || hasMoreBelow || truncatedByBytes || anyLineTruncated;

  return {
    content: collected.map((e) => e.text).join("\n"),
    startLine: outStart,
    endLine: outEnd,
    lineCount: collected.length,
    totalLines,
    totalLinesExact: totalLines !== null,
    hasMoreAbove,
    hasMoreBelow,
    partial,
    truncatedByBytes,
    lineTruncated: anyLineTruncated,
    hasBinaryBytes,
    alignedToLine,
    alignedSymbol,
    clamped: false,
  };
}
