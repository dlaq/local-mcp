import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  appendFile,
  cp,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";
import { fastSearchCandidateFiles } from "../core/fast-search.js";
import {
  extractStatMetadata,
  formatSearchMatchMeta,
  isSkippedRelativePath,
  matchesExtensions,
  matchesFileType,
  matchesTimeFilters,
  normalizeSearchOptions,
  sortSearchEntries,
} from "../core/search-filters.js";
import { applyPatchOperations } from "./apply-patch.js";

const MAX_LINE_READ_FILE_BYTES = 16 * 1024 * 1024;
const MAX_STAT_HASH_BYTES = 50 * 1024 * 1024;
const MAX_TRANSFER_CHUNK_BYTES = 1048576;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SORT_CANDIDATES = 20000;

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function normalizePathForCompare(rawPath) {
  let clean = path.resolve(String(rawPath || ""));
  const root = path.parse(clean).root;
  while (clean.length > root.length && (clean.endsWith("/") || clean.endsWith("\\"))) {
    clean = clean.slice(0, -1);
  }
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

async function resolveNormalizedComparePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  try {
    return normalizePathForCompare(await realpath(resolved));
  } catch {
    const parent = path.dirname(resolved);
    try {
      const realParent = await realpath(parent);
      return normalizePathForCompare(path.join(realParent, path.basename(resolved)));
    } catch {
      return normalizePathForCompare(resolved);
    }
  }
}

function isSameOrSubPath(parentNorm, childNorm) {
  if (!parentNorm || !childNorm) return false;
  if (parentNorm === childNorm) return true;
  const rel = path.relative(parentNorm, childNorm);
  return Boolean(rel && rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel));
}

async function assertNotProtectedRootOrHome(targetPath, config, actionLabel) {
  const targetNorm = await resolveNormalizedComparePath(targetPath);
  const parsedRoot = normalizePathForCompare(path.parse(targetNorm).root);
  if (targetNorm === parsedRoot) {
    throw new Error(`Refusing to ${actionLabel} filesystem root "${targetPath}".`);
  }
  const homeNorm = await resolveNormalizedComparePath(os.homedir());
  if (targetNorm === homeNorm) {
    throw new Error(`Refusing to ${actionLabel} user home directory "${targetPath}".`);
  }
  const roots = Array.isArray(config?.state?.allowedRoots) ? config.state.allowedRoots : [];
  for (const r of roots) {
    const rootNorm = await resolveNormalizedComparePath(r);
    if (targetNorm === rootNorm) {
      throw new Error(`Refusing to ${actionLabel} authorized root directory "${targetPath}".`);
    }
  }
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function normalizeToEol(text, eol) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\n/g, eol);
}

function findAllOccurrences(haystack, needle) {
  if (!needle) return [];
  const positions = [];
  let from = 0;
  while (from <= haystack.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    positions.push(idx);
    from = idx + needle.length;
  }
  return positions;
}

function offsetToLineNumber(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function buildCompactDiff(beforeText, afterText, displayPath, maxChars = 4000) {
  const beforeLines = beforeText.replace(/\r\n/g, "\n").split("\n");
  const afterLines = afterText.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  while (start < beforeLines.length && start < afterLines.length && beforeLines[start] === afterLines[start]) {
    start += 1;
  }
  let endBefore = beforeLines.length - 1;
  let endAfter = afterLines.length - 1;
  while (endBefore >= start && endAfter >= start && beforeLines[endBefore] === afterLines[endAfter]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  if (start > endBefore && start > endAfter) return "";

  const ctxStart = Math.max(0, start - 2);
  const ctxEndBefore = Math.min(beforeLines.length - 1, endBefore + 2);
  const ctxEndAfter = Math.min(afterLines.length - 1, endAfter + 2);
  const header = `--- ${displayPath}\n+++ ${displayPath}\n@@ -${ctxStart + 1},${ctxEndBefore - ctxStart + 1} +${ctxStart + 1},${ctxEndAfter - ctxStart + 1} @@`;
  const body = [];
  for (let i = ctxStart; i < start; i += 1) body.push(` ${beforeLines[i]}`);
  for (let i = start; i <= endBefore; i += 1) body.push(`-${beforeLines[i]}`);
  for (let i = start; i <= endAfter; i += 1) body.push(`+${afterLines[i]}`);
  for (let i = endAfter + 1; i <= ctxEndAfter; i += 1) body.push(` ${afterLines[i]}`);
  const full = `${header}\n${body.join("\n")}`;
  return full.length <= maxChars ? full : `${full.slice(0, maxChars)}\n... [diff truncated]`;
}

function globToRegExp(pattern) {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex, "i");
}

function matchesFilePattern(relPath, fileName, rawPattern) {
  if (!rawPattern) return true;
  const pattern = rawPattern.replaceAll("\\", "/").trim();
  if (!pattern) return true;
  if (!/[*?]/.test(pattern)) {
    const lower = pattern.toLowerCase();
    return relPath.toLowerCase().includes(lower) || fileName.toLowerCase().includes(lower);
  }
  const re = globToRegExp(pattern);
  return pattern.includes("/") ? re.test(relPath) : re.test(fileName) || re.test(relPath);
}

function sliceUtf8ToBytes(str, maxBytes) {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

async function walkDirectory(dirPath, { maxDepth, includeHidden, maxEntries, offset = 0, assertPublicPath }) {
  const entries = [];
  const unreadableDirs = [];
  let seenCount = 0;
  let truncated = false;

  async function visit(currentDir, depth) {
    if (truncated) return;
    let dirents;
    try {
      dirents = await readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if (depth === 1) throw err;
      const relDir = path.relative(dirPath, currentDir).replaceAll("\\", "/");
      unreadableDirs.push({ path: relDir, error: err?.code || err?.message || "read_error" });
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (!includeHidden && dirent.name.startsWith(".")) continue;
      const fullPath = path.join(currentDir, dirent.name);
      try { assertPublicPath(fullPath); } catch { continue; }
      if (seenCount >= offset + maxEntries) {
        truncated = true;
        return;
      }
      const relPath = path.relative(dirPath, fullPath).replaceAll("\\", "/");
      const type = dirent.isDirectory() ? "directory" : dirent.isSymbolicLink() ? "symlink" : "file";
      if (seenCount >= offset) {
        entries.push({ name: dirent.name, path: relPath, type });
      }
      seenCount += 1;
      if (dirent.isDirectory() && depth < maxDepth && !truncated) {
        await visit(fullPath, depth + 1);
      }
    }
  }

  await visit(dirPath, 1);
  return { entries, truncated, unreadableDirs };
}

export function createFilesystemTools({ config, auth }) {
  return [
    {
      name: "list_directory",
      title: "List directory",
      description: "List directory (depth 1-3).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          depth: { type: "integer", minimum: 1, maximum: 3 },
          includeHidden: { type: "boolean" },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 2000 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Listing local directory", "Local directory listing ready"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const dirPath = await config.resolveAllowedPath(args.path || ".", { mustExist: true, accessMode: "read" });
        const depth = Math.min(Math.max(Number(args.depth ?? 1) || 1, 1), 3);
        const includeHidden = Boolean(args.includeHidden);
        const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0) || 0));
        const maxEntries = Math.min(
          Math.max(Math.trunc(Number(args.limit ?? config.state.maxDirectoryEntries) || config.state.maxDirectoryEntries), 1),
          2000
        );
        const { entries, truncated, unreadableDirs } = await walkDirectory(dirPath, {
          maxDepth: depth,
          includeHidden,
          offset,
          assertPublicPath: config.assertPublicPath,
          maxEntries,
        });
        const payload = {
          root: dirPath,
          offset,
          limit: maxEntries,
          count: entries.length,
          truncated,
          hasMore: truncated,
          nextOffset: truncated ? offset + entries.length : null,
          entries,
          ...(unreadableDirs.length > 0
            ? { unreadableDirs, warnings: [`Skipped ${unreadableDirs.length} unreadable subdirectory(s).`] }
            : {}),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "read_file",
      title: "Read file",
      description: "Read file by 1-based startLine/endLine (or offset/limit) or raw byteOffset/maxBytes.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          encoding: { type: "string", enum: ["utf8", "base64"] },
          maxBytes: { type: "integer", minimum: 1, maximum: 1048576 },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 2000 },
          byteOffset: { type: "integer", minimum: 0 },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          maxLines: { type: "integer", minimum: 1, maximum: 2000 },
          withLineNumbers: { type: "boolean" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Reading local file", "Local file read"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        if (!args.path || typeof args.path !== "string") {
          throw new Error("path is required.");
        }
        const filePath = await config.resolveAllowedPath(args.path, { mustExist: true, accessMode: "read" });
        const encoding = args.encoding === "base64" ? "base64" : "utf8";
        const byteLimit = Math.min(
          Math.max(Number(args.maxBytes ?? config.state.maxReadBytes) || config.state.maxReadBytes, 1),
          config.state.maxReadBytes,
          1048576
        );

        const info = await stat(filePath);
        if (!info.isFile()) {
          throw new Error(`Target "${filePath}" is not a regular file.`);
        }

        const explicitLineArgs =
          args.startLine !== undefined ||
          args.endLine !== undefined ||
          args.maxLines !== undefined ||
          args.limit !== undefined ||
          args.withLineNumbers !== undefined;

        const dshLineOffset = encoding === "utf8" && args.byteOffset === undefined && args.offset !== undefined;
        const lineMode = encoding === "utf8" && args.byteOffset === undefined && (explicitLineArgs || dshLineOffset);

        if (lineMode) {
          if (info.size > MAX_LINE_READ_FILE_BYTES) {
            throw new Error(
              `File size (${info.size} bytes) exceeds line-range read limit (${MAX_LINE_READ_FILE_BYTES} bytes). Use byteOffset or transfer_file read_chunk instead.`
            );
          }
          const raw = await readFile(filePath, "utf8");
          const normalized = raw.replace(/\r\n/g, "\n");
          const allLines = normalized === "" ? [] : normalized.split("\n");
          if (allLines.length > 0 && normalized.endsWith("\n")) allLines.pop();
          const totalLines = allLines.length;

          const startLine = Math.max(1, Number(args.startLine ?? args.offset ?? 1) || 1);
          if (totalLines === 0 || startLine > totalLines) {
            const payload = {
              path: filePath,
              encoding: "utf8",
              size: info.size,
              totalLines,
              startLine: 0,
              endLine: 0,
              linesRead: 0,
              bytesRead: 0,
              nextLine: null,
              eof: true,
              truncated: false,
              content: "",
            };
            return okResult("", payload);
          }

          const requestedMaxLines = args.limit ?? args.maxLines;
          const defaultLineCount = requestedMaxLines !== undefined ? Number(requestedMaxLines) : 600;
          const defaultEnd =
            args.endLine !== undefined
              ? Number(args.endLine)
              : startLine + defaultLineCount - 1;
          const maxLineCap = Math.min(2000, Math.max(1, requestedMaxLines !== undefined ? Number(requestedMaxLines) : 2000));
          const requestedEnd = Math.min(totalLines, Math.max(startLine - 1, defaultEnd));
          const cappedEnd = Math.min(requestedEnd, startLine + maxLineCap - 1);

          // Default to numbered lines when using DSH/Codex offset/limit pagination unless explicitly disabled.
          const useLineNumbers =
            args.withLineNumbers !== undefined
              ? Boolean(args.withLineNumbers)
              : args.offset !== undefined || args.limit !== undefined;

          const selected = [];
          let byteCount = 0;
          let truncatedByBytes = false;
          let lineTruncated = false;
          let actualEnd = startLine - 1;

          for (let lineNum = startLine; lineNum <= cappedEnd; lineNum += 1) {
            const lineText = allLines[lineNum - 1] ?? "";
            const formatted = useLineNumbers ? `${lineNum}: ${lineText}` : lineText;
            const additionBytes = Buffer.byteLength(selected.length > 0 ? `\n${formatted}` : formatted, "utf8");
            if (byteCount + additionBytes > byteLimit) {
              if (selected.length > 0) {
                truncatedByBytes = true;
                break;
              }
              selected.push(sliceUtf8ToBytes(formatted, byteLimit));
              truncatedByBytes = true;
              lineTruncated = true;
              actualEnd = lineNum;
              break;
            }
            selected.push(formatted);
            byteCount += additionBytes;
            actualEnd = lineNum;
          }

          const content = selected.join("\n");
          const eof = !lineTruncated && actualEnd >= totalLines;
          const truncated = truncatedByBytes || actualEnd < totalLines;
          const payload = {
            path: filePath,
            encoding: "utf8",
            size: info.size,
            totalLines,
            startLine,
            endLine: Math.max(0, actualEnd),
            linesRead: selected.length,
            bytesRead: Buffer.byteLength(content, "utf8"),
            nextLine: eof ? null : (lineTruncated ? actualEnd : actualEnd + 1),
            eof,
            truncated,
            ...(lineTruncated ? { lineTruncated: true } : {}),
            content,
          };
          return okResult(content, payload);
        }

        const byteOffset = Math.max(0, Number(args.byteOffset ?? args.offset ?? 0) || 0);
        if (byteOffset >= info.size) {
          const payload = {
            path: filePath,
            encoding,
            size: info.size,
            byteOffset,
            bytesRead: 0,
            nextOffset: info.size,
            eof: true,
            truncated: false,
            content: "",
          };
          return okResult("", payload);
        }

        const readSize = Math.min(info.size - byteOffset, byteLimit);
        const handle = await open(filePath, "r");
        let buf;
        try {
          buf = Buffer.alloc(readSize);
          const { bytesRead } = await handle.read(buf, 0, readSize, byteOffset);
          buf = buf.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }
        const content = buf.toString(encoding);
        const nextOffset = byteOffset + buf.length;
        const eof = nextOffset >= info.size;
        const payload = {
          path: filePath,
          encoding,
          size: info.size,
          byteOffset,
          bytesRead: buf.length,
          nextOffset,
          eof,
          truncated: !eof,
          content,
        };
        return okResult(content, payload);
      },
    },
    {
      name: "write_file",
      title: "Write file",
      description: "Create, overwrite (default mode), or append UTF-8/base64 file.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          content: { type: "string" },
          encoding: { type: "string", enum: ["utf8", "base64"] },
          mode: { type: "string", enum: ["create", "overwrite", "append"] },
          control_pin: { type: "string" },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Writing local file", "Local file write finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        if (!args.path || typeof args.path !== "string") {
          throw new Error("path is required.");
        }
        const mode = args.mode || "overwrite";
        const encoding = args.encoding === "base64" ? "base64" : "utf8";
        const filePath = await config.resolveAllowedPath(args.path, { mustExist: false });
        await mkdir(path.dirname(filePath), { recursive: true });

        const rawContent = String(args.content ?? "");
        const buffer =
          encoding === "base64"
            ? Buffer.from(rawContent.replace(/\s+/g, ""), "base64")
            : Buffer.from(rawContent, "utf8");

        if (mode === "append") {
          await appendFile(filePath, buffer);
        } else {
          await writeFile(filePath, buffer, { flag: mode === "create" ? "wx" : "w" });
        }

        const info = await stat(filePath);
        const payload = {
          path: filePath,
          mode,
          encoding,
          bytesWritten: buffer.length,
          totalSize: info.size,
          sha256: sha256Buffer(buffer),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "edit_file",
      title: "Edit file (partial replace)",
      description: "Edit UTF-8 file via mutually-exclusive old_string/new_string, edits[], or 1-based startLine/endLine + content.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          old_string: { type: "string" },
          new_string: { type: "string" },
          replace_all: { type: "boolean" },
          expected_replacements: { type: "integer", minimum: 1 },
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 50,
            items: {
              type: "object",
              properties: {
                old_string: { type: "string", minLength: 1 },
                new_string: { type: "string" },
                replace_all: { type: "boolean" },
                expected_replacements: { type: "integer", minimum: 1 },
              },
              required: ["old_string", "new_string"],
              additionalProperties: false,
            },
          },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 0 },
          content: { type: "string" },
          dryRun: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Editing local file", "Local file edit finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        const filePath = await config.resolveAllowedPath(args.path, { mustExist: true });
        const info = await stat(filePath);
        if (!info.isFile()) {
          throw new Error(`Target "${filePath}" is not a regular file.`);
        }
        if (info.size > MAX_LINE_READ_FILE_BYTES) {
          throw new Error(`File size (${info.size} bytes) exceeds edit_file limit (${MAX_LINE_READ_FILE_BYTES} bytes).`);
        }

        const hasSingleMode =
          args.old_string !== undefined ||
          args.new_string !== undefined ||
          args.replace_all !== undefined ||
          args.expected_replacements !== undefined;
        const hasEditsMode = args.edits !== undefined;
        const hasLineMode = args.startLine !== undefined || args.endLine !== undefined || args.content !== undefined;
        const activeModeCount = [hasSingleMode, hasEditsMode, hasLineMode].filter(Boolean).length;
        if (activeModeCount > 1) {
          throw new Error(
            "edit_file modes are mutually exclusive: use only one of old_string/new_string, edits[], or startLine/content."
          );
        }
        if (hasSingleMode && args.old_string === undefined) {
          throw new Error("old_string is required when using single-string replacement mode.");
        }
        if (args.endLine !== undefined && args.startLine === undefined) {
          throw new Error("startLine is required when endLine is provided.");
        }

        const original = await readFile(filePath, "utf8");
        const eol = detectEol(original);
        const totalLinesBefore = original === "" ? 0 : original.replace(/\r\n/g, "\n").split("\n").length;
        let updated = original;
        let totalReplacements = 0;
        let editsApplied = 0;

        if (hasLineMode) {
          if (args.content === undefined) {
            throw new Error("content is required when using startLine/endLine replacement.");
          }
          const normalized = original.replace(/\r\n/g, "\n");
          const hadTrailingNewline = normalized.endsWith("\n");
          const lines = normalized === "" ? [] : normalized.split("\n");
          if (hadTrailingNewline) lines.pop();

          const startLine = Number(args.startLine);
          const endLine = args.endLine !== undefined ? Number(args.endLine) : startLine;
          if (startLine < 1 || startLine > lines.length + 1) {
            throw new Error(`startLine (${startLine}) is out of range (1..${lines.length + 1}).`);
          }
          if (endLine < startLine - 1) {
            throw new Error(`endLine (${endLine}) must be >= startLine - 1 (${startLine - 1}).`);
          }
          if (endLine > lines.length) {
            throw new Error(`endLine (${endLine}) exceeds total lines (${lines.length}).`);
          }

          const replacementRaw = String(args.content).replace(/\r\n/g, "\n");
          const replacementLines = replacementRaw === "" ? [] : replacementRaw.split("\n");
          if (replacementLines.length > 0 && replacementRaw.endsWith("\n")) {
            replacementLines.pop();
          }

          const deleteCount = endLine >= startLine ? endLine - startLine + 1 : 0;
          lines.splice(startLine - 1, deleteCount, ...replacementLines);
          updated = lines.length === 0 ? "" : lines.join(eol) + (hadTrailingNewline ? eol : "");
          totalReplacements = 1;
          editsApplied = 1;
        } else {
          const editList = Array.isArray(args.edits)
            ? args.edits
            : args.old_string !== undefined
              ? [
                  {
                    old_string: args.old_string,
                    new_string: args.new_string ?? "",
                    replace_all: Boolean(args.replace_all),
                    expected_replacements: args.expected_replacements,
                  },
                ]
              : [];

          if (editList.length === 0) {
            throw new Error("Provide old_string/new_string, edits[], or startLine/content.");
          }

          for (let i = 0; i < editList.length; i += 1) {
            const item = editList[i];
            if (!item.old_string) {
              throw new Error(`Edit #${i + 1} has an empty old_string.`);
            }
            const needle = normalizeToEol(item.old_string, eol);
            const replacement = normalizeToEol(item.new_string ?? "", eol);
            const matches = findAllOccurrences(updated, needle);

            if (matches.length === 0) {
              throw new Error(`Edit #${i + 1}: old_string not found in "${filePath}".`);
            }
            if (item.expected_replacements !== undefined && matches.length !== item.expected_replacements) {
              const linesList = matches.slice(0, 5).map(pos => offsetToLineNumber(updated, pos)).join(", ");
              throw new Error(
                `Edit #${i + 1}: expected ${item.expected_replacements} occurrence(s), found ${matches.length} (lines: ${linesList}).`
              );
            }
            if (!item.replace_all && item.expected_replacements === undefined && matches.length > 1) {
              const linesList = matches.slice(0, 5).map(pos => offsetToLineNumber(updated, pos)).join(", ");
              throw new Error(
                `Edit #${i + 1}: old_string matched ${matches.length} times (lines: ${linesList}). Provide more context or set replace_all: true.`
              );
            }

            updated = item.replace_all || (item.expected_replacements && item.expected_replacements > 1)
              ? updated.split(needle).join(replacement)
              : updated.replace(needle, () => replacement);
            totalReplacements += matches.length;
            editsApplied += 1;
          }
        }

        const dryRun = Boolean(args.dryRun);
        if (!dryRun) {
          await writeFile(filePath, updated, "utf8");
        }
        const totalLinesAfter = updated === "" ? 0 : updated.replace(/\r\n/g, "\n").split("\n").length;
        const diff = buildCompactDiff(original, updated, filePath);
        const payload = {
          ok: true,
          path: filePath,
          dryRun,
          editsApplied,
          replacements: totalReplacements,
          totalLinesBefore,
          totalLinesAfter,
          diff,
        };
        return okResult(diff || JSON.stringify(payload), payload);
      },
    },
    {
      name: "apply_patch",
      title: "Apply patch",
      description: "Apply '*** Begin Patch' or unified diff.",
      inputSchema: {
        type: "object",
        properties: {
          patch: { type: "string", minLength: 1 },
          cwd: { type: "string" },
          dryRun: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["patch"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Applying structured patch", "Structured patch applied", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        const payload = await applyPatchOperations({
          patch: args.patch,
          cwd: args.cwd,
          dryRun: Boolean(args.dryRun),
          resolvePath: (candidate, opts) => config.resolveAllowedPath(candidate, opts),
        });
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "transfer_file",
      title: "Transfer and manage files",
      description: "Stat, byte-chunk I/O, copy/move, permanent delete, or HTTP URL download/upload.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["stat", "read_chunk", "write_chunk", "copy", "move", "delete", "download_url", "upload_url"],
          },
          path: { type: "string", minLength: 1 },
          destination: { type: "string", minLength: 1 },
          offset: { type: "integer", minimum: 0 },
          length: { type: "integer", minimum: 1, maximum: MAX_TRANSFER_CHUNK_BYTES },
          dataBase64: { type: "string" },
          truncate: { type: "boolean" },
          eof: { type: "boolean" },
          expectedChunkSha256: { type: "string" },
          expectedFileSha256: { type: "string" },
          overwrite: { type: "boolean" },
          recursive: { type: "boolean" },
          url: { type: "string", minLength: 1 },
          method: { type: "string", enum: ["PUT", "POST"] },
          multipartField: { type: "string", minLength: 1 },
          contentType: { type: "string" },
          headers: { type: "object", additionalProperties: { type: "string" } },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          control_pin: { type: "string" },
        },
        required: ["action", "path"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running file transfer operation", "File transfer operation finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = args.action;
        const rejectDisallowedArgs = (keys) => {
          const hit = keys.find((k) => args[k] !== undefined);
          if (hit) {
            throw new Error(`Parameter "${hit}" is not allowed for transfer_file action="${action}".`);
          }
        };

        if (action === "stat" || action === "read_chunk") {
          rejectDisallowedArgs(["destination", "dataBase64", "url", "overwrite", "recursive", "truncate"]);
        } else if (action === "copy" || action === "move") {
          rejectDisallowedArgs(["dataBase64", "url", "offset", "length", "truncate", "eof"]);
        } else if (action === "delete") {
          rejectDisallowedArgs([
            "destination",
            "dataBase64",
            "url",
            "offset",
            "length",
            "overwrite",
            "truncate",
            "eof",
            "expectedChunkSha256",
            "expectedFileSha256",
            "method",
            "multipartField",
            "contentType",
            "headers",
          ]);
        }

        if (action === "stat") {
          auth.requireReadAuth(authContext);
          const resolved = await config.resolveAllowedPath(args.path, { mustExist: false, accessMode: "read" });
          if (!(await pathExists(resolved))) {
            const payload = { ok: true, action, path: resolved, exists: false };
            return okResult(JSON.stringify(payload, null, 2), payload);
          }
          const real = await config.resolveAllowedPath(args.path, { mustExist: true, accessMode: "read" });
          const info = await stat(real);
          const type = info.isDirectory() ? "directory" : info.isFile() ? "file" : "other";
          const payload = {
            ok: true,
            action,
            path: real,
            exists: true,
            type,
            size: info.size,
            mtimeMs: Math.round(info.mtimeMs),
            mtimeIso: info.mtime.toISOString(),
            ...(info.isFile() && info.size <= MAX_STAT_HASH_BYTES ? { sha256: await sha256File(real) } : {}),
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        if (action === "read_chunk") {
          auth.requireReadAuth(authContext);
          const filePath = await config.resolveAllowedPath(args.path, { mustExist: true, accessMode: "read" });
          const info = await stat(filePath);
          if (!info.isFile()) {
            throw new Error(`Target "${filePath}" is not a regular file.`);
          }
          const offset = Math.max(0, Number(args.offset ?? 0) || 0);
          const length = Math.min(Math.max(Number(args.length ?? 262144) || 262144, 1), MAX_TRANSFER_CHUNK_BYTES);
          if (offset >= info.size) {
            const payload = {
              ok: true,
              action,
              path: filePath,
              offset,
              bytesRead: 0,
              nextOffset: info.size,
              totalSize: info.size,
              eof: true,
              chunkSha256: sha256Buffer(Buffer.alloc(0)),
              dataBase64: "",
            };
            return okResult(JSON.stringify(payload, null, 2), payload);
          }

          const readSize = Math.min(info.size - offset, length);
          const handle = await open(filePath, "r");
          let buf;
          try {
            buf = Buffer.alloc(readSize);
            const { bytesRead } = await handle.read(buf, 0, readSize, offset);
            buf = buf.subarray(0, bytesRead);
          } finally {
            await handle.close();
          }
          const nextOffset = offset + buf.length;
          const payload = {
            ok: true,
            action,
            path: filePath,
            offset,
            bytesRead: buf.length,
            nextOffset,
            totalSize: info.size,
            eof: nextOffset >= info.size,
            chunkSha256: sha256Buffer(buf),
            dataBase64: buf.toString("base64"),
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        // All remaining actions mutate the filesystem or transfer data externally.
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);

        if (action === "write_chunk") {
          if (typeof args.dataBase64 !== "string") {
            throw new Error("dataBase64 is required for write_chunk.");
          }
          const filePath = await config.resolveAllowedPath(args.path, { mustExist: false });
          await mkdir(path.dirname(filePath), { recursive: true });
          const buf = Buffer.from(args.dataBase64.replace(/\s+/g, ""), "base64");
          const chunkSha256 = sha256Buffer(buf);
          if (args.expectedChunkSha256 && chunkSha256 !== args.expectedChunkSha256.toLowerCase()) {
            throw new Error(`Chunk SHA-256 mismatch: expected ${args.expectedChunkSha256}, got ${chunkSha256}.`);
          }

          const offset = Math.max(0, Number(args.offset ?? 0) || 0);
          const truncate = Boolean(args.truncate);
          const exists = await pathExists(filePath);
          const handle = await open(filePath, truncate || !exists ? "w+" : "r+");
          try {
            if (buf.length > 0) {
              await handle.write(buf, 0, buf.length, offset);
            }
          } finally {
            await handle.close();
          }

          const info = await stat(filePath);
          let fileSha256;
          if (args.eof || args.expectedFileSha256) {
            fileSha256 = await sha256File(filePath);
            if (args.expectedFileSha256 && fileSha256 !== args.expectedFileSha256.toLowerCase()) {
              throw new Error(`File SHA-256 mismatch: expected ${args.expectedFileSha256}, got ${fileSha256}.`);
            }
          }

          const payload = {
            ok: true,
            action,
            path: filePath,
            offset,
            bytesWritten: buf.length,
            nextOffset: offset + buf.length,
            totalSize: info.size,
            chunkSha256,
            ...(fileSha256 ? { fileSha256 } : {}),
            eof: Boolean(args.eof),
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        if (action === "copy" || action === "move") {
          if (!args.destination) {
            throw new Error(`destination is required for ${action}.`);
          }
          const srcPath = await config.resolveAllowedPath(args.path, { mustExist: true });
          const destPath = await config.resolveAllowedPath(args.destination, { mustExist: false });
          const srcNorm = await resolveNormalizedComparePath(srcPath);
          const destNorm = await resolveNormalizedComparePath(destPath);
          if (srcNorm === destNorm) {
            throw new Error(`Refusing to ${action} a path onto itself: "${srcPath}".`);
          }
          const srcInfo = await stat(srcPath);
          if (srcInfo.isDirectory() && isSameOrSubPath(srcNorm, destNorm)) {
            throw new Error(`Refusing to ${action} directory "${srcPath}" into its own subtree "${destPath}".`);
          }
          if (action === "move") {
            await assertNotProtectedRootOrHome(srcPath, config, "move source");
          }
          if (!args.overwrite && (await pathExists(destPath))) {
            throw new Error(`Destination "${destPath}" already exists. Set overwrite: true to replace it.`);
          }
          if (args.overwrite && (await pathExists(destPath))) {
            await assertNotProtectedRootOrHome(destPath, config, `${action} overwrite destination`);
          }
          await mkdir(path.dirname(destPath), { recursive: true });

          if (action === "copy") {
            if (srcInfo.isDirectory() && !args.recursive) {
              throw new Error(`Source "${srcPath}" is a directory. Set recursive: true to copy directories.`);
            }
            await cp(srcPath, destPath, { recursive: Boolean(args.recursive), force: Boolean(args.overwrite) });
          } else {
            if (args.overwrite && (await pathExists(destPath))) {
              await rm(destPath, { recursive: true, force: true });
            }
            try {
              await rename(srcPath, destPath);
            } catch (error) {
              if (error?.code !== "EXDEV") throw error;
              await cp(srcPath, destPath, { recursive: true, force: true });
              await rm(srcPath, { recursive: true, force: true });
            }
          }

          const destInfo = await stat(destPath);
          const payload = {
            ok: true,
            action,
            source: srcPath,
            destination: destPath,
            type: destInfo.isDirectory() ? "directory" : "file",
            size: destInfo.size,
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        if (action === "delete") {
          const targetPath = await config.resolveAllowedPath(args.path, { mustExist: true });
          await assertNotProtectedRootOrHome(targetPath, config, "delete");
          const info = await stat(targetPath);
          if (info.isDirectory() && !args.recursive) {
            throw new Error(`Target "${targetPath}" is a directory. Set recursive: true to delete it.`);
          }
          await rm(targetPath, { recursive: Boolean(args.recursive), force: false });
          const payload = {
            ok: true,
            action,
            path: targetPath,
            deletedType: info.isDirectory() ? "directory" : "file",
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        if (action === "download_url") {
          if (!args.url) {
            throw new Error("url is required for download_url.");
          }
          const parsedUrl = new URL(args.url);
          if (!["http:", "https:"].includes(parsedUrl.protocol)) {
            throw new Error(`Unsupported URL protocol "${parsedUrl.protocol}". Only http and https are allowed.`);
          }
          const destPath = await config.resolveAllowedPath(args.path, { mustExist: false });
          if (!args.overwrite && (await pathExists(destPath))) {
            throw new Error(`Destination "${destPath}" already exists. Set overwrite: true to replace it.`);
          }
          await mkdir(path.dirname(destPath), { recursive: true });

          const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 30000) || 30000, 1000), 120000);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const response = await fetch(parsedUrl, {
              headers: args.headers || {},
              redirect: "follow",
              signal: controller.signal,
            });
            if (!response.ok) {
              throw new Error(`Download failed with HTTP ${response.status} ${response.statusText}`);
            }
            if (!response.body) {
              throw new Error("Response body is empty.");
            }
            const contentLength = Number(response.headers.get("content-length") || 0);
            if (contentLength > MAX_DOWNLOAD_BYTES) {
              throw new Error(`Remote file (${contentLength} bytes) exceeds download limit (${MAX_DOWNLOAD_BYTES} bytes).`);
            }

            const hash = createHash("sha256");
            let totalBytes = 0;
            const reader = Readable.fromWeb(response.body);
            const ws = createWriteStream(destPath);
            reader.on("data", chunk => {
              totalBytes += chunk.length;
              if (totalBytes > MAX_DOWNLOAD_BYTES) {
                reader.destroy(new Error(`Download exceeded maximum allowed size (${MAX_DOWNLOAD_BYTES} bytes).`));
                return;
              }
              hash.update(chunk);
            });
            await pipeline(reader, ws);

            const fileSha256 = hash.digest("hex");
            if (args.expectedFileSha256 && fileSha256 !== args.expectedFileSha256.toLowerCase()) {
              await rm(destPath, { force: true });
              throw new Error(`Downloaded file SHA-256 mismatch: expected ${args.expectedFileSha256}, got ${fileSha256}.`);
            }

            const payload = {
              ok: true,
              action,
              url: response.url || args.url,
              path: destPath,
              status: response.status,
              contentType: response.headers.get("content-type") || "",
              bytesWritten: totalBytes,
              sha256: fileSha256,
            };
            return okResult(JSON.stringify(payload, null, 2), payload);
          } finally {
            clearTimeout(timer);
          }
        }

        if (action === "upload_url") {
          if (!args.url) {
            throw new Error("url is required for upload_url.");
          }
          const parsedUrl = new URL(args.url);
          if (!["http:", "https:"].includes(parsedUrl.protocol)) {
            throw new Error(`Unsupported URL protocol "${parsedUrl.protocol}". Only http and https are allowed.`);
          }
          const srcPath = await config.resolveAllowedPath(args.path, { mustExist: true });
          const info = await stat(srcPath);
          if (!info.isFile()) {
            throw new Error(`Source "${srcPath}" is not a regular file.`);
          }
          if (info.size > MAX_UPLOAD_BYTES) {
            throw new Error(`File size (${info.size} bytes) exceeds upload_url limit (${MAX_UPLOAD_BYTES} bytes).`);
          }

          const fileBuf = await readFile(srcPath);
          const fileSha256 = sha256Buffer(fileBuf);
          const method = args.method || (args.multipartField ? "POST" : "PUT");
          const headers = { ...(args.headers || {}) };
          let body;

          if (args.multipartField) {
            const form = new FormData();
            const blob = new Blob([fileBuf], { type: args.contentType || "application/octet-stream" });
            form.append(args.multipartField, blob, path.basename(srcPath));
            body = form;
          } else {
            if (!Object.keys(headers).some(k => k.toLowerCase() === "content-type")) {
              headers["content-type"] = args.contentType || "application/octet-stream";
            }
            body = fileBuf;
          }

          const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 30000) || 30000, 1000), 120000);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const response = await fetch(parsedUrl, {
              method,
              headers,
              body,
              redirect: "follow",
              signal: controller.signal,
            });
            let responseBodyError = null;
            const responseTextRaw = await response.text().catch((err) => {
              responseBodyError = err instanceof Error ? err.message : String(err);
              return "";
            });
            if (!response.ok) {
              const detail = responseBodyError ? `[body read failed: ${responseBodyError}]` : responseTextRaw.slice(0, 300);
              throw new Error(`Upload failed with HTTP ${response.status} ${response.statusText}: ${detail}`);
            }
            const responseTruncated = responseTextRaw.length > 2000;
            const responseText = responseTruncated ? `${responseTextRaw.slice(0, 2000)}... [truncated]` : responseTextRaw;
            const payload = {
              ok: true,
              action,
              url: response.url || args.url,
              method,
              path: srcPath,
              status: response.status,
              bytesSent: fileBuf.length,
              sha256: fileSha256,
              responseText,
              ...(responseTruncated ? { responseTruncated: true } : {}),
              ...(responseBodyError ? { warnings: [`Failed to read response body: ${responseBodyError}`] } : {}),
            };
            return okResult(JSON.stringify(payload, null, 2), payload);
          } finally {
            clearTimeout(timer);
          }
        }

        throw new Error(`Unsupported transfer_file action: ${action}`);
      },
    },
    {
      name: "search_files",
      title: "Search files and content",
      description: "Indexed search (skips worktrees/build/caches by default; filterDirs:false disables).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          pattern: { type: "string" },
          query: { type: "string" },
          isRegex: { type: "boolean" },
          caseSensitive: { type: "boolean" },
          includeHidden: { type: "boolean" },
          filterDirs: { type: "boolean" },
          excludeDirs: {
            type: "array",
            items: { type: "string" },
          },
          maxResults: { type: "integer", minimum: 1, maximum: 500 },
          offset: { type: "integer", minimum: 0 },
          extensions: {
            type: "array",
            items: { type: "string" },
          },
          fileType: { type: "string", enum: ["file", "dir", "any"] },
          modifiedAfter: { type: "string" },
          modifiedBefore: { type: "string" },
          createdAfter: { type: "string" },
          createdBefore: { type: "string" },
          maxDepth: { type: "integer", minimum: 1 },
          sortBy: { type: "string", enum: ["relevance", "mtime", "ctime", "size", "name"] },
          sortOrder: { type: "string", enum: ["asc", "desc"] },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Searching local files", "Local file search ready"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const searchOpts = normalizeSearchOptions(args);
        const rootDir = await config.resolveAllowedPath(args.path || ".", { mustExist: true, accessMode: "read" });
        const maxResults = Math.min(Math.max(Number(args.maxResults ?? 150) || 150, 1), 500);
        const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0) || 0));
        const includeHidden = Boolean(args.includeHidden);
        const activeSkipDirs = searchOpts.skipDirs;
        const caseSensitive = Boolean(args.caseSensitive);
        const hasQuery = Boolean(searchOpts.query);
        const effectiveMaxDepth = searchOpts.maxDepth ?? Infinity;

        let regex = null;
        if (hasQuery && args.isRegex) {
          regex = new RegExp(searchOpts.query, caseSensitive ? "" : "i");
        }
        const queryLower = hasQuery && !args.isRegex && !caseSensitive ? searchOpts.query.toLowerCase() : null;

        const matches = [];
        let truncated = false;
        let filesScanned = 0;
        let dirsVisited = 0;
        let skippedDirs = 0;
        let unreadableDirs = 0;
        let unreadableFiles = 0;
        let skippedLargeFiles = 0;
        let contentHitsSeen = 0;
        let fileHitsSeen = 0;
        let engine = "walk";

        async function scanFileForQuery(fullPath, relPath, existingMeta = null) {
          let meta = existingMeta;
          if (!meta || !Number.isFinite(meta.size) || !Number.isFinite(meta.mtimeMs)) {
            let info;
            try {
              info = await stat(fullPath);
            } catch (err) {
              if (err?.code !== "ENOENT") unreadableFiles += 1;
              return;
            }
            meta = extractStatMetadata(info);
          }
          if (meta.isDirectory) return;
          if (!matchesTimeFilters(meta, searchOpts)) return;
          if (meta.size > MAX_SEARCH_FILE_BYTES) {
            skippedLargeFiles += 1;
            return;
          }

          let buf;
          try {
            buf = await readFile(fullPath);
          } catch (err) {
            if (err?.code !== "ENOENT") unreadableFiles += 1;
            return;
          }
          if (buf.includes(0)) return;

          filesScanned += 1;
          const formattedMeta = formatSearchMatchMeta(meta);
          const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            const hit = regex
              ? regex.test(line)
              : caseSensitive
                ? line.includes(searchOpts.query)
                : line.toLowerCase().includes(queryLower);
            if (hit) {
              contentHitsSeen += 1;
              if (contentHitsSeen <= offset) continue;
              if (matches.length >= maxResults) {
                truncated = true;
                return;
              }
              matches.push({
                path: relPath,
                line: i + 1,
                text: line.length > 300 ? `${line.slice(0, 300)}...` : line,
                ...formattedMeta,
              });
            }
          }
        }

        const collectedCandidates = [];
        let candidateLimitHit = false;
        const collectBeforeSort = searchOpts.needsFullSort;

        async function visit(currentDir, depth = 1, maxDirs = Infinity) {
          if (truncated || candidateLimitHit || dirsVisited >= maxDirs) return;
          dirsVisited += 1;
          let dirents;
          try {
            dirents = await readdir(currentDir, { withFileTypes: true });
          } catch (err) {
            if (depth === 1) throw err;
            unreadableDirs += 1;
            return;
          }
          dirents.sort((a, b) => a.name.localeCompare(b.name));

          for (const dirent of dirents) {
            if (truncated || candidateLimitHit) return;
            if (!includeHidden && dirent.name.startsWith(".")) {
              continue;
            }
            const fullPath = path.join(currentDir, dirent.name);
            try { config.assertPublicPath(fullPath); } catch { continue; }
            const relPath = path.relative(rootDir, fullPath).replaceAll("\\", "/");
            if (dirent.isDirectory() && isSkippedRelativePath(relPath, true, activeSkipDirs)) {
              skippedDirs += 1;
              continue;
            }
            const isSymlink = dirent.isSymbolicLink();
            let isDir = dirent.isDirectory();
            let isFile = dirent.isFile();
            let symlinkMeta = null;

            if (isSymlink) {
              try {
                symlinkMeta = extractStatMetadata(await stat(fullPath));
                isDir = symlinkMeta.isDirectory;
                isFile = !isDir;
              } catch (err) {
                if (err?.code && err.code !== "ENOENT") unreadableFiles += 1;
                continue;
              }
              if (isDir && isSkippedRelativePath(relPath, true, activeSkipDirs)) {
                skippedDirs += 1;
                continue;
              }
            }

            if ((isDir || isFile) && matchesFileType(isDir, searchOpts.fileType)) {
              const nameOk = matchesFilePattern(relPath, dirent.name, searchOpts.pattern)
                && matchesExtensions(dirent.name, searchOpts.extensions);
              if (nameOk) {
                let meta = symlinkMeta;
                if (!meta) {
                  try {
                    meta = extractStatMetadata(await stat(fullPath));
                  } catch (err) {
                    if (err?.code && err.code !== "ENOENT") unreadableFiles += 1;
                    if (!searchOpts.hasTimeFilter && !searchOpts.needsStatForSort && !hasQuery) {
                      meta = { isDirectory: isDir, mtimeMs: null, birthtimeMs: null, size: isDir ? 0 : null };
                    }
                  }
                }

                if (meta && matchesTimeFilters(meta, searchOpts)) {
                  if (!hasQuery) {
                    if (collectBeforeSort) {
                      if (collectedCandidates.length >= MAX_SORT_CANDIDATES) {
                        candidateLimitHit = true;
                      } else {
                        collectedCandidates.push({ path: relPath, fullPath, ...meta });
                      }
                    } else {
                      fileHitsSeen += 1;
                      if (fileHitsSeen > offset) {
                        if (matches.length >= maxResults) {
                          truncated = true;
                          return;
                        }
                        matches.push({ path: relPath, fullPath, ...formatSearchMatchMeta(meta) });
                      }
                    }
                  } else if (!meta.isDirectory) {
                    if (collectBeforeSort) {
                      if (collectedCandidates.length >= MAX_SORT_CANDIDATES) {
                        candidateLimitHit = true;
                      } else {
                        collectedCandidates.push({ path: relPath, fullPath, ...meta });
                      }
                    } else {
                      await scanFileForQuery(fullPath, relPath, meta);
                    }
                  }
                }
              }
            }

            if (isDir && !isSymlink && depth < effectiveMaxDepth && dirsVisited < maxDirs) {
              await visit(fullPath, depth + 1, maxDirs);
            }
          }
        }

        async function finalizeWalkCandidates() {
          if (!collectBeforeSort || collectedCandidates.length === 0) return;
          const sorted = sortSearchEntries(collectedCandidates, {
            sortBy: searchOpts.sortBy,
            sortOrder: searchOpts.sortOrder,
            pattern: searchOpts.pattern,
          });
          if (!hasQuery) {
            if (sorted.length > offset + maxResults || candidateLimitHit) {
              truncated = true;
            }
            for (const item of sorted.slice(offset, offset + maxResults)) {
              matches.push({
                path: item.path,
                fullPath: item.fullPath,
                ...formatSearchMatchMeta(item),
              });
            }
          } else {
            for (const item of sorted) {
              if (truncated) break;
              await scanFileForQuery(item.fullPath, item.path, item);
            }
            if (candidateLimitHit) truncated = true;
          }
        }

        const canUseFastIndex = !hasQuery || Boolean(searchOpts.pattern) || searchOpts.extensions.length > 0;
        const fastRes = canUseFastIndex
          ? await fastSearchCandidateFiles({
              rootDir,
              pattern: searchOpts.pattern,
              includeHidden,
              maxResults,
              offset: hasQuery ? 0 : offset,
              forContentScan: hasQuery,
              fileType: searchOpts.fileType,
              extensions: searchOpts.extensions,
              modifiedAfterMs: searchOpts.modifiedAfterMs,
              modifiedBeforeMs: searchOpts.modifiedBeforeMs,
              createdAfterMs: searchOpts.createdAfterMs,
              createdBeforeMs: searchOpts.createdBeforeMs,
              maxDepth: searchOpts.maxDepth,
              sortBy: searchOpts.sortBy,
              sortOrder: searchOpts.sortOrder,
              needsFullSort: searchOpts.needsFullSort,
              assertPublicPath: (p) => config.assertPublicPath(p),
              matchesFilePattern,
              skipDirs: activeSkipDirs,
              artifactDir: config.state.artifactDir,
              allowedRoots: config.state.allowedRoots,
            })
          : null;

        if (fastRes && (fastRes.matches.length > 0 || (offset > 0 && !fastRes.authoritativeZero && fastRes.truncated === false && !hasQuery))) {
          engine = fastRes.engine;
          if (!hasQuery) {
            for (const item of fastRes.matches) {
              matches.push({
                path: item.path,
                fullPath: item.fullPath,
                ...formatSearchMatchMeta(item),
              });
            }
            truncated = fastRes.truncated;
          } else {
            for (const cand of fastRes.matches) {
              if (truncated) break;
              await scanFileForQuery(cand.fullPath, cand.path, cand);
            }
          }
        } else if (fastRes && fastRes.matches.length === 0) {
          const dirCap = fastRes.authoritativeZero ? 150 : Infinity;
          await visit(rootDir, 1, dirCap);
          await finalizeWalkCandidates();
          if (Number.isFinite(dirCap) && dirsVisited >= dirCap && !truncated) {
            truncated = true;
          }
          if (matches.length === 0 && fastRes.authoritativeZero && !truncated) {
            engine = fastRes.engine;
          }
        } else {
          await visit(rootDir, 1);
          await finalizeWalkCandidates();
        }

        const totalUnreadableFiles = unreadableFiles + (fastRes?.unreadableFiles || 0);
        const warnings = [];
        if (unreadableDirs > 0) warnings.push(`Skipped ${unreadableDirs} unreadable subdirectory(s).`);
        if (totalUnreadableFiles > 0) warnings.push(`Skipped ${totalUnreadableFiles} unreadable file(s).`);
        if (skippedLargeFiles > 0) warnings.push(`Skipped ${skippedLargeFiles} file(s) exceeding ${MAX_SEARCH_FILE_BYTES} bytes during content scan.`);

        const payload = {
          root: rootDir,
          mode: hasQuery ? "content" : "files",
          engine,
          filterDirs: searchOpts.filterDirs,
          ...(skippedDirs > 0 ? { skippedDirs } : {}),
          filesScanned,
          offset,
          count: matches.length,
          truncated,
          hasMore: truncated,
          nextOffset: truncated ? offset + matches.length : null,
          matches,
          ...(warnings.length > 0
            ? { warnings, skipped: { unreadableDirs, unreadableFiles: totalUnreadableFiles, skippedLargeFiles } }
            : {}),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
