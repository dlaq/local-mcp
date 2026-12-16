import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { escHtml, parseFileLink, renderMarkdown } from "../src/ui/public/markdown.js";
import { highlightCode } from "../src/ui/public/syntax-highlight.js";
import {
  extractNormalizedExtension,
  getDefaultPreviewMode,
  isDelimitedTableFileName,
  isHtmlFileName,
  isMarkdownFileName,
  isSvgFileName,
  isVisualPreviewRouteKind,
  parseDelimitedTable,
  resolveCsvDelimiter,
  resolvePreviewRouteKind,
  stripFileLocationAnchor,
  supportsSourceEditingToggle,
} from "../src/ui/public/preview-routing.js";

const root = fileURLToPath(new URL("../", import.meta.url));

test("parseFileLink handles Windows, macOS, localhost, encoded spaces, and line ranges while rejecting URLs", () => {
  assert.deepEqual(parseFileLink("file:///c:/Users/quietphoenix/repo/runtime-manager.cjs"), {
    path: "c:/Users/quietphoenix/repo/runtime-manager.cjs",
  });
  assert.deepEqual(parseFileLink("file:///C:/repo/.github/workflows/ci.yml#L10"), {
    path: "C:/repo/.github/workflows/ci.yml",
    line: 10,
  });
  assert.deepEqual(parseFileLink("file:///C:/repo/.github/workflows/ci.yml#L10-L20"), {
    path: "C:/repo/.github/workflows/ci.yml",
    line: 10,
    endLine: 20,
  });
  assert.deepEqual(parseFileLink("file:///Users/alice/workspace/app.py#L42"), {
    path: "/Users/alice/workspace/app.py",
    line: 42,
  });
  assert.deepEqual(parseFileLink("file://localhost/C:/my%20docs/readme%201.md#L3-L9"), {
    path: "C:/my docs/readme 1.md",
    line: 3,
    endLine: 9,
  });
  assert.deepEqual(parseFileLink("C:\\workspace\\SKILL.md"), {
    path: "C:\\workspace\\SKILL.md",
  });
  assert.deepEqual(parseFileLink("/C:/Users/quietphoenix/font-specimen.png"), {
    path: "C:/Users/quietphoenix/font-specimen.png",
  });
  assert.deepEqual(parseFileLink("./output/summary.csv"), {
    path: "./output/summary.csv",
  });
  assert.deepEqual(parseFileLink("src/ui/api.js:18:4"), {
    path: "src/ui/api.js",
    line: 18,
  });
  assert.equal(parseFileLink("https://example.com/docs/a.md"), undefined);
  assert.equal(parseFileLink("mailto:test@example.com"), undefined);
  assert.equal(parseFileLink("javascript:alert(1)"), undefined);
  assert.equal(parseFileLink("data:text/html,<script>alert(1)</script>"), undefined);
  assert.equal(parseFileLink("#only-fragment"), undefined);
  assert.equal(parseFileLink("file:///C:/bad%ZZpath.txt"), undefined);
  assert.equal(parseFileLink("file:///C:/a.txt?query=1"), undefined);
});

test("renderMarkdown renders file:/// links as clickable preview buttons without exposing raw file:/// URLs", () => {
  const md = [
    "- 排查入口：[runtime-manager.cjs](file:///c:/Users/quietphoenix/Documents/GitHub/local-mcp/desktop/runtime-manager.cjs#L10-L20)",
    "- CI 配置：[.github/workflows/ci.yml](file:///Users/alice/repo/.github/workflows/ci.yml#L42)",
    "- 外链：[LocalMCP](https://github.com/ssesweb/local-mcp)",
  ].join("\n");

  const html = renderMarkdown(md, { copyCodeLabel: "复制代码" });
  assert.ok(!html.includes("file:///"), "raw file:/// URI must never appear in rendered output");
  assert.ok(html.includes('data-action="open-file-link"'));
  assert.ok(html.includes('data-file-path="c:/Users/quietphoenix/Documents/GitHub/local-mcp/desktop/runtime-manager.cjs"'));
  assert.ok(html.includes('data-file-line="10"'));
  assert.ok(html.includes('data-file-end-line="20"'));
  assert.ok(html.includes(">L10-20<"));
  assert.ok(html.includes('data-file-path="/Users/alice/repo/.github/workflows/ci.yml"'));
  assert.ok(html.includes('data-file-line="42"'));
  assert.ok(html.includes('<a class="md-link" href="https://github.com/ssesweb/local-mcp" target="_blank" rel="noopener noreferrer">LocalMCP</a>'));
});

test("renderMarkdown supports CJK-friendly bold adjacent to Chinese punctuation", () => {
  const md = [
    "重点关注**亚马逊（Amazon US）**防水亲密毯市场。",
    "",
    "中文**「括号加粗」**与**（核心指标）**紧邻标点测试。",
  ].join("\n");

  const html = renderMarkdown(md);
  assert.ok(html.includes("<strong>亚马逊（Amazon US）</strong>"), html);
  assert.ok(html.includes("<strong>「括号加粗」</strong>"), html);
  assert.ok(html.includes("<strong>（核心指标）</strong>"), html);
});

test("renderMarkdown parses GFM tables directly after a paragraph without a blank line and handles alignments/wide tables", () => {
  const md = [
    "**核心竞品对比**",
    "| 品牌 | 价格 | 评分 | 月销量 |",
    "| :--- | :---: | ---: | ---: |",
    "| BrandA | $29.99 | 4.8 | 1200 |",
    "| BrandB | $34.99 | 4.6 | 980 |",
  ].join("\n");

  const html = renderMarkdown(md);
  assert.ok(html.includes('<p class="md-p"><strong>核心竞品对比</strong></p>'));
  assert.ok(html.includes("md-table-wide"));
  assert.ok(html.includes('<th style="text-align:center">价格</th>'));
  assert.ok(html.includes('<td style="text-align:right">1200</td>'));
});

test("renderMarkdown supports nested lists, task lists, blockquotes, hr, strikethrough, and Windows backslash links", () => {
  const md = [
    "> 引用内**加粗**与 `inline`",
    ">",
    "> - 引用列表项",
    "",
    "---",
    "",
    "- [x] 完成项目 A",
    "  - 嵌套子项 1",
    "  3. 从 3 开始的有序项",
    "- [ ] 待办项目 B",
    "",
    "区间 10~20 保留原样，~~已删除文本~~ 渲染删除线，路径 [ci](D:\\repo\\.github\\ci.yml)。",
  ].join("\n");

  const html = renderMarkdown(md);
  assert.ok(html.includes('<blockquote class="md-quote">'));
  assert.ok(html.includes('<hr class="md-hr" />'));
  assert.ok(html.includes("contains-task-list"));
  assert.ok(html.includes("md-task-box is-checked"));
  assert.ok(html.includes('<ol class="md-list" start="3">'));
  assert.ok(html.includes("10~20"));
  assert.ok(html.includes("<del>已删除文本</del>"));
  assert.ok(html.includes('data-file-path="D:\\repo\\.github\\ci.yml"'));
});

test("renderMarkdown highlights fenced code blocks and diff blocks safely", () => {
  const md = [
    "```ts",
    'const msg = "<script>alert(1)</script>";',
    "```",
    "",
    "```diff",
    "@@ -1,2 +1,2 @@",
    "-const a = 1;",
    "+const a = 2;",
    "```",
  ].join("\n");

  const html = renderMarkdown(md, { copyCodeLabel: "复制代码" });
  assert.ok(html.includes('<span class="sh-kw">const</span>'));
  assert.ok(html.includes("diff-hunk"));
  assert.ok(html.includes("diff-del"));
  assert.ok(html.includes("diff-add"));
  assert.ok(!html.includes("<script>alert(1)</script>"));
});

test("renderMarkdown blocks XSS vectors across HTML tags, URL schemes, and images", () => {
  const vectors = [
    '<script>alert("xss")</script>',
    '<img src=x onerror=alert(1)>',
    '<svg onload=alert(1)>',
    '<iframe src="javascript:alert(1)"></iframe>',
    "[click](javascript:alert(1))",
    "[vb](vbscript:msgbox(1))",
    "[data](data:text/html,<script>alert(1)</script>)",
    "[blob](blob:https://evil.test/123)",
    "![evil](javascript:alert(1))",
    "![local](file:///C:/secret.png)",
    "![dataimg](data:image/svg+xml,<svg onload=alert(1)>)",
  ].join("\n\n");

  const html = renderMarkdown(vectors);
  assert.ok(!/<script\b/i.test(html), "must never emit <script>");
  assert.ok(!/<img\b/i.test(html), "must never emit unsafe <img>");
  assert.ok(!/<iframe\b/i.test(html), "must never emit <iframe>");
  assert.ok(!/<svg\b[^>]*onload/i.test(html), "must never emit <svg onload>");
  assert.ok(!/href\s*=\s*["']\s*(?:javascript|vbscript|data|blob):/i.test(html), "must never emit unsafe href");
});

test("preview-routing aligns with JListFlow 462f13b for .md/.csv/.svg/.html and delimited CSV/TSV parsing", () => {
  assert.equal(resolvePreviewRouteKind("README.md"), "markdown");
  assert.equal(resolvePreviewRouteKind("guide.mdx"), "markdown");
  assert.equal(resolvePreviewRouteKind("data.csv"), "csv");
  assert.equal(resolvePreviewRouteKind("metrics.tsv"), "csv");
  assert.equal(resolvePreviewRouteKind("logo.svg"), "svg");
  assert.equal(resolvePreviewRouteKind("report.html"), "html");
  assert.equal(resolvePreviewRouteKind("report.htm"), "html");
  assert.equal(resolvePreviewRouteKind("server.js"), "text");
  assert.equal(resolvePreviewRouteKind("fake.mp4", { kind: "text" }), "text");
  assert.equal(resolvePreviewRouteKind("fake.pdf", { kind: "text" }), "text");
  assert.equal(resolvePreviewRouteKind("app.ts", { kind: "text", routeKind: "text" }), "text");
  assert.equal(resolvePreviewRouteKind("clip.ts", { kind: "video", mime: "video/mp2t" }), "video");
  assert.equal(resolvePreviewRouteKind("blob.bin", { kind: "text" }), "text");

  assert.equal(getDefaultPreviewMode("markdown"), "visual");
  assert.equal(getDefaultPreviewMode("svg"), "visual");
  assert.equal(getDefaultPreviewMode("html"), "visual");
  assert.equal(getDefaultPreviewMode("csv"), "table");
  assert.equal(getDefaultPreviewMode("text"), "source");

  assert.equal(isVisualPreviewRouteKind("markdown"), true);
  assert.equal(isVisualPreviewRouteKind("csv"), true);
  assert.equal(isVisualPreviewRouteKind("svg"), true);
  assert.equal(isVisualPreviewRouteKind("html"), true);
  assert.equal(isVisualPreviewRouteKind("text"), false);

  assert.equal(supportsSourceEditingToggle("markdown"), true);
  assert.equal(supportsSourceEditingToggle("csv"), true);
  assert.equal(supportsSourceEditingToggle("svg"), true);
  assert.equal(supportsSourceEditingToggle("html"), true);
  assert.equal(supportsSourceEditingToggle("text"), false);

  assert.equal(isHtmlFileName("report.html"), true);
  assert.equal(isSvgFileName("icon.svg"), true);
  assert.equal(isMarkdownFileName("notes.mdx"), true);
  assert.equal(isDelimitedTableFileName("sheet.tsv"), true);
  assert.equal(resolveCsvDelimiter("sheet.tsv"), "\t");
  assert.equal(resolveCsvDelimiter("sheet.csv"), ",");

  assert.equal(stripFileLocationAnchor("file:///C:/repo/a.md#L10-L20"), "C:/repo/a.md");
  assert.equal(extractNormalizedExtension("file:///Users/demo/report.HTML#L5"), ".html");

  const csvRaw = '\uFEFFName,"Price, USD",Units\r\n"Blanket ""Pro""",29.99,1200\r\n"Multi\nLine",19.50,450';
  const parsedCsv = parseDelimitedTable(csvRaw, ",");
  assert.equal(parsedCsv.totalRows, 3);
  assert.equal(parsedCsv.colCount, 3);
  assert.deepEqual(parsedCsv.rows[0], ["Name", "Price, USD", "Units"]);
  assert.deepEqual(parsedCsv.rows[1], ['Blanket "Pro"', "29.99", "1200"]);
  assert.deepEqual(parsedCsv.rows[2], ["Multi\nLine", "19.50", "450"]);
  assert.deepEqual(parsedCsv.numericCols, [false, true, true]);
});

test("security & UI contracts: HTML preview iframe forbids allow-same-origin and styles enforce DSH link blue & containment", () => {
  const appSrc = readFileSync(path.join(root, "src", "ui", "public", "app.js"), "utf8");
  assert.ok(appSrc.includes('sandbox="allow-scripts"'));
  assert.ok(!appSrc.includes("allow-same-origin"), "sandboxed HTML preview iframe must NEVER allow-same-origin");
  assert.ok(appSrc.includes('data-action="open-file-link"') || appSrc.includes('action === "open-file-link"'));

  const cssSrc = readFileSync(path.join(root, "src", "ui", "public", "styles.css"), "utf8");
  assert.ok(cssSrc.includes("--md-link: #366ec7;"));
  assert.ok(cssSrc.includes("--md-link: #6ea8fe;"));
  assert.ok(cssSrc.includes("grid-template-rows: minmax(0, 1fr);"));
  assert.ok(escHtml('<"ok">') === "&lt;&quot;ok&quot;&gt;");
});

test("highlightCode handles CRLF Windows newlines cleanly in markdown, yaml, and toml", () => {
  const crlfMd = "# Title\r\n\r\n- [x] **Done**\r\n1. Next step\r\n";
  const mdHtml = highlightCode(crlfMd, { filePath: "notes.md" });
  assert.ok(mdHtml.includes('<span class="sh-head"># Title</span>'));
  assert.ok(mdHtml.includes('<span class="sh-op">- </span>'));
  assert.ok(mdHtml.includes('<span class="sh-op">1. </span>'));
  assert.ok(!mdHtml.includes("\r"));

  const crlfYaml = "name: local-mcp\r\nport: 3000\r\n";
  const yamlHtml = highlightCode(crlfYaml, { filePath: "config.yml" });
  assert.ok(yamlHtml.includes('<span class="sh-prop">name</span>'));
  assert.ok(!yamlHtml.includes("\r"));
});

test("renderMarkdown resolves local image paths safely when resolveLocalImageUrl is provided", () => {
  const seen = [];
  const resolver = (filePath) => {
    seen.push(filePath);
    return {
      src: `/api/ui/workspace/file-raw?path=${encodeURIComponent(filePath)}&mode=preview&w=1600`,
      rawSrc: `/api/ui/workspace/file-raw?path=${encodeURIComponent(filePath)}&mode=raw`,
      deferSrc: false,
    };
  };

  const md = [
    "![LocalMCP 字体实机对比样张](C:/Users/quietphoenix/.gemini/antigravity/brain/4fa31529/font-specimen.png)",
    "",
    "![WinBackslash](C:\\Users\\quietphoenix\\shot.webp)",
    "",
    "![LeadingSlashWin](/C:/Users/quietphoenix/leading.jpg)",
    "",
    "![FileScheme](file:///C:/Users/quietphoenix/scheme%20shot.png)",
    "",
    "![RelativeImg](./images/demo.svg)",
    "",
    "![RefImg][fig1]",
    "",
    "行内图标 [![InlineBadge](badge.png)](https://localmcp.net) 测试。",
    "",
    "![NotAnImage](C:/Users/quietphoenix/.env)",
    "",
    "![TextFile](C:/Users/quietphoenix/notes.txt)",
    "",
    "[fig1]: /Users/alice/docs/arch.png",
  ].join("\n");

  const html = renderMarkdown(md, { resolveLocalImageUrl: resolver });
  assert.ok(!html.includes("file:///"), "must never emit raw file:/// URLs");
  assert.ok(html.includes('<figure class="md-figure">'));
  assert.ok(html.includes('<figcaption class="md-figcaption">LocalMCP 字体实机对比样张</figcaption>'));
  assert.ok(html.includes('data-local-image="1"'));
  assert.ok(html.includes('data-local-path="C:/Users/quietphoenix/.gemini/antigravity/brain/4fa31529/font-specimen.png"'));
  assert.ok(html.includes('data-local-path="C:\\Users\\quietphoenix\\shot.webp"'));
  assert.ok(html.includes('data-local-path="C:/Users/quietphoenix/leading.jpg"'));
  assert.ok(html.includes('data-local-path="C:/Users/quietphoenix/scheme shot.png"'));
  assert.ok(html.includes('data-local-path="./images/demo.svg"'));
  assert.ok(html.includes('data-local-path="/Users/alice/docs/arch.png"'));
  assert.ok(html.includes('class="md-img md-img-inline"'));
  assert.ok(!html.includes(".env&amp;mode="), "non-image local files must never resolve to <img>");
  assert.ok(!html.includes("notes.txt&amp;mode="), "non-image local files must never resolve to <img>");
  assert.ok(html.includes('<span class="md-img-alt">NotAnImage</span>'));
  assert.equal(seen.length, 7);

  const mobileHtml = renderMarkdown("![MobileShot](C:/tmp/a.png)", {
    resolveLocalImageUrl: (p) => ({
      src: `/api/ui/workspace/file-raw?path=${encodeURIComponent(p)}&mode=preview`,
      deferSrc: true,
    }),
  });
  assert.ok(mobileHtml.includes('data-local-src="/api/ui/workspace/file-raw?'));
  assert.ok(!/\ssrc="/.test(mobileHtml), "deferred mobile image must not emit eager src attribute");

  const hostileHtml = renderMarkdown("![Bad](C:/tmp/a.png)\n\n![Bad2](C:/tmp/b.png)", {
    resolveLocalImageUrl: (p) => (p.endsWith("a.png") ? "javascript:alert(1)" : "//evil.test/x.png"),
  });
  assert.ok(!/<img\b/i.test(hostileHtml), "unsafe resolver URLs must be rejected");
});

test("renderMarkdown renders GitHub-style Alerts and Antigravity carousel blocks", () => {
  const md = [
    "> [!NOTE]",
    "> 上图仅为字形样张。若选 **方案 1** 或 `public/fonts/`。",
    "",
    "> [!TIP]  ",
    "> 使用双空格硬换行也能正确识别。",
    "",
    "> [!IMPORTANT]",
    ">",
    "> 独立分段提示内容。",
    "",
    "> [!WARNING] 单行警告说明",
    "",
    "> [!CAUTION]",
    "> 高风险操作提示。",
    "",
    "> [!UNKNOWN]",
    "> 未知标识保留普通引用。",
    "",
    "````carousel",
    "![Slide1](C:/tmp/slide1.png)",
    "<!-- slide -->",
    "```js",
    "const x = 1;",
    "```",
    "````",
  ].join("\n");

  const html = renderMarkdown(md, {
    resolveLocalImageUrl: (p) => `/api/ui/workspace/file-raw?path=${encodeURIComponent(p)}&mode=preview`,
  });
  assert.ok(html.includes('class="md-alert md-alert-note" data-alert-type="note"'));
  assert.ok(html.includes('class="md-alert md-alert-tip" data-alert-type="tip"'));
  assert.ok(html.includes('class="md-alert md-alert-important" data-alert-type="important"'));
  assert.ok(html.includes('class="md-alert md-alert-warning" data-alert-type="warning"'));
  assert.ok(html.includes('class="md-alert md-alert-caution" data-alert-type="caution"'));
  assert.ok(!html.includes("[!NOTE]"), "raw [!NOTE] marker must be stripped");
  assert.ok(!html.includes("[!TIP]"), "raw [!TIP] marker must be stripped");
  assert.ok(html.includes("<strong>方案 1</strong>"));
  assert.ok(html.includes('<blockquote class="md-quote">'));
  assert.ok(html.includes("[!UNKNOWN]"));
  assert.ok(html.includes('class="md-carousel" data-slide-count="2"'));
  assert.ok(html.includes("SLIDE 01 / 02"));
  assert.ok(html.includes("SLIDE 02 / 02"));
  assert.ok(html.includes('data-local-path="C:/tmp/slide1.png"'));
});
