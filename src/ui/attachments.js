import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isPathInside } from "../core/config.js";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_ATTACHMENTS_PER_MESSAGE = 12;
export const WORKSPACE_UPLOADS_DIRNAME = ".local-mcp-uploads";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

const MIME_EXT_MAP = {
  "image/webp": ".webp",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "application/pdf": ".pdf",
};

const EXT_MIME_MAP = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".pdf": "application/pdf",
};

const SAFE_INLINE_IMAGE_MIMES = new Set([
  "image/webp",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
]);

const gitExcludeLocks = new Map();

export async function resolveGitExcludePath(workspaceDir) {
  const cleanDir = String(workspaceDir || "").trim();
  if (!cleanDir) return "";
  const dotGitPath = path.join(cleanDir, ".git");
  const st = await stat(dotGitPath).catch(() => null);
  if (!st) return "";
  if (st.isDirectory()) {
    return path.join(dotGitPath, "info", "exclude");
  }
  if (st.isFile()) {
    const content = await readFile(dotGitPath, "utf8").catch(() => "");
    const match = content.match(/^gitdir:\s*(.+)$/mi);
    if (!match) return "";
    const gitDir = path.resolve(cleanDir, match[1].trim());
    const gitDirSt = await stat(gitDir).catch(() => null);
    if (!gitDirSt || !gitDirSt.isDirectory()) return "";
    const commonDirFile = path.join(gitDir, "commondir");
    if (existsSync(commonDirFile)) {
      const relCommon = (await readFile(commonDirFile, "utf8").catch(() => "")).trim();
      if (relCommon) {
        const commonDir = path.resolve(gitDir, relCommon);
        if (existsSync(commonDir)) {
          return path.join(commonDir, "info", "exclude");
        }
      }
    }
    return path.join(gitDir, "info", "exclude");
  }
  return "";
}

export async function ensureGitExcludeEntry(workspaceDir, entry = `${WORKSPACE_UPLOADS_DIRNAME}/`) {
  const excludePath = await resolveGitExcludePath(workspaceDir);
  if (!excludePath) return { ok: false, updated: false, excludePath: "" };

  const prevLock = gitExcludeLocks.get(excludePath) || Promise.resolve();
  const nextLock = prevLock
    .catch(() => {})
    .then(async () => {
      const normalizedTarget = String(entry || "").trim().replace(/\/+$/, "");
      const existing = await readFile(excludePath, "utf8").catch(() => "");
      const hasEntry = existing
        .split(/\r?\n/)
        .some((line) => {
          const trimmed = line.trim().replace(/\/+$/, "");
          return trimmed === normalizedTarget;
        });
      if (hasEntry) {
        return { ok: true, updated: false, excludePath };
      }
      await mkdir(path.dirname(excludePath), { recursive: true });
      const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
      await appendFile(excludePath, `${prefix}${entry}\n`, "utf8");
      return { ok: true, updated: true, excludePath };
    });
  gitExcludeLocks.set(excludePath, nextLock);
  try {
    return await nextLock;
  } finally {
    if (gitExcludeLocks.get(excludePath) === nextLock) {
      gitExcludeLocks.delete(excludePath);
    }
  }
}

export function sanitizeSessionBucket(sessionId) {
  const raw = String(sessionId || "").trim() || "default";
  const slug = raw
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "session";
  const hash = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

export function sanitizeAttachmentFileName(rawName, mimeType = "") {
  const normalized = String(rawName || "").replace(/\\/g, "/");
  const base = path.posix.basename(normalized).trim();
  const stripped = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/^\.+/, "");
  const cleanMime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  const fallbackExt = MIME_EXT_MAP[cleanMime] || "";
  if (!stripped || /^\.?env(?:\.|$)/i.test(stripped)) {
    return `attachment${fallbackExt || ".bin"}`;
  }
  const parsed = path.posix.parse(stripped);
  const ext = parsed.ext.slice(0, 16) || fallbackExt;
  const stem = (parsed.name || "attachment").slice(0, 64);
  const combined = `${stem}${ext}`;
  return /^\.?env(?:\.|$)/i.test(combined) ? `file_${combined}` : combined;
}

export function classifyAttachmentKind(mimeType = "", fileName = "") {
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  const ext = path.extname(String(fileName || "")).toLowerCase();
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|svg|bmp|ico)$/i.test(ext)) {
    return "image";
  }
  return "file";
}

export function isSafeInlinePreviewMime(mimeType = "") {
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  return SAFE_INLINE_IMAGE_MIMES.has(mime);
}

export function createAttachmentStore({
  homeDir = os.homedir(),
  attachmentsDir = "",
  maxBytes = MAX_ATTACHMENT_BYTES,
  ttlMs = DEFAULT_TTL_MS,
  getWorkspaceDirs = null,
} = {}) {
  const rootDir = path.resolve(attachmentsDir || path.join(homeDir || os.homedir(), ".local-mcp", "attachments"));
  const registry = new Map();
  const knownWorkspaceDirs = new Set();
  let lastPruneAt = 0;

  async function pruneExpiredIfNeeded() {
    const now = Date.now();
    if (now - lastPruneAt < 10 * 60 * 1000) return;
    lastPruneAt = now;
    try {
      if (!existsSync(rootDir)) return;
      const buckets = await readdir(rootDir, { withFileTypes: true });
      for (const b of buckets) {
        if (!b.isDirectory()) continue;
        const bPath = path.join(rootDir, b.name);
        if (!isPathInside(rootDir, bPath)) continue;
        try {
          const entries = await readdir(bPath, { withFileTypes: true });
          let remaining = entries.length;
          for (const ent of entries) {
            const fPath = path.join(bPath, ent.name);
            const st = await stat(fPath).catch(() => null);
            if (st && now - st.mtimeMs > ttlMs) {
              await rm(fPath, { recursive: true, force: true }).catch(() => {});
              remaining -= 1;
            }
          }
          if (remaining <= 0) {
            await rm(bPath, { recursive: true, force: true }).catch(() => {});
          }
        } catch {}
      }
    } catch {}
  }

  function prepareTarget({ sessionId = "", workspaceDir = "", name = "", mimeType = "application/octet-stream" }) {
    const bucket = sanitizeSessionBucket(sessionId);
    const cleanMime =
      String(mimeType || "application/octet-stream").split(";")[0].trim().toLowerCase() || "application/octet-stream";
    const safeName = sanitizeAttachmentFileName(name, cleanMime);
    const id = `att_${randomBytes(8).toString("hex")}`;
    const cleanWorkspace = String(workspaceDir || "").trim();

    if (cleanWorkspace) {
      const wsRoot = path.resolve(cleanWorkspace);
      const uploadsDir = path.resolve(wsRoot, WORKSPACE_UPLOADS_DIRNAME);
      const fileName = `${id}-${safeName}`;
      const targetPath = path.resolve(uploadsDir, fileName);
      if (!isPathInside(wsRoot, uploadsDir) || !isPathInside(uploadsDir, targetPath)) {
        const err = new Error("Attachment path escapes workspace sandbox.");
        err.statusCode = 403;
        throw err;
      }
      knownWorkspaceDirs.add(wsRoot);
      return {
        id,
        bucket,
        cleanMime,
        safeName,
        targetDir: uploadsDir,
        targetPath,
        workspaceDir: wsRoot,
        relativePath: `${WORKSPACE_UPLOADS_DIRNAME}/${fileName}`,
      };
    }

    const targetDir = path.resolve(rootDir, bucket);
    const targetPath = path.resolve(targetDir, `${id}-${safeName}`);
    if (!isPathInside(rootDir, targetDir) || !isPathInside(rootDir, targetPath)) {
      const err = new Error("Attachment path escapes sandbox.");
      err.statusCode = 403;
      throw err;
    }
    return {
      id,
      bucket,
      cleanMime,
      safeName,
      targetDir,
      targetPath,
      workspaceDir: "",
      relativePath: "",
    };
  }

  function registerSavedRecord(meta, { sessionId = "", size = 0 }) {
    const kind = classifyAttachmentKind(meta.cleanMime, meta.safeName);
    const record = {
      id: meta.id,
      sessionId: String(sessionId || ""),
      bucket: meta.bucket,
      name: meta.safeName,
      mimeType: meta.cleanMime,
      size,
      kind,
      path: meta.targetPath,
      ...(meta.workspaceDir ? { workspaceDir: meta.workspaceDir, relativePath: meta.relativePath } : {}),
      previewUrl: `/api/ui/attachments/file?id=${encodeURIComponent(meta.id)}`,
      createdAt: Date.now(),
    };
    registry.set(meta.id, record);
    return record;
  }

  async function saveAttachment({
    sessionId = "",
    workspaceDir = "",
    name = "",
    mimeType = "application/octet-stream",
    buffer,
  }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error("Attachment payload is empty.");
    }
    if (buffer.length > maxBytes) {
      const err = new RangeError(`Attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
      err.statusCode = 413;
      throw err;
    }

    const meta = prepareTarget({ sessionId, workspaceDir, name, mimeType });
    await mkdir(meta.targetDir, { recursive: true });
    if (meta.workspaceDir) {
      await ensureGitExcludeEntry(meta.workspaceDir).catch(() => {});
    }
    await writeFile(meta.targetPath, buffer);
    if (!meta.workspaceDir) void pruneExpiredIfNeeded();
    return registerSavedRecord(meta, { sessionId, size: buffer.length });
  }

  async function saveAttachmentStream({
    sessionId = "",
    workspaceDir = "",
    name = "",
    mimeType = "application/octet-stream",
    stream,
    contentLength = 0,
  }) {
    if (!stream || typeof stream[Symbol.asyncIterator] !== "function") {
      throw new Error("Missing attachment stream.");
    }
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new RangeError(`Attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
      err.statusCode = 413;
      throw err;
    }

    const meta = prepareTarget({ sessionId, workspaceDir, name, mimeType });
    await mkdir(meta.targetDir, { recursive: true });
    const excludePromise = meta.workspaceDir
      ? ensureGitExcludeEntry(meta.workspaceDir).catch(() => {})
      : Promise.resolve();

    const ws = createWriteStream(meta.targetPath, { flags: "wx" });
    const openErrorPromise = new Promise((_, reject) => {
      ws.once("error", reject);
    });
    let totalBytes = 0;

    try {
      for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (chunk.length === 0) continue;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          const err = new RangeError(`Attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
          err.statusCode = 413;
          throw err;
        }
        if (!ws.write(chunk)) {
          await Promise.race([once(ws, "drain"), openErrorPromise]);
        }
      }
      if (totalBytes === 0) {
        throw new Error("Attachment payload is empty.");
      }
      ws.end();
      await Promise.race([once(ws, "finish"), openErrorPromise]);
      await excludePromise;
      if (!meta.workspaceDir) void pruneExpiredIfNeeded();
      return registerSavedRecord(meta, { sessionId, size: totalBytes });
    } catch (err) {
      try { ws.destroy(); } catch {}
      await rm(meta.targetPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  function isAllowedCachedAttachmentPath(cached) {
    if (!cached?.path || !existsSync(cached.path)) return false;
    if (isPathInside(rootDir, cached.path)) return true;
    if (cached.workspaceDir) {
      const uploadsDir = path.resolve(cached.workspaceDir, WORKSPACE_UPLOADS_DIRNAME);
      if (isPathInside(uploadsDir, cached.path)) return true;
    }
    return false;
  }

  async function findInDirectoryById(dirPath, id, { workspaceDir = "", bucket = "" } = {}) {
    if (!existsSync(dirPath)) return null;
    const prefix = `${id}-`;
    const files = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const f of files) {
      if (!f.isFile() || !f.name.startsWith(prefix)) continue;
      const full = path.resolve(dirPath, f.name);
      if (!isPathInside(dirPath, full)) continue;
      const st = await stat(full).catch(() => null);
      if (!st) continue;
      const name = f.name.slice(prefix.length) || "attachment";
      const ext = path.extname(name).toLowerCase();
      const inferredMime = EXT_MIME_MAP[ext] || "application/octet-stream";
      const kind = classifyAttachmentKind(inferredMime, name);
      const rec = {
        id,
        sessionId: "",
        bucket,
        name,
        mimeType: inferredMime,
        size: st.size,
        kind,
        path: full,
        ...(workspaceDir
          ? { workspaceDir, relativePath: `${WORKSPACE_UPLOADS_DIRNAME}/${f.name}` }
          : {}),
        previewUrl: `/api/ui/attachments/file?id=${encodeURIComponent(id)}`,
        createdAt: st.mtimeMs,
      };
      registry.set(id, rec);
      return rec;
    }
    return null;
  }

  async function getAttachment(rawId) {
    const id = String(rawId || "").trim();
    if (!/^att_[a-f0-9]{16}$/.test(id)) return null;
    const cached = registry.get(id);
    if (isAllowedCachedAttachmentPath(cached)) {
      return cached;
    }

    if (existsSync(rootDir)) {
      const buckets = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
      for (const b of buckets) {
        if (!b.isDirectory()) continue;
        const bPath = path.resolve(rootDir, b.name);
        if (!isPathInside(rootDir, bPath)) continue;
        const found = await findInDirectoryById(bPath, id, { bucket: b.name });
        if (found) return found;
      }
    }

    const extraDirs = typeof getWorkspaceDirs === "function" ? getWorkspaceDirs() : [];
    const candidateWs = new Set(knownWorkspaceDirs);
    for (const d of Array.isArray(extraDirs) ? extraDirs : []) {
      const clean = String(d || "").trim();
      if (clean) candidateWs.add(path.resolve(clean));
    }
    for (const wsRoot of candidateWs) {
      const uploadsDir = path.resolve(wsRoot, WORKSPACE_UPLOADS_DIRNAME);
      if (!isPathInside(wsRoot, uploadsDir)) continue;
      const found = await findInDirectoryById(uploadsDir, id, { workspaceDir: wsRoot });
      if (found) return found;
    }

    return null;
  }

  async function resolveAttachments(items) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const resolved = [];
    const seen = new Set();
    for (const item of items.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
      const id = typeof item === "string" ? item.trim() : String(item?.id || "").trim();
      if (!id || seen.has(id)) continue;
      const rec = await getAttachment(id);
      if (!rec) continue;
      seen.add(id);
      resolved.push(rec);
    }
    return resolved;
  }

  return {
    rootDir,
    saveAttachment,
    saveAttachmentStream,
    getAttachment,
    resolveAttachments,
  };
}
