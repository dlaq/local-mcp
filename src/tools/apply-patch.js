import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const BEGIN_PATCH = "*** Begin Patch";
const END_PATCH = "*** End Patch";
const ADD_FILE = "*** Add File: ";
const DELETE_FILE = "*** Delete File: ";
const UPDATE_FILE = "*** Update File: ";
const MOVE_TO = "*** Move to: ";
const END_OF_FILE = "*** End of File";

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n");
}

function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function splitLinesPreserveFinal(text) {
  const normalized = normalizeNewlines(text);
  const hadTrailingNewline = normalized.endsWith("\n");
  const lines = normalized === "" ? [] : normalized.split("\n");
  if (hadTrailingNewline) lines.pop();
  return { lines, hadTrailingNewline };
}

function joinLinesPreserveFinal(lines, hadTrailingNewline, eol) {
  if (lines.length === 0) return "";
  const body = lines.join(eol);
  return hadTrailingNewline ? body + eol : body;
}

function parseCodexPatch(patchText) {
  const rawLines = normalizeNewlines(patchText).split("\n");
  const startIdx = rawLines.findIndex(line => line.trim() === BEGIN_PATCH);
  if (startIdx === -1) {
    throw new Error("Codex patch must start with '*** Begin Patch'.");
  }
  const endIdx = rawLines.findIndex((line, idx) => idx > startIdx && line.trim() === END_PATCH);
  if (endIdx === -1) {
    throw new Error("Codex patch must end with '*** End Patch'.");
  }

  const lines = rawLines.slice(startIdx + 1, endIdx);
  const operations = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    if (line.startsWith(ADD_FILE)) {
      const targetPath = line.slice(ADD_FILE.length).trim();
      if (!targetPath) throw new Error("Add File operation is missing a path.");
      i += 1;
      const contentLines = [];
      while (i < lines.length && !lines[i].startsWith("*** ")) {
        if (!lines[i].startsWith("+")) {
          throw new Error(`Invalid Add File line for "${targetPath}": expected '+' prefix.`);
        }
        contentLines.push(lines[i].slice(1));
        i += 1;
      }
      operations.push({ action: "add", path: targetPath, lines: contentLines });
      continue;
    }

    if (line.startsWith(DELETE_FILE)) {
      const targetPath = line.slice(DELETE_FILE.length).trim();
      if (!targetPath) throw new Error("Delete File operation is missing a path.");
      operations.push({ action: "delete", path: targetPath });
      i += 1;
      continue;
    }

    if (line.startsWith(UPDATE_FILE)) {
      const targetPath = line.slice(UPDATE_FILE.length).trim();
      if (!targetPath) throw new Error("Update File operation is missing a path.");
      i += 1;
      let moveTo = null;
      if (i < lines.length && lines[i].startsWith(MOVE_TO)) {
        moveTo = lines[i].slice(MOVE_TO.length).trim();
        if (!moveTo) throw new Error(`Move to target is empty for "${targetPath}".`);
        i += 1;
      }

      const hunks = [];
      let currentHunk = null;
      while (i < lines.length) {
        const cur = lines[i];
        if (cur.startsWith(ADD_FILE) || cur.startsWith(DELETE_FILE) || cur.startsWith(UPDATE_FILE)) {
          break;
        }
        if (cur === END_OF_FILE) {
          if (currentHunk) currentHunk.isEndOfFile = true;
          i += 1;
          continue;
        }
        if (cur.startsWith("@@")) {
          currentHunk = {
            header: cur.slice(2).trim(),
            oldLines: [],
            newLines: [],
            isEndOfFile: false,
          };
          hunks.push(currentHunk);
          i += 1;
          continue;
        }
        if (!currentHunk) {
          if (cur.trim() === "") {
            i += 1;
            continue;
          }
          currentHunk = { header: "", oldLines: [], newLines: [], isEndOfFile: false };
          hunks.push(currentHunk);
        }
        const prefix = cur[0];
        const body = cur.slice(1);
        if (prefix === " ") {
          currentHunk.oldLines.push(body);
          currentHunk.newLines.push(body);
        } else if (prefix === "-") {
          currentHunk.oldLines.push(body);
        } else if (prefix === "+") {
          currentHunk.newLines.push(body);
        } else if (cur === "") {
          currentHunk.oldLines.push("");
          currentHunk.newLines.push("");
        } else {
          throw new Error(`Invalid hunk line in "${targetPath}": "${cur}"`);
        }
        i += 1;
      }

      if (hunks.length === 0 && !moveTo) {
        throw new Error(`Update File "${targetPath}" has no hunks and no Move to target.`);
      }
      operations.push({ action: "update", path: targetPath, moveTo, hunks });
      continue;
    }

    throw new Error(`Unexpected patch directive: "${line}"`);
  }

  if (operations.length === 0) {
    throw new Error("Patch contains no file operations.");
  }
  return { format: "codex", operations };
}

function stripDiffPrefix(rawPath) {
  const cleaned = rawPath.split("\t")[0].trim();
  if (cleaned === "/dev/null") return "/dev/null";
  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) return cleaned.slice(2);
  return cleaned;
}

function parseUnifiedDiff(patchText) {
  const lines = normalizeNewlines(patchText).split("\n");
  const operations = [];
  let i = 0;

  while (i < lines.length) {
    if (lines[i].startsWith("diff --git ")) {
      i += 1;
      continue;
    }
    if (!lines[i].startsWith("--- ")) {
      i += 1;
      continue;
    }
    const oldPath = stripDiffPrefix(lines[i].slice(4));
    i += 1;
    if (i >= lines.length || !lines[i].startsWith("+++ ")) {
      throw new Error(`Unified diff missing '+++' header after '--- ${oldPath}'.`);
    }
    const newPath = stripDiffPrefix(lines[i].slice(4));
    i += 1;

    const hunks = [];
    while (i < lines.length && !lines[i].startsWith("--- ") && !lines[i].startsWith("diff --git ")) {
      const line = lines[i];
      if (!line.startsWith("@@")) {
        i += 1;
        continue;
      }
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (!match) {
        throw new Error(`Invalid unified diff hunk header: "${line}"`);
      }
      const hunk = {
        header: match[5].trim(),
        oldStart: Number(match[1]),
        oldLines: [],
        newLines: [],
        isEndOfFile: false,
      };
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (cur.startsWith("@@") || cur.startsWith("--- ") || cur.startsWith("diff --git ")) break;
        if (cur.startsWith("\\ No newline at end of file")) {
          i += 1;
          continue;
        }
        const prefix = cur[0];
        const body = cur.slice(1);
        if (prefix === " ") {
          hunk.oldLines.push(body);
          hunk.newLines.push(body);
        } else if (prefix === "-") {
          hunk.oldLines.push(body);
        } else if (prefix === "+") {
          hunk.newLines.push(body);
        } else if (cur === "" && i === lines.length - 1) {
          i += 1;
          break;
        } else if (cur === "") {
          hunk.oldLines.push("");
          hunk.newLines.push("");
        } else {
          throw new Error(`Invalid unified diff hunk line: "${cur}"`);
        }
        i += 1;
      }
      hunks.push(hunk);
    }

    if (oldPath === "/dev/null" && newPath !== "/dev/null") {
      const addedLines = hunks.flatMap(h => h.newLines);
      operations.push({ action: "add", path: newPath, lines: addedLines });
    } else if (newPath === "/dev/null" && oldPath !== "/dev/null") {
      operations.push({ action: "delete", path: oldPath });
    } else {
      operations.push({
        action: "update",
        path: oldPath,
        moveTo: newPath !== oldPath ? newPath : null,
        hunks,
      });
    }
  }

  if (operations.length === 0) {
    throw new Error("Could not parse any valid patch operations. Use Codex '*** Begin Patch' or standard unified diff.");
  }
  return { format: "unified", operations };
}

export function parsePatch(patchText) {
  const text = String(patchText ?? "");
  if (text.includes(BEGIN_PATCH)) {
    return parseCodexPatch(text);
  }
  return parseUnifiedDiff(text);
}

function findSequence(haystack, needle, startAt, { fuzzy = false, preferEnd = false } = {}) {
  if (needle.length === 0) return preferEnd ? haystack.length : Math.min(startAt, haystack.length);
  const maxStart = haystack.length - needle.length;
  if (maxStart < 0) return -1;

  const eq = fuzzy
    ? (a, b) => a.trimEnd() === b.trimEnd()
    : (a, b) => a === b;

  const matchesAt = (idx) => {
    for (let j = 0; j < needle.length; j += 1) {
      if (!eq(haystack[idx + j], needle[j])) return false;
    }
    return true;
  };

  if (preferEnd && matchesAt(maxStart)) return maxStart;

  const clampedStart = Math.max(0, Math.min(startAt, maxStart));
  for (let i = clampedStart; i <= maxStart; i += 1) {
    if (matchesAt(i)) return i;
  }
  for (let i = 0; i < clampedStart; i += 1) {
    if (matchesAt(i)) return i;
  }
  return -1;
}

function applyHunksToLines(originalLines, hunks, displayPath) {
  let lines = [...originalLines];
  let cursor = 0;
  let linesAdded = 0;
  let linesRemoved = 0;

  for (let idx = 0; idx < hunks.length; idx += 1) {
    const hunk = hunks[idx];
    let searchStart = cursor;

    if (typeof hunk.oldStart === "number" && hunk.oldStart > 0) {
      searchStart = Math.max(0, hunk.oldStart - 1);
    } else if (hunk.header) {
      const anchorIdx = findSequence(lines, [hunk.header], cursor, { fuzzy: true });
      if (anchorIdx !== -1) searchStart = anchorIdx;
    }

    let matchIdx = findSequence(lines, hunk.oldLines, searchStart, {
      fuzzy: false,
      preferEnd: hunk.isEndOfFile,
    });
    if (matchIdx === -1) {
      matchIdx = findSequence(lines, hunk.oldLines, searchStart, {
        fuzzy: true,
        preferEnd: hunk.isEndOfFile,
      });
    }
    if (matchIdx === -1) {
      const preview = hunk.oldLines.slice(0, 3).join(" | ");
      throw new Error(
        `Failed to match hunk #${idx + 1} in "${displayPath}". Expected context starting with: ${preview}`
      );
    }

    lines.splice(matchIdx, hunk.oldLines.length, ...hunk.newLines);
    cursor = matchIdx + hunk.newLines.length;
    linesRemoved += hunk.oldLines.length;
    linesAdded += hunk.newLines.length;
  }

  return { lines, linesAdded, linesRemoved };
}

export async function applyPatchOperations({ patch, cwd, dryRun = false, resolvePath }) {
  const { format, operations } = parsePatch(patch);
  const baseDir = cwd ? await resolvePath(cwd, { mustExist: true }) : null;
  const resolveTarget = (rawPath, opts) => {
    const full = baseDir && !path.isAbsolute(rawPath) ? path.join(baseDir, rawPath) : rawPath;
    return resolvePath(full, opts);
  };

  // Virtual file state ensures multi-operation patches validate atomically before touching disk.
  const virtualFiles = new Map();
  const stagedWrites = new Map();
  const stagedDeletes = new Set();
  const report = [];
  const summary = { added: 0, updated: 0, moved: 0, deleted: 0 };

  const readVirtual = async (absPath) => {
    if (virtualFiles.has(absPath)) {
      const entry = virtualFiles.get(absPath);
      if (entry === null) throw new Error(`File "${absPath}" was already deleted by an earlier patch operation.`);
      return entry;
    }
    const raw = await readFile(absPath, "utf8");
    const entry = { raw, eol: detectEol(raw) };
    virtualFiles.set(absPath, entry);
    return entry;
  };

  for (const op of operations) {
    if (op.action === "add") {
      const absPath = await resolveTarget(op.path, { mustExist: false });
      const content = op.lines.length > 0 ? op.lines.join("\n") + "\n" : "";
      virtualFiles.set(absPath, { raw: content, eol: "\n" });
      stagedWrites.set(absPath, content);
      stagedDeletes.delete(absPath);
      summary.added += 1;
      report.push({
        action: "add",
        path: absPath,
        hunksApplied: 1,
        linesAdded: op.lines.length,
        linesRemoved: 0,
      });
      continue;
    }

    if (op.action === "delete") {
      const absPath = await resolveTarget(op.path, { mustExist: true });
      await readVirtual(absPath);
      virtualFiles.set(absPath, null);
      stagedWrites.delete(absPath);
      stagedDeletes.add(absPath);
      summary.deleted += 1;
      report.push({
        action: "delete",
        path: absPath,
        hunksApplied: 0,
        linesAdded: 0,
        linesRemoved: 0,
      });
      continue;
    }

    if (op.action === "update") {
      const absPath = await resolveTarget(op.path, { mustExist: true });
      const current = await readVirtual(absPath);
      const { lines, hadTrailingNewline } = splitLinesPreserveFinal(current.raw);
      const applied = op.hunks.length > 0
        ? applyHunksToLines(lines, op.hunks, op.path)
        : { lines, linesAdded: 0, linesRemoved: 0 };
      const nextContent = joinLinesPreserveFinal(applied.lines, hadTrailingNewline, current.eol);

      if (op.moveTo) {
        const destPath = await resolveTarget(op.moveTo, { mustExist: false });
        virtualFiles.set(absPath, null);
        virtualFiles.set(destPath, { raw: nextContent, eol: current.eol });
        if (destPath !== absPath) {
          stagedWrites.delete(absPath);
          stagedDeletes.add(absPath);
        }
        stagedWrites.set(destPath, nextContent);
        stagedDeletes.delete(destPath);
        summary.moved += 1;
        report.push({
          action: "move",
          path: absPath,
          moveTo: destPath,
          hunksApplied: op.hunks.length,
          linesAdded: applied.linesAdded,
          linesRemoved: applied.linesRemoved,
        });
      } else {
        virtualFiles.set(absPath, { raw: nextContent, eol: current.eol });
        stagedWrites.set(absPath, nextContent);
        stagedDeletes.delete(absPath);
        summary.updated += 1;
        report.push({
          action: "update",
          path: absPath,
          hunksApplied: op.hunks.length,
          linesAdded: applied.linesAdded,
          linesRemoved: applied.linesRemoved,
        });
      }
    }
  }

  if (!dryRun) {
    for (const [absPath, content] of stagedWrites.entries()) {
      await mkdir(path.dirname(absPath), { recursive: true });
      await writeFile(absPath, content, "utf8");
    }
    for (const absPath of stagedDeletes) {
      await rm(absPath, { force: true });
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    format,
    summary,
    files: report,
  };
}
