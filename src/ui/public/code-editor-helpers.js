import { escHtml, highlightCode, resolveLanguageFromPath } from "/assets/syntax-highlight.js";

export const EDITOR_HIGHLIGHT_MAX_LINES = 10000;
export const EDITOR_HIGHLIGHT_MAX_BYTES = 500 * 1024;
export const EDITOR_HIGHLIGHT_MAX_LINE_LENGTH = 5000;
export const EDITOR_HIGHLIGHT_DEBOUNCE_LINES = 1500;
export const EDITOR_HIGHLIGHT_DEBOUNCE_MS = 120;
export const EDITOR_TAB_SPACES = "  ";

const utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

export function normalizeCodeNewlines(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

export function getUtf8ByteLength(text) {
  const raw = String(text ?? "");
  if (!raw) return 0;
  if (utf8Encoder) {
    return utf8Encoder.encode(raw).length;
  }
  return Buffer.byteLength(raw, "utf8");
}

export function countCodeLines(text) {
  const raw = String(text ?? "");
  if (!raw) return 1;
  let lines = 1;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 10) {
      lines += 1;
    } else if (code === 13) {
      lines += 1;
      if (raw.charCodeAt(i + 1) === 10) i += 1;
    }
  }
  return lines;
}

export function buildLineNumbersText(lineCount, startLine = 1) {
  const count = Math.max(1, Number.isFinite(Number(lineCount)) ? Math.floor(Number(lineCount)) : 1);
  const base = Math.max(1, Number.isFinite(Number(startLine)) ? Math.floor(Number(startLine)) : 1);
  const lines = new Array(count);
  for (let i = 0; i < count; i += 1) {
    lines[i] = String(base + i);
  }
  return lines.join("\n");
}

export function getGutterDigitWidth(maxLineNumber) {
  const count = Math.max(1, Number.isFinite(Number(maxLineNumber)) ? Math.floor(Number(maxLineNumber)) : 1);
  return Math.max(2, String(count).length);
}

export function shouldUsePlainTextEditor(
  text,
  {
    maxLines = EDITOR_HIGHLIGHT_MAX_LINES,
    maxBytes = EDITOR_HIGHLIGHT_MAX_BYTES,
    maxLineLength = EDITOR_HIGHLIGHT_MAX_LINE_LENGTH,
  } = {}
) {
  const raw = String(text ?? "");
  if (!raw) return false;
  if (raw.length > maxBytes) return true;
  if (getUtf8ByteLength(raw) > maxBytes) return true;

  let lines = 1;
  let curLineLen = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 10) {
      lines += 1;
      curLineLen = 0;
      if (lines > maxLines) return true;
    } else if (code === 13) {
      lines += 1;
      curLineLen = 0;
      if (lines > maxLines) return true;
      if (raw.charCodeAt(i + 1) === 10) i += 1;
    } else {
      curLineLen += 1;
      if (curLineLen > maxLineLength) return true;
    }
  }
  return false;
}

export function renderEditorHighlightHtml(
  text,
  { lang = "", filePath = "", maxLines = EDITOR_HIGHLIGHT_MAX_LINES, maxBytes = EDITOR_HIGHLIGHT_MAX_BYTES } = {}
) {
  const normalized = normalizeCodeNewlines(text);
  const lineCount = countCodeLines(normalized);
  if (shouldUsePlainTextEditor(normalized, { maxLines, maxBytes })) {
    return {
      html: "",
      degraded: true,
      lineCount,
      lang: "",
    };
  }
  const resolvedLang = lang || resolveLanguageFromPath(filePath, normalized);
  const baseHtml = resolvedLang
    ? highlightCode(normalized, { lang: resolvedLang, filePath })
    : escHtml(normalized);
  // Pad trailing newline (or empty doc) with a single space inside <pre> so its last empty line keeps full height.
  const needsTrailingLineSpacer = normalized.length === 0 || normalized.endsWith("\n");
  const html = needsTrailingLineSpacer ? `${baseHtml} ` : baseHtml;
  return {
    html,
    degraded: false,
    lineCount,
    lang: resolvedLang,
  };
}

export function annotateHighlightedLines(html, startLine = 0, endLine = 0, baseLine = 1) {
  const lines = String(html || "").split("\n");
  const base = Math.max(1, Number.isFinite(Number(baseLine)) ? Math.floor(Number(baseLine)) : 1);
  const openTags = [];
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const ln = base + i;
    const isTarget = startLine > 0 && ln >= startLine && ln <= (endLine >= startLine ? endLine : startLine);
    const prefix = openTags.join("");
    const lineBody = lines[i];
    const tagRe = /<\/?span\b[^>]*>/gi;
    let m;
    while ((m = tagRe.exec(lineBody)) !== null) {
      if (m[0].startsWith("</")) {
        openTags.pop();
      } else {
        openTags.push(m[0]);
      }
    }
    const suffix = openTags.map(() => "</span>").join("");
    const cls = isTarget ? "wb-code-line is-target" : "wb-code-line";
    out.push(`<span class="${cls}" data-line="${ln}">${prefix}${lineBody}${suffix}</span>`);
  }
  return out.join("\n");
}

export function renderCodePreviewMarkup(
  text,
  {
    lang = "",
    filePath = "",
    highlightLine = 0,
    highlightEndLine = 0,
    startLine = 1,
    topEdgeHtml = "",
    bottomEdgeHtml = "",
  } = {}
) {
  const normalized = normalizeCodeNewlines(text);
  const lineCount = countCodeLines(normalized);
  const baseLine = Math.max(1, Number.isFinite(Number(startLine)) ? Math.floor(Number(startLine)) : 1);
  const endLine = baseLine + lineCount - 1;
  const digitWidth = getGutterDigitWidth(endLine);
  const gutterText = buildLineNumbersText(lineCount, baseLine);
  const resolvedLang = lang || resolveLanguageFromPath(filePath, normalized);
  const plainFallback = shouldUsePlainTextEditor(normalized);
  const rawHl =
    resolvedLang && !plainFallback
      ? highlightCode(normalized, { lang: resolvedLang, filePath })
      : escHtml(normalized);
  const hasLineHighlight = Number(highlightLine) > 0;
  let codeHtml = hasLineHighlight
    ? annotateHighlightedLines(rawHl, Number(highlightLine), Number(highlightEndLine), baseLine)
    : rawHl;
  if (!hasLineHighlight && (normalized.length === 0 || normalized.endsWith("\n"))) {
    codeHtml = `${codeHtml}<span class="wb-code-eol" aria-hidden="true"></span>`;
  }
  const topHtml = topEdgeHtml ? String(topEdgeHtml) : "";
  const bottomHtml = bottomEdgeHtml ? String(bottomEdgeHtml) : "";
  return {
    lineCount,
    startLine: baseLine,
    endLine,
    digitWidth,
    gutterText,
    codeHtml,
    markup:
      `<div class="wb-file-preview" style="--wb-gutter-digits:${digitWidth};">` +
      topHtml +
      `<div class="wb-file-preview-grid">` +
      `<div class="wb-file-gutter" aria-hidden="true">${gutterText}</div>` +
      `<pre class="wb-file-preview-pre"><code>${codeHtml}</code></pre>` +
      `</div>` +
      bottomHtml +
      `</div>`,
  };
}

export function mergeFileWindowSlice(
  current,
  incoming,
  direction,
  { maxLines = 4000, maxBytes = 512 * 1024 } = {}
) {
  const curLines = normalizeCodeNewlines(current?.content || "").split("\n");
  const inLines = normalizeCodeNewlines(incoming?.content || "").split("\n");
  const curStart = Math.max(1, Math.floor(Number(current?.startLine) || 1));
  const curEnd = Math.max(curStart, Math.floor(Number(current?.endLine) || curStart + curLines.length - 1));
  const inStart = Math.max(1, Math.floor(Number(incoming?.startLine) || 1));
  const inEnd = Math.max(inStart, Math.floor(Number(incoming?.endLine) || inStart + inLines.length - 1));

  let lines;
  let startLine;
  let endLine;
  let hasMoreAbove;
  let hasMoreBelow;
  let trimmedOpposite = false;

  if (direction === "up") {
    const overlap = Math.max(0, inEnd - curStart + 1);
    const keepCur = overlap > 0 ? curLines.slice(overlap) : curLines;
    lines = [...inLines, ...keepCur];
    startLine = inStart;
    endLine = startLine + lines.length - 1;
    hasMoreAbove = Boolean(incoming?.hasMoreAbove ?? startLine > 1);
    hasMoreBelow = Boolean(current?.hasMoreBelow);
    if (lines.length > maxLines) {
      lines = lines.slice(0, maxLines);
      endLine = startLine + lines.length - 1;
      hasMoreBelow = true;
      trimmedOpposite = true;
    }
    let byteLens = lines.map((lineText) => getUtf8ByteLength(lineText));
    let totalBytes = byteLens.reduce((acc, b, idx) => acc + b + (idx > 0 ? 1 : 0), 0);
    while (lines.length > 1 && totalBytes > maxBytes) {
      const removed = byteLens.pop();
      lines.pop();
      totalBytes -= removed + 1;
      endLine = startLine + lines.length - 1;
      hasMoreBelow = true;
      trimmedOpposite = true;
    }
    const text = lines.join("\n");
    return {
      content: text,
      startLine,
      endLine,
      lineCount: lines.length,
      totalLines: incoming?.totalLines ?? current?.totalLines ?? null,
      totalLinesExact: Boolean(incoming?.totalLinesExact ?? current?.totalLinesExact),
      hasMoreAbove,
      hasMoreBelow,
      partial:
        hasMoreAbove ||
        hasMoreBelow ||
        Boolean(current?.truncatedByBytes || incoming?.truncatedByBytes || current?.lineTruncated || incoming?.lineTruncated),
      truncatedByBytes: Boolean(current?.truncatedByBytes || incoming?.truncatedByBytes),
      lineTruncated: Boolean(current?.lineTruncated || incoming?.lineTruncated),
      trimmedOpposite,
    };
  }

  const overlap = Math.max(0, curEnd - inStart + 1);
  const keepIn = overlap > 0 ? inLines.slice(overlap) : inLines;
  lines = [...curLines, ...keepIn];
  startLine = curStart;
  endLine = startLine + lines.length - 1;
  hasMoreAbove = Boolean(current?.hasMoreAbove ?? startLine > 1);
  hasMoreBelow = Boolean(incoming?.hasMoreBelow);
  if (lines.length > maxLines) {
    const drop = lines.length - maxLines;
    lines = lines.slice(drop);
    startLine += drop;
    endLine = startLine + lines.length - 1;
    hasMoreAbove = true;
    trimmedOpposite = true;
  }
  const byteLens = lines.map((lineText) => getUtf8ByteLength(lineText));
  let totalBytes = byteLens.reduce((acc, b, idx) => acc + b + (idx > 0 ? 1 : 0), 0);
  let dropCount = 0;
  while (lines.length - dropCount > 1 && totalBytes > maxBytes) {
    totalBytes -= byteLens[dropCount] + 1;
    dropCount += 1;
  }
  if (dropCount > 0) {
    lines = lines.slice(dropCount);
    startLine += dropCount;
    endLine = startLine + lines.length - 1;
    hasMoreAbove = true;
    trimmedOpposite = true;
  }
  const text = lines.join("\n");
  return {
    content: text,
    startLine,
    endLine,
    lineCount: lines.length,
    totalLines: incoming?.totalLines ?? current?.totalLines ?? null,
    totalLinesExact: Boolean(incoming?.totalLinesExact ?? current?.totalLinesExact),
    hasMoreAbove,
    hasMoreBelow,
    partial:
      hasMoreAbove ||
      hasMoreBelow ||
      Boolean(current?.truncatedByBytes || incoming?.truncatedByBytes || current?.lineTruncated || incoming?.lineTruncated),
    truncatedByBytes: Boolean(current?.truncatedByBytes || incoming?.truncatedByBytes),
    lineTruncated: Boolean(current?.lineTruncated || incoming?.lineTruncated),
    trimmedOpposite,
  };
}

export function renderCodeEditorMarkup(
  text,
  { lang = "", filePath = "", maxLines = EDITOR_HIGHLIGHT_MAX_LINES, maxBytes = EDITOR_HIGHLIGHT_MAX_BYTES } = {}
) {
  const raw = String(text ?? "");
  const state = renderEditorHighlightHtml(raw, { lang, filePath, maxLines, maxBytes });
  const digitWidth = getGutterDigitWidth(state.lineCount);
  const gutterText = buildLineNumbersText(state.lineCount);
  const cls = state.degraded ? "wb-code-editor is-plain-fallback" : "wb-code-editor";
  const mode = state.degraded ? "plain" : "syntax";
  return {
    ...state,
    digitWidth,
    gutterText,
    markup:
      `<div class="${cls}" data-highlight-mode="${mode}" data-lang="${escHtml(state.lang)}" style="--wb-gutter-digits:${digitWidth};">` +
      `<div class="wb-code-gutter" aria-hidden="true">${gutterText}</div>` +
      `<div class="wb-code-stage">` +
      `<pre class="wb-code-highlight" aria-hidden="true"><code>${state.html}</code></pre>` +
      `<textarea id="file-editor-input" class="wb-file-editor" spellcheck="false" wrap="off">${escHtml(raw)}</textarea>` +
      `</div>` +
      `</div>`,
  };
}

export function applyEditorTabIndent(value, selectionStart, selectionEnd, indent = EDITOR_TAB_SPACES) {
  const str = String(value ?? "");
  const start = Math.max(0, Math.min(str.length, Number(selectionStart) || 0));
  const end = Math.max(start, Math.min(str.length, Number(selectionEnd) || start));
  const nextValue = `${str.slice(0, start)}${indent}${str.slice(end)}`;
  const nextPos = start + indent.length;
  return {
    value: nextValue,
    selectionStart: nextPos,
    selectionEnd: nextPos,
  };
}

const ENTER_BRACKET_PAIRS = {
  "{": "}",
  "[": "]",
  "(": ")",
};

export function applyEditorEnterIndent(value, selectionStart, selectionEnd, indent = EDITOR_TAB_SPACES) {
  const str = String(value ?? "");
  const start = Math.max(0, Math.min(str.length, Number(selectionStart) || 0));
  const end = Math.max(start, Math.min(str.length, Number(selectionEnd) || start));
  const indentUnit = String(indent ?? EDITOR_TAB_SPACES);

  const lineStart = str.lastIndexOf("\n", start - 1) + 1;
  const lineBefore = str.slice(lineStart, start);
  const baseIndent = lineBefore.match(/^[ \t]*/)?.[0] || "";

  const prevChar = start > 0 ? str[start - 1] : "";
  const nextChar = end < str.length ? str[end] : "";
  if (prevChar && ENTER_BRACKET_PAIRS[prevChar] === nextChar) {
    const innerIndent = `${baseIndent}${indentUnit}`;
    const inserted = `\n${innerIndent}\n${baseIndent}`;
    const nextValue = `${str.slice(0, start)}${inserted}${str.slice(end)}`;
    const nextPos = start + 1 + innerIndent.length;
    return {
      value: nextValue,
      selectionStart: nextPos,
      selectionEnd: nextPos,
    };
  }

  const trimmedBefore = lineBefore.replace(/[ \t]+$/, "");
  const lastChar = trimmedBefore.slice(-1);
  const extraIndent =
    lastChar === "{" || lastChar === "[" || lastChar === "(" || lastChar === ":"
      ? indentUnit
      : "";
  const nextIndent = `${baseIndent}${extraIndent}`;
  const inserted = `\n${nextIndent}`;
  const nextValue = `${str.slice(0, start)}${inserted}${str.slice(end)}`;
  const nextPos = start + inserted.length;
  return {
    value: nextValue,
    selectionStart: nextPos,
    selectionEnd: nextPos,
  };
}

export function applyEditorShiftTabOutdent(value, selectionStart, selectionEnd, indent = EDITOR_TAB_SPACES) {
  const str = String(value ?? "");
  const start = Math.max(0, Math.min(str.length, Number(selectionStart) || 0));
  const end = Math.max(start, Math.min(str.length, Number(selectionEnd) || start));
  const unitWidth = Math.max(1, String(indent ?? EDITOR_TAB_SPACES).length);

  const blockStart = str.lastIndexOf("\n", start - 1) + 1;
  const effectiveEnd = end > start && str[end - 1] === "\n" ? end - 1 : end;
  const nextNl = str.indexOf("\n", effectiveEnd);
  const blockEnd = nextNl === -1 ? str.length : nextNl;

  const removals = [];
  let cursor = blockStart;
  const outLines = [];

  while (cursor <= blockEnd) {
    const lineEndIdx = str.indexOf("\n", cursor);
    const lineEnd = lineEndIdx === -1 || lineEndIdx > blockEnd ? blockEnd : lineEndIdx;
    const line = str.slice(cursor, lineEnd);

    let removeCount = 0;
    if (line.startsWith("\t")) {
      removeCount = 1;
    } else {
      while (removeCount < unitWidth && removeCount < line.length && line[removeCount] === " ") {
        removeCount += 1;
      }
    }

    if (removeCount > 0) {
      removals.push({ start: cursor, end: cursor + removeCount, len: removeCount });
    }
    outLines.push(line.slice(removeCount));

    if (lineEnd >= blockEnd) break;
    cursor = lineEnd + 1;
  }

  const nextValue = `${str.slice(0, blockStart)}${outLines.join("\n")}${str.slice(blockEnd)}`;
  const shiftOffset = (pos) => {
    let delta = 0;
    for (const r of removals) {
      if (pos <= r.start) break;
      if (pos >= r.end) {
        delta += r.len;
      } else {
        delta += pos - r.start;
        break;
      }
    }
    return Math.max(0, pos - delta);
  };

  return {
    value: nextValue,
    selectionStart: shiftOffset(start),
    selectionEnd: shiftOffset(end),
  };
}
