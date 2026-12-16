// Standard CommonMark + GFM + CJK-friendly + file:/// renderer for LocalMCP Remote Chat (/remote/chat).
import { isExplicitFilePath, normalizeUri, parseFileLink, parseMarkdown } from "./markdown-parser.js";
import { highlightCode } from "./syntax-highlight.js";

export { parseFileLink };

export function escHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const IMAGE_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "heic", "heif",
]);

const DOCUMENT_EXTS = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "csv", "tsv", "ppt", "pptx", "odt", "ods", "odp",
]);

const CODE_EXTS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx",
  "py", "pyw", "pyi", "sh", "bash", "zsh", "fish", "ps1", "psm1", "bat", "cmd",
  "json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "conf", "cfg", "env",
  "html", "htm", "xml", "css", "scss", "less", "sql", "go", "rs", "c", "h",
  "cpp", "cc", "cxx", "hpp", "java", "kt", "swift", "rb", "php", "vue", "svelte",
]);

function fileExtension(filePath) {
  const raw = String(filePath || "");
  const slash = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
  const base = raw.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function classifyLinkPath(filePath) {
  const ext = fileExtension(filePath);
  if (!ext) return "file";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (DOCUMENT_EXTS.has(ext)) return "document";
  if (CODE_EXTS.has(ext)) return "code";
  return "file";
}

const ICON_SVG_ATTR =
  'class="md-link-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

const LINK_ICONS = {
  code: `<svg ${ICON_SVG_ATTR}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"></path><polyline points="14 2 14 8 20 8"></polyline><path d="m10 13-2 2 2 2"></path><path d="m14 17 2-2-2-2"></path></svg>`,
  image: `<svg ${ICON_SVG_ATTR}><rect width="18" height="18" x="3" y="3" rx="2" ry="2"></rect><circle cx="9" cy="9" r="2"></circle><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"></path></svg>`,
  document: `<svg ${ICON_SVG_ATTR}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" x2="8" y1="13" y2="13"></line><line x1="16" x2="8" y1="17" y2="17"></line><line x1="10" x2="8" y1="9" y2="9"></line></svg>`,
  file: `<svg ${ICON_SVG_ATTR}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`,
};

const TASK_CHECK_SVG =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';

const ALERT_ICON_ATTR =
  'class="md-alert-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

const ALERT_META = {
  note: {
    label: "NOTE",
    icon: `<svg ${ALERT_ICON_ATTR}><circle cx="12" cy="12" r="10"></circle><path d="M12 16v-4"></path><path d="M12 8h.01"></path></svg>`,
  },
  tip: {
    label: "TIP",
    icon: `<svg ${ALERT_ICON_ATTR}><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"></path><path d="M9 18h6"></path><path d="M10 22h4"></path></svg>`,
  },
  important: {
    label: "IMPORTANT",
    icon: `<svg ${ALERT_ICON_ATTR}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path><path d="M12 7v2"></path><path d="M12 13h.01"></path></svg>`,
  },
  warning: {
    label: "WARNING",
    icon: `<svg ${ALERT_ICON_ATTR}><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"></path><path d="M12 9v4"></path><path d="M12 17h.01"></path></svg>`,
  },
  caution: {
    label: "CAUTION",
    icon: `<svg ${ALERT_ICON_ATTR}><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"></polygon><line x1="12" x2="12" y1="8" y2="12"></line><line x1="12" x2="12.01" y1="16" y2="16"></line></svg>`,
  },
};

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|[ \t]+|$)/i;

function sanitizeExternalUrl(rawUrl) {
  const normalized = normalizeUri(String(rawUrl || "").trim());
  if (!normalized || isExplicitFilePath(normalized)) return "";
  try {
    const protocol = new URL(normalized).protocol;
    if (protocol === "http:" || protocol === "https:" || protocol === "mailto:") {
      return normalized;
    }
    return "";
  } catch {
    return "";
  }
}

function safeRemoteImageUrl(rawUrl) {
  const normalized = normalizeUri(String(rawUrl || "").trim());
  if (!normalized || isExplicitFilePath(normalized)) return "";
  try {
    const protocol = new URL(normalized).protocol;
    return protocol === "http:" || protocol === "https:" ? normalized : "";
  } catch {
    return "";
  }
}

function safeResolvedImageSrc(rawSrc) {
  const s = String(rawSrc || "").trim();
  if (!s) return "";
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  try {
    const protocol = new URL(s).protocol;
    return protocol === "http:" || protocol === "https:" ? s : "";
  } catch {
    return "";
  }
}

function collectReferenceTargets(nodes, targets) {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    if (node.type === "definition" && node.identifier) {
      const id = String(node.identifier).toUpperCase();
      if (!targets.definitions.has(id)) targets.definitions.set(id, node);
    } else if (node.type === "footnoteDefinition" && node.identifier) {
      const id = String(node.identifier).toUpperCase();
      if (!targets.footnotes.has(id)) targets.footnotes.set(id, node);
    }
    if (Array.isArray(node.children)) {
      collectReferenceTargets(node.children, targets);
    }
  }
}

function plainTextFromNodes(nodes) {
  if (!Array.isArray(nodes)) return "";
  let out = "";
  for (const n of nodes) {
    if (!n || typeof n !== "object") continue;
    if (typeof n.value === "string") out += n.value;
    else if (Array.isArray(n.children)) out += plainTextFromNodes(n.children);
  }
  return out;
}

function shortBaseName(filePath) {
  const clean = String(filePath || "").replace(/[\\/]+$/, "");
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) || clean : clean;
}

function renderAnchor(url, childrenHtml, plainLabel, ctx) {
  const file = parseFileLink(url);
  if (file) {
    const kind = classifyLinkPath(file.path);
    const icon = LINK_ICONS[kind] || LINK_ICONS.file;
    const trimmedPlain = String(plainLabel || "").trim();
    const displayHtml =
      /^file:\/\//i.test(trimmedPlain) && file.path
        ? escHtml(shortBaseName(file.path))
        : childrenHtml || escHtml(shortBaseName(file.path));
    const lineRange = file.line
      ? file.endLine && file.endLine > file.line
        ? `L${file.line}-${file.endLine}`
        : `L${file.line}`
      : "";
    const alreadyHasLine =
      lineRange &&
      (trimmedPlain.includes(`#L${file.line}`) ||
        trimmedPlain.includes(`:${file.line}`) ||
        trimmedPlain.includes(lineRange));
    const lineBadge =
      lineRange && !alreadyHasLine ? `<span class="md-file-line">${escHtml(lineRange)}</span>` : "";
    const titleStr = file.line
      ? `${file.path}#L${file.line}${file.endLine && file.endLine > file.line ? `-L${file.endLine}` : ""}`
      : file.path;
    const lineAttr = file.line ? ` data-file-line="${file.line}"` : "";
    const endLineAttr = file.endLine ? ` data-file-end-line="${file.endLine}"` : "";
    return `<button type="button" class="md-file-link" data-testid="markdown-file-reference" data-action="open-file-link" data-file-path="${escHtml(file.path)}"${lineAttr}${endLineAttr} title="${escHtml(titleStr)}">${icon}<span class="md-file-link-text">${displayHtml}</span>${lineBadge}</button>`;
  }

  const safeHref = sanitizeExternalUrl(url);
  if (!safeHref) return childrenHtml || escHtml(plainLabel || "");
  return `<a class="md-link" href="${escHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${childrenHtml}</a>`;
}

function resolveImageSpec(url, alt, title, ctx) {
  const altText = String(alt || "");
  const titleText = String(title || "");
  const remoteSrc = safeRemoteImageUrl(url);
  if (remoteSrc) {
    return {
      kind: "remote",
      src: remoteSrc,
      deferSrc: false,
      rawSrc: "",
      localPath: "",
      alt: altText,
      title: titleText,
    };
  }
  if (typeof ctx?.resolveLocalImageUrl === "function") {
    const file = parseFileLink(url);
    if (file && file.path && classifyLinkPath(file.path) === "image") {
      const resolved = ctx.resolveLocalImageUrl(file.path, { alt: altText, title: titleText });
      const rawObj =
        typeof resolved === "string"
          ? { src: resolved }
          : resolved && typeof resolved === "object"
          ? resolved
          : null;
      const safeSrc = safeResolvedImageSrc(rawObj?.src);
      if (safeSrc) {
        const safeRaw = safeResolvedImageSrc(rawObj?.rawSrc);
        return {
          kind: "local",
          src: safeSrc,
          deferSrc: Boolean(rawObj?.deferSrc),
          rawSrc: safeRaw,
          localPath: file.path,
          alt: altText,
          title: titleText,
        };
      }
    }
  }
  return {
    kind: "none",
    src: "",
    deferSrc: false,
    rawSrc: "",
    localPath: "",
    alt: altText,
    title: titleText,
  };
}

function renderImageSpec(spec, { standalone = false } = {}) {
  if (!spec || spec.kind === "none") {
    return spec?.alt ? `<span class="md-img-alt">${escHtml(spec.alt)}</span>` : "";
  }
  const cls = standalone ? "md-img" : "md-img md-img-inline";
  const attrs = [`class="${cls}"`];
  if (spec.deferSrc) {
    attrs.push(`data-local-src="${escHtml(spec.src)}"`);
  } else {
    attrs.push(`src="${escHtml(spec.src)}"`);
  }
  attrs.push(`alt="${escHtml(spec.alt)}"`);
  if (spec.title) attrs.push(`title="${escHtml(spec.title)}"`);
  if (spec.kind === "local") {
    attrs.push('data-local-image="1"');
    attrs.push(`data-local-path="${escHtml(spec.localPath)}"`);
    if (spec.rawSrc) attrs.push(`data-raw-src="${escHtml(spec.rawSrc)}"`);
  }
  attrs.push('loading="lazy"', 'decoding="async"', 'referrerpolicy="no-referrer"');
  const imgTag = `<img ${attrs.join(" ")} />`;
  if (!standalone) return imgTag;
  const caption = spec.alt ? `<figcaption class="md-figcaption">${escHtml(spec.alt)}</figcaption>` : "";
  return `<figure class="md-figure">${imgTag}${caption}</figure>`;
}

function renderImage(url, alt, ctx, { title = "", standalone = false } = {}) {
  return renderImageSpec(resolveImageSpec(url, alt, title, ctx), { standalone });
}

function getStandaloneImageNode(node, ctx) {
  if (!node || node.type !== "paragraph" || ctx?.inLink) return null;
  const children = Array.isArray(node.children) ? node.children : [];
  let imgNode = null;
  for (const ch of children) {
    if (!ch || typeof ch !== "object") continue;
    if (ch.type === "text" && !String(ch.value || "").trim()) continue;
    if ((ch.type === "image" || ch.type === "imageReference") && !imgNode) {
      imgNode = ch;
      continue;
    }
    return null;
  }
  return imgNode;
}

function renderParagraph(node, ctx) {
  const standaloneImg = getStandaloneImageNode(node, ctx);
  if (standaloneImg) {
    if (standaloneImg.type === "image") {
      const spec = resolveImageSpec(standaloneImg.url, standaloneImg.alt, standaloneImg.title, ctx);
      if (spec.kind !== "none") {
        return renderImageSpec(spec, { standalone: true });
      }
      return `<p class="md-p">${renderImageSpec(spec, { standalone: false })}</p>`;
    } else if (standaloneImg.type === "imageReference") {
      const id = String(standaloneImg.identifier || "").toUpperCase();
      const def = ctx.targets.definitions.get(id);
      if (def) {
        const spec = resolveImageSpec(def.url, standaloneImg.alt, def.title, ctx);
        if (spec.kind !== "none") {
          return renderImageSpec(spec, { standalone: true });
        }
        return `<p class="md-p">${renderImageSpec(spec, { standalone: false })}</p>`;
      }
    }
  }
  return `<p class="md-p">${renderChildren(node.children, { ...ctx, inInline: true })}</p>`;
}

function extractBlockquoteAlert(node) {
  const blocks = Array.isArray(node?.children) ? node.children : [];
  if (blocks.length === 0) return null;
  const first = blocks[0];
  if (!first || first.type !== "paragraph" || !Array.isArray(first.children) || first.children.length === 0) {
    return null;
  }
  const firstInline = first.children[0];
  if (!firstInline || firstInline.type !== "text" || typeof firstInline.value !== "string") {
    return null;
  }
  const m = ALERT_MARKER_RE.exec(firstInline.value);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  const restText = firstInline.value.slice(m[0].length);
  let nextFirstInlines = first.children.slice(1);
  if (restText) {
    nextFirstInlines = [{ ...firstInline, value: restText }, ...nextFirstInlines];
  } else if (nextFirstInlines[0]?.type === "break") {
    nextFirstInlines = nextFirstInlines.slice(1);
  }
  const bodyBlocks =
    nextFirstInlines.length > 0
      ? [{ ...first, children: nextFirstInlines }, ...blocks.slice(1)]
      : blocks.slice(1);
  return { kind, bodyBlocks };
}

function renderBlockquote(node, ctx) {
  const alert = extractBlockquoteAlert(node);
  if (alert && ALERT_META[alert.kind]) {
    const meta = ALERT_META[alert.kind];
    const bodyHtml = renderChildren(alert.bodyBlocks, { ...ctx, inBlockquote: true });
    return `<div class="md-alert md-alert-${alert.kind}" data-alert-type="${alert.kind}" role="note"><div class="md-alert-title">${meta.icon}<span>${meta.label}</span></div>${bodyHtml ? `<div class="md-alert-body">${bodyHtml}</div>` : ""}</div>`;
  }
  return `<blockquote class="md-quote">${renderChildren(node.children, { ...ctx, inBlockquote: true })}</blockquote>`;
}

function listItemLoose(item) {
  if (typeof item.spread === "boolean") return item.spread;
  return Array.isArray(item.children) && item.children.length > 1;
}

function listLoose(list) {
  if (list.spread) return true;
  return Array.isArray(list.children) && list.children.some(listItemLoose);
}

function renderList(node, ctx) {
  const loose = listLoose(node);
  const items = Array.isArray(node.children) ? node.children : [];
  const hasTasks = items.some((item) => typeof item?.checked === "boolean");
  const tag = node.ordered ? "ol" : "ul";
  const startAttr = node.ordered && typeof node.start === "number" && node.start !== 1 ? ` start="${node.start}"` : "";
  const cls = `md-list${hasTasks ? " contains-task-list" : ""}`;
  const itemsHtml = items.map((item) => renderListItem(item, loose, ctx)).join("");
  return `<${tag} class="${cls}"${startAttr}>${itemsHtml}</${tag}>`;
}

function renderListItem(item, loose, ctx) {
  const children = Array.isArray(item.children) ? item.children : [];
  const isTask = typeof item.checked === "boolean";
  const parts = [];
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child.type === "paragraph") {
      const inner = renderChildren(child.children, ctx);
      parts.push(loose ? `<p class="md-p">${inner}</p>` : i === 0 ? inner : `<p class="md-p">${inner}</p>`);
    } else {
      parts.push(renderNode(child, ctx));
    }
  }
  const bodyHtml = parts.join("");
  if (isTask) {
    const checked = item.checked === true;
    return `<li class="md-task-item"><span class="md-task-box${checked ? " is-checked" : ""}" aria-hidden="true">${checked ? TASK_CHECK_SVG : ""}</span><div class="md-task-content">${bodyHtml}</div></li>`;
  }
  return `<li>${bodyHtml}</li>`;
}

function renderTable(node, ctx) {
  const align = Array.isArray(node.align) ? node.align : null;
  const rows = Array.isArray(node.children) ? node.children : [];
  const [headRow, ...bodyRows] = rows;
  const columns = align ? align.length : headRow?.children?.length || 0;
  if (columns === 0) return "";
  const wide = columns >= 4 && !ctx.inBlockquote;

  const renderRow = (row, cellTag) => {
    const rowCells = Array.isArray(row?.children) ? row.children : [];
    const cellsHtml = [];
    for (let idx = 0; idx < columns; idx += 1) {
      const cell = rowCells[idx];
      const cellAlign = align?.[idx];
      const alignStyle = cellAlign ? ` style="text-align:${escHtml(cellAlign)}"` : "";
      const inner = cell ? renderChildren(cell.children, ctx) : "";
      cellsHtml.push(`<${cellTag}${alignStyle}>${inner}</${cellTag}>`);
    }
    return `<tr>${cellsHtml.join("")}</tr>`;
  };

  const thead = headRow ? `<thead>${renderRow(headRow, "th")}</thead>` : "";
  const tbody = bodyRows.length ? `<tbody>${bodyRows.map((r) => renderRow(r, "td")).join("")}</tbody>` : "";
  const wrapCls = `md-table-wrap${wide ? " md-table-wide" : " md-table-fill"}`;
  const tabIdx = wide ? ' tabindex="0"' : "";
  return `<div class="${wrapCls}"${tabIdx}><table class="md-table">${thead}${tbody}</table></div>`;
}

function renderCarousel(rawBody, ctx) {
  const slides = String(rawBody || "")
    .split(/^\s*<!--\s*slide\s*-->\s*$/im)
    .map((s) => s.trim())
    .filter(Boolean);
  if (slides.length === 0) return "";
  const total = String(slides.length).padStart(2, "0");
  const slidesHtml = slides
    .map((slideMd, idx) => {
      const num = String(idx + 1).padStart(2, "0");
      const slideInner = renderMarkdownInner(slideMd, {
        copyCodeLabel: ctx.copyCodeLabel,
        resolveLocalImageUrl: ctx.resolveLocalImageUrl,
        inCarousel: true,
      });
      return `<div class="md-carousel-slide"><div class="md-carousel-bar"><span>SLIDE ${num} / ${total}</span></div><div class="md-carousel-body">${slideInner}</div></div>`;
    })
    .join("");
  return `<div class="md-carousel" data-slide-count="${slides.length}">${slidesHtml}</div>`;
}

function renderCode(node, ctx) {
  const rawLang = String(node.lang || "").trim();
  const langMatch = /^[\w-]+/.exec(rawLang);
  const lang = langMatch ? langMatch[0].slice(0, 24) : "";
  const lowerLang = lang.toLowerCase();
  const codeText = String(node.value ?? "");
  if (lowerLang === "carousel" && !ctx.inCarousel) {
    const carouselHtml = renderCarousel(codeText, ctx);
    if (carouselHtml) return carouselHtml;
  }
  const isDiff = lowerLang === "diff" || lowerLang === "patch";
  const bodyHtml = !codeText
    ? ""
    : isDiff
    ? renderDiffLines(codeText)
    : lang
    ? highlightCode(codeText, { lang })
    : escHtml(codeText);

  return `
    <div class="md-code-card">
      <div class="md-code-bar">
        <span class="md-code-lang">${escHtml(lang || "code")}</span>
        <button type="button" class="md-copy-btn" data-action="copy-raw" data-copy="${escHtml(codeText)}">${escHtml(ctx.copyCodeLabel)}</button>
      </div>
      <pre class="md-pre${isDiff ? " is-diff" : ""}"><code>${bodyHtml}</code></pre>
    </div>
  `;
}

function referenceSuffix(node) {
  if (node.referenceType === "collapsed") return "][]";
  if (node.referenceType === "full") return `][${node.label ?? node.identifier ?? ""}]`;
  return "]";
}

function renderChildren(nodes, ctx) {
  if (!Array.isArray(nodes)) return "";
  return nodes.map((child) => renderNode(child, ctx)).join("");
}

function renderNode(node, ctx) {
  if (!node || typeof node !== "object") return "";
  switch (node.type) {
    case "text":
      return escHtml(node.value);
    case "paragraph":
      return renderParagraph(node, ctx);
    case "heading": {
      const depth = Math.min(6, Math.max(1, Number(node.depth) || 1));
      return `<h${depth} class="md-h md-h${depth}">${renderChildren(node.children, ctx)}</h${depth}>`;
    }
    case "blockquote":
      return renderBlockquote(node, ctx);
    case "thematicBreak":
      return `<hr class="md-hr" />`;
    case "break":
      return "<br />";
    case "strong":
      return `<strong>${renderChildren(node.children, ctx)}</strong>`;
    case "emphasis":
      return `<em>${renderChildren(node.children, ctx)}</em>`;
    case "delete":
      return `<del>${renderChildren(node.children, ctx)}</del>`;
    case "inlineCode": {
      const normalized = String(node.value ?? "").replace(/\r?\n|\r/g, " ");
      return `<code class="md-inline-code">${escHtml(normalized)}</code>`;
    }
    case "html":
      return ctx.inInline ? escHtml(node.value) : `<p class="md-p md-raw-html">${escHtml(node.value)}</p>`;
    case "code":
      return renderCode(node, ctx);
    case "list":
      return renderList(node, ctx);
    case "listItem":
      return renderListItem(node, listItemLoose(node), ctx);
    case "table":
      return renderTable(node, ctx);
    case "link": {
      const childCtx = { ...ctx, inLink: true, inInline: true };
      return renderAnchor(node.url, renderChildren(node.children, childCtx), plainTextFromNodes(node.children), ctx);
    }
    case "linkReference": {
      const id = String(node.identifier || "").toUpperCase();
      const def = ctx.targets.definitions.get(id);
      const childCtx = { ...ctx, inInline: true };
      if (!def) {
        return `[${renderChildren(node.children, childCtx)}${escHtml(referenceSuffix(node))}`;
      }
      return renderAnchor(def.url, renderChildren(node.children, { ...childCtx, inLink: true }), plainTextFromNodes(node.children), ctx);
    }
    case "image":
      return renderImage(node.url, node.alt, ctx, { title: node.title, standalone: false });
    case "imageReference": {
      const id = String(node.identifier || "").toUpperCase();
      const def = ctx.targets.definitions.get(id);
      if (!def) return escHtml(`![${node.alt ?? ""}${referenceSuffix(node)}`);
      return renderImage(def.url, node.alt, ctx, { title: def.title, standalone: false });
    }
    case "footnoteReference": {
      const id = String(node.identifier || "").toUpperCase();
      if (!ctx.footnoteCounts.has(id)) ctx.footnoteOrder.push(id);
      ctx.footnoteCounts.set(id, (ctx.footnoteCounts.get(id) || 0) + 1);
      const num = ctx.footnoteOrder.indexOf(id) + 1;
      return `<sup class="md-fn-ref">[${num}]</sup>`;
    }
    case "definition":
    case "footnoteDefinition":
      return "";
    default:
      return Array.isArray(node.children) ? renderChildren(node.children, ctx) : "";
  }
}

function renderFootnoteSection(ctx) {
  if (ctx.footnoteOrder.length === 0) return "";
  const items = [];
  for (const id of ctx.footnoteOrder) {
    const def = ctx.targets.footnotes.get(id);
    if (!def) continue;
    const bodyHtml = renderChildren(def.children, ctx);
    items.push(`<li>${bodyHtml}</li>`);
  }
  if (items.length === 0) return "";
  return `<section class="md-footnotes" data-footnotes="1"><ol class="md-list">${items.join("")}</ol></section>`;
}

function renderMarkdownInner(source, { copyCodeLabel = "复制代码", resolveLocalImageUrl = null, inCarousel = false } = {}) {
  const raw = String(source ?? "").replace(/\r\n?/g, "\n").trim();
  if (!raw) return "";

  const ast = parseMarkdown(raw);
  const targets = { definitions: new Map(), footnotes: new Map() };
  collectReferenceTargets(ast.children, targets);

  const ctx = {
    copyCodeLabel,
    resolveLocalImageUrl: typeof resolveLocalImageUrl === "function" ? resolveLocalImageUrl : null,
    inBlockquote: false,
    inCarousel: Boolean(inCarousel),
    inLink: false,
    inInline: false,
    targets,
    footnoteOrder: [],
    footnoteCounts: new Map(),
  };

  const bodyHtml = (ast.children || [])
    .map((node) => {
      if (node.type === "paragraph") {
        return renderParagraph(node, ctx);
      }
      if (node.type === "heading") {
        const depth = Math.min(6, Math.max(1, Number(node.depth) || 1));
        return `<h${depth} class="md-h md-h${depth}">${renderChildren(node.children, { ...ctx, inInline: true })}</h${depth}>`;
      }
      return renderNode(node, ctx);
    })
    .join("");

  const footnotesHtml = renderFootnoteSection(ctx);
  return `${bodyHtml}${footnotesHtml}`;
}

export function renderMarkdown(source, { copyCodeLabel = "复制代码", resolveLocalImageUrl = null } = {}) {
  const innerHtml = renderMarkdownInner(source, { copyCodeLabel, resolveLocalImageUrl, inCarousel: false });
  if (!innerHtml) return "";
  return `<div class="md-prose">${innerHtml}</div>`;
}

export function renderDiffLines(rawText) {
  const lines = String(rawText || "").replace(/\r\n?/g, "\n").split("\n");
  return lines
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("*** ")) {
        return `<span class="diff-ln diff-meta">${escHtml(line)}</span>`;
      }
      if (line.startsWith("@@")) {
        return `<span class="diff-ln diff-hunk">${escHtml(line)}</span>`;
      }
      if (line.startsWith("+")) {
        return `<span class="diff-ln diff-add">${escHtml(line)}</span>`;
      }
      if (line.startsWith("-")) {
        return `<span class="diff-ln diff-del">${escHtml(line)}</span>`;
      }
      return `<span class="diff-ln">${escHtml(line)}</span>`;
    })
    .join("\n");
}
