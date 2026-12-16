import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { normalizeUri } from "micromark-util-sanitize-uri";
import { cjkFriendlyStrong } from "./cjk-friendly-strong.js";
import { isExplicitFilePath, parseFileLink } from "./file-link.js";
import { windowsPathDestinations } from "./windows-path-destinations.js";

const GFM_OPTIONS = { singleTilde: false };

export function parseMarkdown(text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  return fromMarkdown(normalized, {
    extensions: [gfm(GFM_OPTIONS), cjkFriendlyStrong()],
    mdastExtensions: [gfmFromMarkdown(), windowsPathDestinations()],
  });
}

export { isExplicitFilePath, normalizeUri, parseFileLink };
