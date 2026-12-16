import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { classifyExtensionMedia, sniffWorkspaceFile } from "../ui/file-sniff.js";
import { escHtml, parseFileLink, renderMarkdown } from "../ui/public/markdown.js";
import { shouldCollapseUserMessage } from "../ui/public/user-message-collapse.js";

export const MAX_SNAPSHOT_ARTIFACT_BYTES = 10 * 1024 * 1024;
export const MAX_SHARES = 200;
export const DEFAULT_SHARE_TTL_KEY = "7d";
export const SHARE_TTL_MS_BY_KEY = Object.freeze({
  "3d": 3 * 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  never: null,
});

const MAX_OFFLINE_TEXT_ARTIFACT_BYTES = 512 * 1024;
const MAX_OFFLINE_IMAGE_ARTIFACT_BYTES = 4 * 1024 * 1024;
const MAX_OFFLINE_TOTAL_EMBED_BYTES = 10 * 1024 * 1024;

const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\..+)?|secret-key\.txt|desktop-settings\.json|oauth-clients\.json|credentials\.json|auth\.json|\.npmrc|\.netrc|\.git-credentials|\.pypirc|cookies\.sqlite|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|shadow|passwd|master\.key|htpasswd)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn)$/i;
const SENSITIVE_DIR_SEGMENT_RE = /^(?:\.ssh|\.gnupg|\.aws|\.kube)$/i;

const SAFE_TOOL_ACTION_SET = new Set(["shell", "read", "edit", "search", "web", "agent", "tool"]);

const MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
});

function safeEqualStr(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function atomicWriteJson(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmpPath, filePath);
}

export function normalizeShareTtlKey(raw) {
  const clean = String(raw || DEFAULT_SHARE_TTL_KEY).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(SHARE_TTL_MS_BY_KEY, clean)) {
    return clean;
  }
  return DEFAULT_SHARE_TTL_KEY;
}

export function normalizeShareMode(raw) {
  const clean = String(raw || "snapshot").trim().toLowerCase();
  return clean === "live" ? "live" : "snapshot";
}

export function computeShareExpiresAt(ttlKey, nowMs = Date.now()) {
  const key = normalizeShareTtlKey(ttlKey);
  const ttlMs = SHARE_TTL_MS_BY_KEY[key];
  if (ttlMs === null) return null;
  return new Date(nowMs + ttlMs).toISOString();
}

export function isSensitiveArtifactPath(rawPath) {
  const clean = String(rawPath || "").trim();
  if (!clean) return true;
  const normalized = clean.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const base = segments[segments.length - 1];
  if (SENSITIVE_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (SENSITIVE_DIR_SEGMENT_RE.test(segments[i])) return true;
  }
  if (/\.mcp-artifacts\/(?:shares|oauth-clients\.json|secret-key\.txt)/i.test(normalized)) {
    return true;
  }
  return false;
}

export function sanitizeDisplayFilename(rawName) {
  const base = path.basename(String(rawName || "").replace(/\\/g, "/").trim());
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_").trim();
  return cleaned || "artifact";
}

export function redactLocalHomePaths(rawText) {
  const src = String(rawText ?? "");
  if (!src) return src;
  return src
    .replace(
      /\b[A-Za-z]:\\Users\\[^\\/\s"'`<>|)\]]+\\([^\s"'`<>|)\]]*)/gi,
      (_m, tail) => `~/${String(tail || "").replace(/\\/g, "/")}`
    )
    .replace(/\b[A-Za-z]:\/Users\/[^\\/\s"'`<>|)\]]+\//gi, "~/")
    .replace(/(^|[\s(`"'>])\/(?:Users|home)\/[^\\/\s"'`<>|)\]]+\//g, "$1~/");
}

function redactSharePayloadHomePaths(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const nextTimeline = Array.isArray(payload.timeline)
    ? payload.timeline.map((item) => {
        if (!item || typeof item !== "object") return item;
        if (item.kind === "user" || item.kind === "assistant") {
          return { ...item, text: redactLocalHomePaths(item.text || "") };
        }
        if (item.kind === "process_group" && Array.isArray(item.steps)) {
          return {
            ...item,
            steps: item.steps.map((st) =>
              st?.stepKind === "commentary"
                ? { ...st, text: redactLocalHomePaths(st.text || "") }
                : st
            ),
          };
        }
        return item;
      })
    : [];
  return {
    ...payload,
    title: redactLocalHomePaths(payload.title || ""),
    timeline: nextTimeline,
  };
}

export function classifySafeToolAction(step) {
  if (!step || typeof step !== "object") return "tool";
  if (step.stepKind === "collab") return "agent";
  const tokens = [step.variant, step.category, step.name, step.actionKind]
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);
  const joined = tokens.join(" ");
  if (/(?:collab|subagent|agent|swarm|delegate|send_message|invoke_subagent)/i.test(joined)) {
    return "agent";
  }
  if (/(?:bash|shell|exec|terminal|command|powershell|pwsh|cmd|run_check|run_command|process)/i.test(joined)) {
    return "shell";
  }
  if (/(?:write|edit|patch|create|delete|remove|replace|rename|mkdir|move|apply)/i.test(joined)) {
    return "edit";
  }
  if (/(?:search|grep|find|glob|ripgrep|rg|fuzzy|query|lookup)/i.test(joined)) {
    return "search";
  }
  if (/(?:web|fetch|browser|http|url|navigate|scrape|crawl)/i.test(joined)) {
    return "web";
  }
  if (/(?:read|view|list|ls|image|cat|outline|stat|diff|inspect|open|dir|file)/i.test(joined)) {
    return "read";
  }
  return "tool";
}

function normalizeStepStatus(raw) {
  const s = String(raw || "ok").trim().toLowerCase();
  if (s === "running" || s === "pending") return "running";
  if (s === "error" || s === "failed") return "error";
  return "ok";
}

function guessMimeFromExt(ext) {
  const lower = String(ext || "").toLowerCase();
  if (MIME_BY_EXT[lower]) return MIME_BY_EXT[lower];
  const extMedia = classifyExtensionMedia(`file${lower}`);
  if (extMedia?.mime) return extMedia.mime;
  return "application/octet-stream";
}

function splitMarkdownCodeFences(text) {
  const src = String(text || "");
  if (!src) return [];
  const lines = src.split("\n");
  const segments = [];
  let current = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flush = (isCode) => {
    if (current.length > 0) {
      segments.push({ isCode, text: current.join("\n") });
      current = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.replace(/\r$/, "");
    const openMatch = !inFence ? trimmed.match(/^\s{0,3}(`{3,}|~{3,})/) : null;
    if (openMatch) {
      flush(false);
      inFence = true;
      fenceChar = openMatch[1][0];
      fenceLen = openMatch[1].length;
      current.push(line);
      continue;
    }
    if (inFence) {
      current.push(line);
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        flush(true);
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    current.push(line);
  }
  flush(inFence);
  return segments;
}

function looksLikeLocalPathLabel(label) {
  const clean = String(label || "").trim();
  if (!clean) return false;
  return /^(?:file:\/\/\/|[a-zA-Z]:[\\/]|\/(?:Users|home|var|tmp|opt|etc|mnt|private|Volumes)\/|\\\\)/i.test(clean);
}

function extractLineFragment(rawDest) {
  const hashIdx = rawDest.indexOf("#");
  if (hashIdx >= 0) {
    const frag = rawDest.slice(hashIdx + 1);
    if (/^L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.test(frag)) {
      return `#${frag}`;
    }
  }
  return "";
}

function parseMarkdownLinkDestAndTitle(rawInner) {
  const trimmed = String(rawInner || "").trim();
  if (!trimmed) return { dest: "", title: "" };
  if (trimmed.startsWith("<")) {
    const closeIdx = trimmed.indexOf(">");
    if (closeIdx > 1) {
      return {
        dest: trimmed.slice(1, closeIdx).trim(),
        title: trimmed.slice(closeIdx + 1).trim(),
      };
    }
  }
  const titleMatch = trimmed.match(/^(.+?)\s+("[^"]*"|'[^']*')$/);
  if (titleMatch) {
    return { dest: titleMatch[1].trim(), title: titleMatch[2].trim() };
  }
  return { dest: trimmed, title: "" };
}

function formatSafeRedactedLabel(rawPathOrLabel) {
  const raw = String(rawPathOrLabel || "").trim();
  if (!raw) return "";
  if (isSensitiveArtifactPath(raw)) return "[redacted]";
  const cleaned = raw.replace(/^file:\/\/\/?/i, "").split(/[?#]/)[0];
  return sanitizeDisplayFilename(cleaned);
}

function isRelativeCandidatePath(dest) {
  const clean = String(dest || "").trim();
  if (!clean) return false;
  if (clean.startsWith("#")) return false;
  if (/^(?:https?|mailto|tel|data|blob|javascript|vbscript):/i.test(clean)) return false;
  if (clean.includes("?")) return false;
  if (/[\u0000-\u001f\u007f]/.test(clean)) return false;
  return true;
}

function buildArtifactUrl(artifactId, displayName, lineFragment = "") {
  return `/artifacts/${encodeURIComponent(artifactId)}/${encodeURIComponent(displayName)}${lineFragment}`;
}

export async function sanitizeSessionForShare({
  detail,
  config,
  attachmentStore = null,
  shareDir = "",
  existingArtifactMap = null,
  maxSnapshotBytes = MAX_SNAPSHOT_ARTIFACT_BYTES,
} = {}) {
  const sessionCwd = String(detail?.cwd || "").trim();
  const artifactsByRealPath = new Map();
  const artifactsById = new Map();
  const blobsBySha = new Map();
  let nextArtifactSeq = 1;
  let copiedBytes = 0;

  if (existingArtifactMap && typeof existingArtifactMap === "object") {
    for (const [id, rec] of Object.entries(existingArtifactMap)) {
      if (!rec || typeof rec !== "object") continue;
      const m = /^a(\d+)$/.exec(id);
      if (m) nextArtifactSeq = Math.max(nextArtifactSeq, Number(m[1]) + 1);
      const clone = { ...rec, id };
      artifactsById.set(id, clone);
      if (clone.key) artifactsByRealPath.set(clone.key, clone);
      if (clone.snapshotStored && clone.blobFile && clone.blobSha) {
        const blobAbs = shareDir ? path.join(shareDir, "blobs", clone.blobFile) : "";
        if (blobAbs && existsSync(blobAbs)) {
          if (!blobsBySha.has(clone.blobSha)) {
            blobsBySha.set(clone.blobSha, clone.blobFile);
            copiedBytes += Number(clone.size || 0);
          }
        } else {
          clone.snapshotStored = false;
          clone.blobFile = "";
        }
      }
    }
  }

  async function resolveCandidateToRealFile(rawDest) {
    const cleanDest = String(rawDest || "").trim();
    if (!cleanDest) return null;

    const attMatch = cleanDest.match(/(?:^|\/)api\/ui\/attachments\/file\?([^#]+)/i);
    if (attMatch && attachmentStore && typeof attachmentStore.getAttachment === "function") {
      try {
        const qs = new URLSearchParams(attMatch[1]);
        const attId = String(qs.get("id") || "").trim();
        if (!attId) return null;
        const rec = await attachmentStore.getAttachment(attId);
        if (!rec || !rec.path || !existsSync(rec.path)) return null;
        if (isSensitiveArtifactPath(rec.path) || isSensitiveArtifactPath(rec.name)) return null;
        const st = statSync(rec.path);
        if (!st.isFile()) return null;
        return {
          key: `att:${attId}`,
          realPath: rec.path,
          name: sanitizeDisplayFilename(rec.name || path.basename(rec.path)),
          size: st.size,
          mtimeMs: st.mtimeMs,
          mimeType: rec.mimeType || guessMimeFromExt(path.extname(rec.name || rec.path)),
          fromAttachment: true,
        };
      } catch {
        return null;
      }
    }

    const parsed = parseFileLink(cleanDest);
    let candidatePath = parsed?.path || "";
    if (!candidatePath && isRelativeCandidatePath(cleanDest) && sessionCwd) {
      const hashIdx = cleanDest.indexOf("#");
      const rawPathPart = hashIdx >= 0 ? cleanDest.slice(0, hashIdx) : cleanDest;
      try {
        candidatePath = decodeURIComponent(rawPathPart);
      } catch {
        candidatePath = rawPathPart;
      }
    }
    if (!candidatePath) return null;

    let normalizedPath = candidatePath;
    if (process.platform === "win32" && /^\/[a-zA-Z]:[\\/]/.test(normalizedPath)) {
      normalizedPath = normalizedPath.slice(1);
    }
    const isAbs =
      /^[a-zA-Z]:[\\/]/.test(normalizedPath) ||
      normalizedPath.startsWith("/") ||
      normalizedPath.startsWith("\\\\");
    if (!isAbs) {
      if (!sessionCwd) return null;
      normalizedPath = path.resolve(sessionCwd, normalizedPath);
    }

    if (isSensitiveArtifactPath(normalizedPath)) return null;

    let realPath = "";
    try {
      if (config && typeof config.resolveAllowedPath === "function") {
        realPath = await config.resolveAllowedPath(normalizedPath, { mustExist: true, accessMode: "read" });
      } else {
        realPath = path.resolve(normalizedPath);
      }
    } catch {
      return null;
    }

    if (!realPath || isSensitiveArtifactPath(realPath)) return null;

    let st;
    try {
      st = statSync(realPath);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;

    const name = sanitizeDisplayFilename(path.basename(realPath));
    const ext = path.extname(name).toLowerCase();
    return {
      key: `fs:${realPath}`,
      realPath,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      mimeType: guessMimeFromExt(ext),
      fromAttachment: false,
    };
  }

  async function registerArtifact(candidate) {
    if (!candidate) return null;
    const existing = artifactsByRealPath.get(candidate.key);
    if (existing) {
      existing.size = candidate.size;
      existing.mtimeMs = candidate.mtimeMs;
      existing.sourcePath = candidate.realPath;
      return existing;
    }

    const id = `a${nextArtifactSeq++}`;
    const ext = path.extname(candidate.name).toLowerCase();
    const extMedia = classifyExtensionMedia(candidate.name);
    let mediaKind = extMedia.category || "other";
    if (ext === ".pdf") mediaKind = "pdf";
    else if (ext === ".html" || ext === ".htm") mediaKind = "html";
    else if (ext === ".md" || ext === ".markdown") mediaKind = "markdown";

    let snapshotStored = false;
    let blobFile = "";
    let blobSha = "";

    if (shareDir && candidate.size >= 0 && candidate.size <= maxSnapshotBytes) {
      try {
        const rawBuf = readFileSync(candidate.realPath);
        const sha = createHash("sha256").update(rawBuf).digest("hex");
        if (blobsBySha.has(sha)) {
          snapshotStored = true;
          blobFile = blobsBySha.get(sha);
          blobSha = sha;
        } else if (copiedBytes + rawBuf.length <= maxSnapshotBytes) {
          const blobsDir = path.join(shareDir, "blobs");
          mkdirSync(blobsDir, { recursive: true });
          const safeExt = /^[.][a-zA-Z0-9]{1,10}$/.test(ext) ? ext : ".bin";
          blobFile = `${sha.slice(0, 16)}_${id}${safeExt}`;
          copyFileSync(candidate.realPath, path.join(blobsDir, blobFile));
          blobsBySha.set(sha, blobFile);
          copiedBytes += rawBuf.length;
          snapshotStored = true;
          blobSha = sha;
        }
      } catch {
        snapshotStored = false;
      }
    }

    const rec = {
      id,
      key: candidate.key,
      name: candidate.name,
      ext,
      size: candidate.size,
      mtimeMs: candidate.mtimeMs,
      mimeType: candidate.mimeType,
      mediaKind,
      snapshotStored,
      blobFile,
      blobSha,
      sourcePath: candidate.realPath,
      fromAttachment: Boolean(candidate.fromAttachment),
    };
    artifactsByRealPath.set(candidate.key, rec);
    artifactsById.set(id, rec);
    return rec;
  }

  async function rewriteProseSegment(segmentText) {
    let out = String(segmentText || "");
    if (!out) return out;

    // 1. Rewrite Markdown images and links: ![alt](dest) and [label](dest)
    const mdLinkRe = /(!?)\[([^\]]*)\]\(([^)\r\n]+)\)/g;
    const matches = [];
    let m;
    while ((m = mdLinkRe.exec(out)) !== null) {
      matches.push({
        index: m.index,
        length: m[0].length,
        bang: m[1],
        label: m[2],
        inner: m[3],
        full: m[0],
      });
    }

    if (matches.length > 0) {
      let rebuilt = "";
      let cursor = 0;
      for (const hit of matches) {
        rebuilt += out.slice(cursor, hit.index);
        cursor = hit.index + hit.length;

        const { dest, title } = parseMarkdownLinkDestAndTitle(hit.inner);
        const isExternal = /^(?:https?|mailto|tel):/i.test(dest);
        if (!dest || isExternal || dest.startsWith("#")) {
          rebuilt += hit.full;
          continue;
        }

        const candidate = await resolveCandidateToRealFile(dest);
        if (candidate) {
          const art = await registerArtifact(candidate);
          const frag = extractLineFragment(dest);
          const safeUrl = buildArtifactUrl(art.id, art.name, frag);
          const safeLabel =
            !hit.bang && looksLikeLocalPathLabel(hit.label)
              ? `${art.name}${frag ? ` (${frag.slice(1)})` : ""}`
              : hit.label || art.name;
          const titlePart = title ? ` ${title}` : "";
          rebuilt += `${hit.bang}[${safeLabel}](${safeUrl}${titlePart})`;
          continue;
        }

        if (/^file:\/\//i.test(dest) || looksLikeLocalPathLabel(dest)) {
          const fallbackLabel =
            !hit.bang && hit.label && !looksLikeLocalPathLabel(hit.label)
              ? hit.label
              : formatSafeRedactedLabel(dest);
          rebuilt += fallbackLabel || "[redacted]";
          continue;
        }

        rebuilt += hit.full;
      }
      rebuilt += out.slice(cursor);
      out = rebuilt;
    }

    // 2. Rewrite bare file:/// URLs and /api/ui/attachments/file?id=... URLs outside Markdown links
    const bareRe = /(^|[\s(>])((?:file:\/\/\/[^\s<>"')\]`]+)|(?:\/api\/ui\/attachments\/file\?[^\s<>"')\]`]+))/gi;
    const bareHits = [];
    let bm;
    while ((bm = bareRe.exec(out)) !== null) {
      bareHits.push({
        index: bm.index,
        length: bm[0].length,
        prefix: bm[1],
        rawUrl: bm[2],
      });
    }
    if (bareHits.length > 0) {
      let rebuilt = "";
      let cursor = 0;
      for (const hit of bareHits) {
        rebuilt += out.slice(cursor, hit.index);
        cursor = hit.index + hit.length;

        let rawUrl = hit.rawUrl;
        let trailing = "";
        while (/[.,;:!?]$/.test(rawUrl)) {
          trailing = rawUrl.slice(-1) + trailing;
          rawUrl = rawUrl.slice(0, -1);
        }

        const candidate = await resolveCandidateToRealFile(rawUrl);
        if (candidate) {
          const art = await registerArtifact(candidate);
          const frag = extractLineFragment(rawUrl);
          const safeUrl = buildArtifactUrl(art.id, art.name, frag);
          const isImg = art.mediaKind === "image" && candidate.fromAttachment;
          rebuilt += `${hit.prefix}${isImg ? "!" : ""}[${art.name}](${safeUrl})${trailing}`;
        } else {
          rebuilt += `${hit.prefix}${formatSafeRedactedLabel(rawUrl)}${trailing}`;
        }
      }
      rebuilt += out.slice(cursor);
      out = rebuilt;
    }

    return out;
  }

  async function sanitizeMessageText(rawText) {
    const segments = splitMarkdownCodeFences(rawText);
    const outParts = [];
    for (const seg of segments) {
      if (seg.isCode) {
        outParts.push(redactLocalHomePaths(seg.text));
      } else {
        outParts.push(redactLocalHomePaths(await rewriteProseSegment(seg.text)));
      }
    }
    return outParts.join("\n");
  }

  const rawTimeline = Array.isArray(detail?.timeline) ? detail.timeline : [];
  const sanitizedTimeline = [];

  for (const item of rawTimeline) {
    if (!item || typeof item !== "object") continue;

    if (item.kind === "user" || item.kind === "assistant") {
      const cleanText = await sanitizeMessageText(item.text || "");
      const msgAttachments = [];
      if (Array.isArray(item.attachments)) {
        for (const att of item.attachments) {
          const attUrl =
            att?.url || (att?.id ? `/api/ui/attachments/file?id=${encodeURIComponent(att.id)}` : "");
          if (!attUrl) continue;
          const candidate = await resolveCandidateToRealFile(attUrl);
          if (candidate) {
            const art = await registerArtifact(candidate);
            msgAttachments.push({
              id: art.id,
              name: art.name,
              mediaKind: art.mediaKind,
              size: art.size,
            });
          }
        }
      }
      sanitizedTimeline.push({
        kind: item.kind,
        text: cleanText,
        time: item.time || "",
        ...(msgAttachments.length > 0 ? { attachments: msgAttachments } : {}),
      });
      continue;
    }

    if (item.kind === "process_group") {
      const rawSteps = Array.isArray(item.steps)
        ? item.steps
        : Array.isArray(item.tools)
          ? item.tools
          : [];
      const safeSteps = [];
      const catCounts = new Map();
      let thinkingCount = Number(item.thinkingCount || 0) || 0;
      let commentaryCount = 0;

      for (const st of rawSteps) {
        if (!st || typeof st !== "object") continue;
        if (st.stepKind === "thinking") {
          if (thinkingCount === 0) thinkingCount += 1;
          continue;
        }
        if (st.stepKind === "commentary") {
          const cleanNote = await sanitizeMessageText(st.text || st.preview || st.headline || "");
          if (cleanNote) {
            commentaryCount += 1;
            safeSteps.push({
              stepKind: "commentary",
              text: cleanNote,
              time: st.time || "",
            });
          }
          continue;
        }
        const actionType = classifySafeToolAction(st);
        const safeCat = SAFE_TOOL_ACTION_SET.has(actionType) ? actionType : "tool";
        catCounts.set(safeCat, (catCounts.get(safeCat) || 0) + 1);
        safeSteps.push({
          stepKind: "tool",
          actionType: safeCat,
          status: normalizeStepStatus(st.status),
          recovered: Boolean(st.recovered),
        });
      }

      const opSteps = safeSteps.filter((s) => s.stepKind === "tool");
      const categories = Array.from(catCounts.entries())
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count);

      if (opSteps.length === 0 && thinkingCount === 0 && commentaryCount === 0) {
        continue;
      }

      const lastOp = opSteps[opSteps.length - 1];
      const latestVariant = lastOp ? lastOp.actionType : thinkingCount > 0 ? "thinking" : "tool";

      sanitizedTimeline.push({
        kind: "process_group",
        count: opSteps.length,
        thinkingCount,
        commentaryCount,
        categories,
        durationMs: Number(item.durationMs || 0) || 0,
        active: Boolean(item.active),
        settled: Boolean(item.settled),
        hasFinalOutput: Boolean(item.hasFinalOutput),
        unrecoveredError: Boolean(item.unrecoveredError),
        latestSummary: {
          variant: latestVariant,
          text: "",
        },
        steps: safeSteps,
        time: item.time || "",
      });
    }
  }

  const publicArtifacts = Array.from(artifactsById.values()).map((art) => ({
    id: art.id,
    name: art.name,
    ext: art.ext,
    size: art.size,
    mimeType: art.mimeType,
    mediaKind: art.mediaKind,
    snapshotStored: Boolean(art.snapshotStored),
  }));

  const privateArtifactMap = {};
  for (const [id, art] of artifactsById.entries()) {
    privateArtifactMap[id] = {
      id: art.id,
      key: art.key,
      name: art.name,
      ext: art.ext,
      size: art.size,
      mtimeMs: art.mtimeMs,
      mimeType: art.mimeType,
      mediaKind: art.mediaKind,
      snapshotStored: Boolean(art.snapshotStored),
      blobFile: art.blobFile || "",
      blobSha: art.blobSha || "",
      sourcePath: art.sourcePath || "",
      fromAttachment: Boolean(art.fromAttachment),
    };
  }

  const rawCleanTitle = looksLikeLocalPathLabel(detail?.title)
    ? formatSafeRedactedLabel(detail?.title)
    : String(detail?.title || "").trim() || "Shared Conversation";
  const cleanTitle = redactLocalHomePaths(rawCleanTitle);

  return {
    title: cleanTitle,
    engine: String(detail?.engine || "").trim().toLowerCase(),
    status: String(detail?.status || "ready").trim().toLowerCase(),
    timeline: sanitizedTimeline,
    artifacts: publicArtifacts,
    privateArtifactMap,
    snapshotArtifactBytes: copiedBytes,
  };
}

function defaultOfflineLabels(lang = "zh") {
  const l = String(lang || "zh").toLowerCase();
  if (l.startsWith("en")) {
    return {
      badge: "OFFLINE ARCHIVE · READ-ONLY",
      theme: "Theme",
      artifacts: "Artifacts",
      close: "Close",
      download: "Download",
      copy: "Copy",
      copied: "Copied",
      expandMsg: "Show more",
      collapseMsg: "Show less",
      noArtifacts: "No artifacts",
      unavailable: "This artifact was larger than the 10 MB offline snapshot budget and is not embedded.",
      thoughtSummary: "Thought process",
      stepsTpl: "Completed {n} steps",
      actions: {
        shell: "Run command",
        read: "Read file",
        edit: "Edit file",
        search: "Search",
        web: "Browse web",
        agent: "Agent task",
        tool: "Use tool",
      },
      footer: "Exported from LocalMCP · Commands & local paths redacted",
    };
  }
  if (l.startsWith("ja")) {
    return {
      badge: "オフライン保存 · 閲覧専用",
      theme: "テーマ",
      artifacts: "成果物",
      close: "閉じる",
      download: "ダウンロード",
      copy: "コピー",
      copied: "コピー済",
      expandMsg: "全文を表示",
      collapseMsg: "折りたたむ",
      noArtifacts: "成果物なし",
      unavailable: "この成果物は 10 MB スナップショット上限を超えるためオフライン版には未同梱です。",
      thoughtSummary: "思考プロセス",
      stepsTpl: "{n} 件の操作を実行",
      actions: {
        shell: "コマンド実行",
        read: "ファイル読取",
        edit: "ファイル編集",
        search: "内容検索",
        web: "Web参照",
        agent: "エージェント連携",
        tool: "ツール実行",
      },
      footer: "LocalMCP から書き出し · コマンド詳細とローカルパスは非表示",
    };
  }
  return {
    badge: "离线只读归档",
    theme: "切换主题",
    artifacts: "产物",
    close: "关闭",
    download: "下载",
    copy: "复制",
    copied: "已复制",
    expandMsg: "展开全文",
    collapseMsg: "收起",
    noArtifacts: "无产物",
    unavailable: "该产物超出 10 MB 快照总限额，未嵌入离线包。",
    thoughtSummary: "思考过程",
    stepsTpl: "执行了 {n} 步操作",
    actions: {
      shell: "执行命令",
      read: "读取文件",
      edit: "修改文件",
      search: "检索内容",
      web: "访问网页",
      agent: "协同处理",
      tool: "调用工具",
    },
    footer: "由 LocalMCP 导出 · 命令详情与本机路径已自动隐去",
  };
}

function safeJsonForHtmlScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export async function buildOfflineShareHtml({
  sharePayload,
  resolveArtifactFile,
  lang = "zh",
} = {}) {
  const L = defaultOfflineLabels(lang);
  const embeddedArtifacts = {};
  const imageDataUriById = new Map();
  let embeddedBytes = 0;

  const artifacts = Array.isArray(sharePayload?.artifacts) ? sharePayload.artifacts : [];
  for (const art of artifacts) {
    if (!art?.id) continue;
    const resolved = typeof resolveArtifactFile === "function" ? resolveArtifactFile(art.id) : null;
    if (!resolved || !resolved.filePath || !existsSync(resolved.filePath)) {
      embeddedArtifacts[art.id] = {
        id: art.id,
        name: art.name,
        ext: art.ext,
        size: art.size,
        mimeType: art.mimeType,
        mediaKind: art.mediaKind,
        embedded: false,
      };
      continue;
    }

    try {
      const st = statSync(resolved.filePath);
      const isImage = art.mediaKind === "image" && art.ext !== ".svg";
      if (isImage && st.size <= MAX_OFFLINE_IMAGE_ARTIFACT_BYTES && embeddedBytes + st.size <= MAX_OFFLINE_TOTAL_EMBED_BYTES) {
        const buf = readFileSync(resolved.filePath);
        const dataUri = `data:${art.mimeType || "image/png"};base64,${buf.toString("base64")}`;
        imageDataUriById.set(art.id, dataUri);
        embeddedBytes += buf.length;
        embeddedArtifacts[art.id] = {
          id: art.id,
          name: art.name,
          ext: art.ext,
          size: st.size,
          mimeType: art.mimeType,
          mediaKind: "image",
          embedded: true,
          dataUri,
        };
        continue;
      }

      if (st.size <= MAX_OFFLINE_TEXT_ARTIFACT_BYTES && embeddedBytes + st.size <= MAX_OFFLINE_TOTAL_EMBED_BYTES) {
        const buf = readFileSync(resolved.filePath);
        if (!buf.includes(0x00)) {
          const text = buf.toString("utf8");
          embeddedBytes += buf.length;
          const isMd = art.ext === ".md" || art.ext === ".markdown";
          embeddedArtifacts[art.id] = {
            id: art.id,
            name: art.name,
            ext: art.ext,
            size: st.size,
            mimeType: art.mimeType || "text/plain; charset=utf-8",
            mediaKind: isMd ? "markdown" : art.ext === ".html" || art.ext === ".htm" ? "html" : "text",
            embedded: true,
            text,
            ...(isMd ? { html: renderMarkdown(text) } : {}),
          };
          continue;
        }
      }

      embeddedArtifacts[art.id] = {
        id: art.id,
        name: art.name,
        ext: art.ext,
        size: st.size,
        mimeType: art.mimeType,
        mediaKind: art.mediaKind,
        embedded: false,
      };
    } catch {
      embeddedArtifacts[art.id] = {
        id: art.id,
        name: art.name,
        ext: art.ext,
        size: art.size,
        mimeType: art.mimeType,
        mediaKind: art.mediaKind,
        embedded: false,
      };
    }
  }

  const resolveOfflineImage = (filePath) => {
    const m = /^\/artifacts\/([^/]+)\//.exec(String(filePath || ""));
    if (!m) return null;
    const dataUri = imageDataUriById.get(decodeURIComponent(m[1]));
    return dataUri ? { src: dataUri, rawSrc: dataUri } : null;
  };

  const timelineHtml = (Array.isArray(sharePayload?.timeline) ? sharePayload.timeline : [])
    .map((item) => {
      if (item.kind === "user") {
        const rawText = String(item.text || "");
        const bodyHtml = renderMarkdown(rawText, {
          resolveLocalImageUrl: resolveOfflineImage,
          copyLabel: L.copy,
        });
        if (shouldCollapseUserMessage(rawText)) {
          return `<article class="msg msg-user"><div class="msg-bubble is-collapsible is-collapsed" data-collapsed="true"><div class="msg-body-wrap"><div class="md-body">${bodyHtml}</div></div><div class="msg-toggle-row"><button type="button" class="msg-toggle-btn" data-action="toggle-user-msg" aria-expanded="false">${escHtml(L.expandMsg)}</button></div></div></article>`;
        }
        return `<article class="msg msg-user"><div class="msg-bubble md-body">${bodyHtml}</div></article>`;
      }
      if (item.kind === "assistant") {
        const bodyHtml = renderMarkdown(item.text || "", {
          resolveLocalImageUrl: resolveOfflineImage,
          copyLabel: L.copy,
        });
        return `<article class="msg msg-assistant"><div class="md-body">${bodyHtml}</div></article>`;
      }
      if (item.kind === "process_group") {
        const cats = (Array.isArray(item.categories) ? item.categories : [])
          .map((c) => `${L.actions[c.category] || L.actions.tool} ${c.count}`)
          .join(" / ");
        const headline =
          item.count > 0
            ? `${L.stepsTpl.replace("{n}", String(item.count))}${cats ? ` (${cats})` : ""}`
            : L.thoughtSummary;
        const stepRows = (Array.isArray(item.steps) ? item.steps : [])
          .map((st) => {
            if (st.stepKind === "commentary") {
              return `<div class="step-note md-body">${renderMarkdown(st.text || "", { resolveLocalImageUrl: resolveOfflineImage, copyLabel: L.copy })}</div>`;
            }
            const label = L.actions[st.actionType] || L.actions.tool;
            const stClass = st.status === "error" && !st.recovered ? " is-err" : "";
            return `<div class="step-row${stClass}"><span class="step-dot"></span><span>${escHtml(label)}</span></div>`;
          })
          .join("");
        return `<details class="proc-group"><summary class="proc-summary"><span>${escHtml(headline)}</span></summary><div class="proc-list">${stepRows}</div></details>`;
      }
      return "";
    })
    .join("\n");

  const title = String(sharePayload?.title || "Shared Conversation");
  const artCount = artifacts.length;
  const payloadJson = safeJsonForHtmlScript({
    title,
    allowDownload: sharePayload?.allowDownload !== false,
    artifacts: Object.values(embeddedArtifacts),
    labels: L,
  });

  return `<!DOCTYPE html>
<html lang="${escHtml(lang)}" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${escHtml(title)} - LocalMCP</title>
<style>
:root{--bg:#111110;--panel:#191815;--panel2:#1d1b18;--text:#f2efe9;--muted:#9e988e;--border:rgba(242,239,233,.12);--gold:#dfb053;--gold-fg:#16130d;--ok:#3fb984;--err:#e55353;--code-bg:#151412}
[data-theme="light"]{--bg:#f5f4f1;--panel:#ffffff;--panel2:#eeece6;--text:#161513;--muted:#666159;--border:rgba(22,21,19,.13);--gold:#e0ac42;--gold-fg:#16130d;--code-bg:#eeece6}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.65 "Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif}
.topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 20px;background:var(--panel);border-bottom:1px solid var(--border);overflow:hidden}
.top-left{display:flex;align-items:center;gap:10px;min-width:0;flex:1;overflow:hidden}
.brand{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:2px;background:var(--gold);color:var(--gold-fg);font:700 13px/1 monospace;flex-shrink:0}
.title{margin:0;font-size:15px;font-weight:600;min-width:0;flex:0 1 auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge{font:13px/1.2 monospace;padding:3px 8px;border:1px solid var(--border);border-radius:2px;color:var(--gold);white-space:nowrap;flex-shrink:0}
@media (max-width:639px){.topbar{padding:10px 12px}.badge{display:none}}
.top-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}
.btn{height:32px;padding:0 12px;border:1px solid var(--border);border-radius:2px;background:var(--panel2);color:var(--text);font-size:13px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.btn:hover{border-color:var(--gold)}
.btn-gold{background:var(--gold);color:var(--gold-fg);border-color:var(--gold);font-weight:600}
.wrap{max-width:840px;margin:0 auto;padding:24px 18px 64px;display:flex;flex-direction:column;gap:18px}
.msg-user{display:flex;justify-content:flex-end}
.msg-bubble{max-width:82%;min-width:0;overflow-wrap:anywhere;word-break:break-word;background:var(--panel);border:1px solid var(--border);border-right:3px solid var(--gold);border-radius:3px;padding:12px 16px}
.msg-body-wrap{position:relative;min-width:0}
.msg-bubble.is-collapsed .msg-body-wrap{max-height:126px;overflow:hidden}
.msg-bubble.is-collapsed .msg-body-wrap::after{content:"";position:absolute;left:0;right:0;bottom:0;height:40px;pointer-events:none;background:linear-gradient(to bottom,rgba(25,24,21,0) 0%,var(--panel) 92%)}
[data-theme="light"] .msg-bubble.is-collapsed .msg-body-wrap::after{background:linear-gradient(to bottom,rgba(255,255,255,0) 0%,var(--panel) 92%)}
.msg-toggle-row{margin-top:8px;padding-top:6px;border-top:1px solid var(--border);display:flex;align-items:center}
.msg-toggle-btn{border:0;background:transparent;padding:2px 6px;margin-left:-6px;border-radius:2px;color:var(--gold);font-size:13px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:4px}
[data-theme="light"] .msg-toggle-btn{color:var(--text)}
.msg-toggle-btn:hover{background:var(--panel2)}
.msg-assistant{padding:4px 0}
.proc-group{border:1px solid var(--border);border-radius:3px;background:var(--panel);padding:8px 12px}
.proc-summary{cursor:pointer;font-size:13px;color:var(--muted);list-style:none}
.proc-list{margin-top:8px;padding-top:8px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:6px}
.step-row{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted)}
.step-dot{width:6px;height:6px;border-radius:999px;background:var(--ok);flex-shrink:0}
.step-row.is-err .step-dot{background:var(--err)}
.md-body p{margin:0 0 10px}.md-body p:last-child{margin-bottom:0}
.md-body pre,.md-code-block{background:var(--code-bg);border:1px solid var(--border);border-radius:3px;overflow:auto}
.md-code-head{display:flex;justify-content:space-between;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border);font:13px monospace;color:var(--muted)}
.md-code-block pre{border:0;margin:0;padding:12px;font:13px/1.55 Consolas,monospace}
.md-copy-btn{border:1px solid var(--border);background:transparent;color:var(--text);border-radius:2px;padding:2px 8px;font-size:13px;cursor:pointer}
.md-file-link{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid var(--border);border-radius:2px;background:var(--panel2);color:var(--text);font-size:13px;cursor:pointer;vertical-align:baseline}
.md-file-link:hover{border-color:var(--gold)}
.md-img{max-width:100%;height:auto;border-radius:3px;border:1px solid var(--border)}
.md-table-wrap{overflow:auto}table{border-collapse:collapse;width:100%;font-size:13.5px}th,td{border:1px solid var(--border);padding:6px 10px;text-align:left}
.footer{text-align:center;color:var(--muted);font-size:13px;padding:20px;border-top:1px solid var(--border)}
.drawer-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;z-index:50;padding:16px}
.drawer-backdrop.open{display:flex}
.drawer-card{width:min(920px,100%);max-height:88vh;background:var(--panel);border:1px solid var(--border);border-radius:3px;display:flex;flex-direction:column;overflow:hidden}
.drawer-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-bottom:1px solid var(--border);background:var(--panel2)}
.drawer-body{padding:16px;overflow:auto;flex:1}
.drawer-body pre{margin:0;white-space:pre-wrap;word-break:break-word;font:13px/1.55 Consolas,monospace}
.art-item{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border:1px solid var(--border);border-radius:2px;margin-bottom:8px;cursor:pointer;background:var(--panel2)}
.art-item:hover{border-color:var(--gold)}
</style>
</head>
<body>
<header class="topbar">
  <div class="top-left">
    <span class="brand">&gt;_</span>
    <h1 class="title">${escHtml(title)}</h1>
    <span class="badge">${escHtml(L.badge)}</span>
  </div>
  <div class="top-actions">
    ${artCount > 0 ? `<button type="button" class="btn" id="btn-artifacts">${escHtml(L.artifacts)} (${artCount})</button>` : ""}
    <button type="button" class="btn" id="btn-theme">${escHtml(L.theme)}</button>
  </div>
</header>
<main class="wrap">${timelineHtml}</main>
<footer class="footer">${escHtml(L.footer)}</footer>
<div class="drawer-backdrop" id="drawer">
  <div class="drawer-card">
    <div class="drawer-head">
      <strong id="drawer-title"></strong>
      <div class="top-actions">
        <button type="button" class="btn" id="drawer-download" style="display:none">${escHtml(L.download)}</button>
        <button type="button" class="btn" id="drawer-close">${escHtml(L.close)}</button>
      </div>
    </div>
    <div class="drawer-body" id="drawer-body"></div>
  </div>
</div>
<script type="application/json" id="lmcp-offline-data">${payloadJson}</script>
<script>
(function(){
  const data = JSON.parse(document.getElementById("lmcp-offline-data").textContent || "{}");
  const artById = new Map((data.artifacts || []).map((a) => [a.id, a]));
  const drawer = document.getElementById("drawer");
  const dTitle = document.getElementById("drawer-title");
  const dBody = document.getElementById("drawer-body");
  const dDl = document.getElementById("drawer-download");
  let activeArt = null;

  function openArt(id){
    const art = artById.get(id);
    if (!art) return;
    activeArt = art;
    dTitle.textContent = art.name || id;
    dBody.innerHTML = "";
    dDl.style.display = (data.allowDownload && art.embedded) ? "" : "none";
    if (!art.embedded) {
      const p = document.createElement("p");
      p.textContent = data.labels.unavailable;
      dBody.appendChild(p);
    } else if (art.mediaKind === "image" && art.dataUri) {
      const img = document.createElement("img");
      img.src = art.dataUri;
      img.alt = art.name || "";
      img.style.maxWidth = "100%";
      dBody.appendChild(img);
    } else if (art.mediaKind === "markdown" && art.html) {
      const div = document.createElement("div");
      div.className = "md-body";
      div.innerHTML = art.html;
      dBody.appendChild(div);
    } else if (art.mediaKind === "html" && typeof art.text === "string") {
      const fr = document.createElement("iframe");
      fr.setAttribute("sandbox", "");
      fr.srcdoc = art.text;
      fr.style.width = "100%";
      fr.style.height = "70vh";
      fr.style.border = "1px solid var(--border)";
      fr.style.background = "#ffffff";
      dBody.appendChild(fr);
    } else {
      const pre = document.createElement("pre");
      pre.textContent = art.text || "";
      dBody.appendChild(pre);
    }
    drawer.classList.add("open");
  }

  function openList(){
    activeArt = null;
    dTitle.textContent = data.labels.artifacts;
    dDl.style.display = "none";
    dBody.innerHTML = "";
    for (const art of (data.artifacts || [])) {
      const row = document.createElement("div");
      row.className = "art-item";
      row.textContent = art.name + " (" + Math.max(1, Math.round((art.size || 0) / 1024)) + " KB)";
      row.onclick = () => openArt(art.id);
      dBody.appendChild(row);
    }
    drawer.classList.add("open");
  }

  document.getElementById("btn-theme")?.addEventListener("click", () => {
    const html = document.documentElement;
    html.setAttribute("data-theme", html.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });
  document.getElementById("btn-artifacts")?.addEventListener("click", openList);
  document.getElementById("drawer-close")?.addEventListener("click", () => drawer.classList.remove("open"));
  drawer?.addEventListener("click", (e) => { if (e.target === drawer) drawer.classList.remove("open"); });
  dDl?.addEventListener("click", () => {
    if (!activeArt || !activeArt.embedded) return;
    const a = document.createElement("a");
    if (activeArt.dataUri) {
      a.href = activeArt.dataUri;
    } else {
      const blob = new Blob([activeArt.text || ""], { type: activeArt.mimeType || "text/plain;charset=utf-8" });
      a.href = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
    a.download = activeArt.name || "artifact";
    a.click();
  });
  document.addEventListener("click", (e) => {
    const toggleBtn = e.target.closest("[data-action='toggle-user-msg']");
    if (toggleBtn) {
      const bubble = toggleBtn.closest(".msg-bubble");
      if (bubble) {
        const nextExpanded = bubble.classList.contains("is-collapsed");
        bubble.classList.toggle("is-collapsed", !nextExpanded);
        bubble.setAttribute("data-collapsed", nextExpanded ? "false" : "true");
        toggleBtn.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
        toggleBtn.textContent = nextExpanded ? data.labels.collapseMsg : data.labels.expandMsg;
      }
      return;
    }
    const fileBtn = e.target.closest("[data-action='open-file-link']");
    if (fileBtn) {
      const fp = fileBtn.getAttribute("data-file-path") || "";
      const m = /^\\/artifacts\\/([^/]+)\\//.exec(fp);
      if (m) openArt(decodeURIComponent(m[1]));
      return;
    }
    const copyBtn = e.target.closest(".md-copy-btn");
    if (copyBtn) {
      const pre = copyBtn.closest(".md-code-block")?.querySelector("code");
      if (pre && navigator.clipboard) {
        navigator.clipboard.writeText(pre.textContent || "").then(() => {
          copyBtn.textContent = data.labels.copied;
          setTimeout(() => { copyBtn.textContent = data.labels.copy; }, 1500);
        }).catch(() => {});
      }
    }
  });
})();
</script>
</body>
</html>`;
}

export function createShareStore({
  config,
  rootDir = "",
  now = () => Date.now(),
  maxSnapshotBytes = MAX_SNAPSHOT_ARTIFACT_BYTES,
} = {}) {
  function resolveSharesRoot() {
    if (rootDir) return path.resolve(rootDir);
    const base = config?.state?.artifactDir;
    if (!base) return "";
    return path.join(base, "shares");
  }

  function indexFilePath() {
    const dir = resolveSharesRoot();
    return dir ? path.join(dir, "index.json") : "";
  }

  function shareFolder(shareId) {
    const dir = resolveSharesRoot();
    return dir ? path.join(dir, shareId) : "";
  }

  function readIndex() {
    const idxPath = indexFilePath();
    if (!idxPath || !existsSync(idxPath)) {
      return { version: 1, shares: {} };
    }
    try {
      const raw = JSON.parse(readFileSync(idxPath, "utf8"));
      if (raw && typeof raw === "object" && raw.shares && typeof raw.shares === "object") {
        return raw;
      }
    } catch {}
    return { version: 1, shares: {} };
  }

  function writeIndex(indexObj) {
    const idxPath = indexFilePath();
    if (!idxPath) return;
    atomicWriteJson(idxPath, indexObj);
  }

  function isRecordExpired(rec, nowMs = now()) {
    if (!rec) return true;
    if (!rec.expiresAt) return false;
    const expMs = Date.parse(rec.expiresAt);
    return Number.isFinite(expMs) && expMs <= nowMs;
  }

  function removeShareFiles(shareId) {
    const dir = shareFolder(shareId);
    if (dir && existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }

  function pruneExpired(nowMs = now()) {
    const idx = readIndex();
    let changed = false;
    for (const [shareId, rec] of Object.entries(idx.shares)) {
      if (isRecordExpired(rec, nowMs)) {
        delete idx.shares[shareId];
        removeShareFiles(shareId);
        changed = true;
      }
    }
    if (changed) writeIndex(idx);
    return idx;
  }

  function readShareSnapshot(shareId) {
    const snapPath = path.join(shareFolder(shareId), "snapshot.json");
    if (!existsSync(snapPath)) return null;
    try {
      return JSON.parse(readFileSync(snapPath, "utf8"));
    } catch {
      return null;
    }
  }

  function readPrivateArtifactMap(shareId) {
    const mapPath = path.join(shareFolder(shareId), "artifacts-private.json");
    if (!existsSync(mapPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(mapPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function formatOwnerMeta(rec) {
    return {
      shareId: rec.shareId,
      token: rec.token,
      sessionId: rec.sessionId,
      title: rec.title,
      engine: rec.engine,
      mode: rec.mode,
      ttlKey: rec.ttlKey,
      allowDownload: rec.allowDownload !== false,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      expiresAt: rec.expiresAt,
      artifactCount: Number(rec.artifactCount || 0),
      snapshotArtifactBytes: Number(rec.snapshotArtifactBytes || 0),
      maxSnapshotBytes,
      path: `/s/${rec.token}`,
    };
  }

  function findRecordByToken(idx, rawToken) {
    const token = String(rawToken || "").trim();
    if (!token || token.length < 8 || token.length > 128) return null;
    for (const rec of Object.values(idx.shares)) {
      if (rec?.token && safeEqualStr(rec.token, token)) {
        return rec;
      }
    }
    return null;
  }

  async function writeSanitizedShareData(rec, { detail, attachmentStore = null, preserveExisting = false }) {
    const dir = shareFolder(rec.shareId);
    mkdirSync(dir, { recursive: true });
    const existingMap = preserveExisting ? readPrivateArtifactMap(rec.shareId) : null;
    if (!preserveExisting) {
      const blobsDir = path.join(dir, "blobs");
      if (existsSync(blobsDir)) {
        try {
          rmSync(blobsDir, { recursive: true, force: true });
        } catch {}
      }
    }
    const sanitized = await sanitizeSessionForShare({
      detail,
      config,
      attachmentStore,
      shareDir: dir,
      existingArtifactMap: existingMap,
      maxSnapshotBytes,
    });

    const nowIso = new Date(now()).toISOString();
    rec.title = sanitized.title;
    rec.engine = sanitized.engine;
    rec.updatedAt = nowIso;
    rec.artifactCount = sanitized.artifacts.length;
    rec.snapshotArtifactBytes = sanitized.snapshotArtifactBytes;
    rec.lastDetailVersion = String(detail?.version || "");

    const publicPayload = {
      shareId: rec.shareId,
      title: sanitized.title,
      engine: sanitized.engine,
      status: sanitized.status,
      mode: rec.mode,
      allowDownload: rec.allowDownload !== false,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      expiresAt: rec.expiresAt,
      sourceArchived: false,
      artifactCount: sanitized.artifacts.length,
      snapshotArtifactBytes: sanitized.snapshotArtifactBytes,
      maxSnapshotBytes,
      artifacts: sanitized.artifacts,
      timeline: sanitized.timeline,
    };

    atomicWriteJson(path.join(dir, "snapshot.json"), publicPayload);
    atomicWriteJson(path.join(dir, "artifacts-private.json"), sanitized.privateArtifactMap);
    return publicPayload;
  }

  async function createShare({
    sessionId,
    mode = "snapshot",
    ttlKey = DEFAULT_SHARE_TTL_KEY,
    allowDownload = true,
    detail,
    attachmentStore = null,
  } = {}) {
    const cleanSessionId = String(sessionId || "").trim();
    if (!cleanSessionId) {
      throw new Error("Missing sessionId");
    }
    if (!detail || typeof detail !== "object") {
      throw new Error("Session detail not found");
    }
    const idx = pruneExpired();
    const existingIds = Object.keys(idx.shares);
    if (existingIds.length >= MAX_SHARES) {
      const oldest = existingIds
        .map((id) => idx.shares[id])
        .sort((a, b) => Date.parse(a.updatedAt || a.createdAt || 0) - Date.parse(b.updatedAt || b.createdAt || 0))[0];
      if (oldest) {
        delete idx.shares[oldest.shareId];
        removeShareFiles(oldest.shareId);
      }
    }

    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanMode = normalizeShareMode(mode);
    const cleanTtlKey = normalizeShareTtlKey(ttlKey);
    const token = randomBytes(18).toString("base64url");
    const shareId = `sh_${randomBytes(9).toString("hex")}`;

    const rec = {
      shareId,
      token,
      sessionId: cleanSessionId,
      title: String(detail.title || "Shared Conversation"),
      engine: String(detail.engine || "").trim().toLowerCase(),
      mode: cleanMode,
      ttlKey: cleanTtlKey,
      allowDownload: allowDownload !== false,
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: computeShareExpiresAt(cleanTtlKey, nowMs),
      artifactCount: 0,
      snapshotArtifactBytes: 0,
      lastDetailVersion: "",
    };

    await writeSanitizedShareData(rec, { detail, attachmentStore, preserveExisting: false });
    idx.shares[shareId] = rec;
    writeIndex(idx);
    return formatOwnerMeta(rec);
  }

  async function refreshShare(shareId, { detail, mode, ttlKey, allowDownload, attachmentStore = null } = {}) {
    const cleanId = String(shareId || "").trim();
    const idx = pruneExpired();
    const rec = idx.shares[cleanId];
    if (!rec) {
      throw new Error("Share not found");
    }
    if (mode !== undefined) rec.mode = normalizeShareMode(mode);
    if (ttlKey !== undefined) {
      rec.ttlKey = normalizeShareTtlKey(ttlKey);
      rec.expiresAt = computeShareExpiresAt(rec.ttlKey, now());
    }
    if (allowDownload !== undefined) {
      rec.allowDownload = Boolean(allowDownload);
    }

    if (detail) {
      await writeSanitizedShareData(rec, { detail, attachmentStore, preserveExisting: false });
    } else {
      const snap = readShareSnapshot(rec.shareId);
      if (snap) {
        snap.mode = rec.mode;
        snap.allowDownload = rec.allowDownload !== false;
        snap.expiresAt = rec.expiresAt;
        snap.updatedAt = new Date(now()).toISOString();
        rec.updatedAt = snap.updatedAt;
        atomicWriteJson(path.join(shareFolder(rec.shareId), "snapshot.json"), snap);
      }
    }
    idx.shares[cleanId] = rec;
    writeIndex(idx);
    return formatOwnerMeta(rec);
  }

  async function getPublicShare(token, { liveDetailLoader = null, attachmentStore = null } = {}) {
    const idx = pruneExpired();
    const rec = findRecordByToken(idx, token);
    if (!rec) return null;

    if (rec.mode === "live" && typeof liveDetailLoader === "function") {
      try {
        const liveDetail = await liveDetailLoader(rec.sessionId);
        if (liveDetail && Array.isArray(liveDetail.timeline)) {
          const nextVer = String(liveDetail.version || "");
          const cached = readShareSnapshot(rec.shareId);
          if (!cached || !nextVer || nextVer !== rec.lastDetailVersion) {
            const payload = await writeSanitizedShareData(rec, {
              detail: liveDetail,
              attachmentStore,
              preserveExisting: true,
            });
            idx.shares[rec.shareId] = rec;
            writeIndex(idx);
            return redactSharePayloadHomePaths(payload);
          }
          return redactSharePayloadHomePaths({
            ...cached,
            mode: rec.mode,
            allowDownload: rec.allowDownload !== false,
            expiresAt: rec.expiresAt,
            sourceArchived: false,
          });
        }
      } catch {}

      const fallback = readShareSnapshot(rec.shareId);
      if (fallback) {
        return redactSharePayloadHomePaths({
          ...fallback,
          mode: rec.mode,
          allowDownload: rec.allowDownload !== false,
          expiresAt: rec.expiresAt,
          status: "archived",
          sourceArchived: true,
        });
      }
      return null;
    }

    const snap = readShareSnapshot(rec.shareId);
    if (!snap) return null;
    return redactSharePayloadHomePaths({
      ...snap,
      mode: rec.mode,
      allowDownload: rec.allowDownload !== false,
      expiresAt: rec.expiresAt,
      sourceArchived: false,
    });
  }

  async function resolvePublicArtifact(token, artifactId) {
    const idx = pruneExpired();
    const rec = findRecordByToken(idx, token);
    if (!rec) return { found: false, reason: "share_not_found" };

    const cleanArtId = String(artifactId || "").trim();
    if (!/^a\d+$/.test(cleanArtId)) {
      return { found: false, reason: "artifact_not_found" };
    }

    const privateMap = readPrivateArtifactMap(rec.shareId);
    const art = privateMap[cleanArtId];
    if (!art) {
      return { found: false, reason: "artifact_not_found" };
    }

    if (art.snapshotStored && art.blobFile) {
      const blobPath = path.join(shareFolder(rec.shareId), "blobs", path.basename(art.blobFile));
      if (existsSync(blobPath)) {
        return {
          found: true,
          available: true,
          filePath: blobPath,
          fromSnapshot: true,
          allowDownload: rec.allowDownload !== false,
          artifact: {
            id: art.id,
            name: art.name,
            ext: art.ext,
            size: art.size,
            mimeType: art.mimeType,
            mediaKind: art.mediaKind,
            snapshotStored: true,
          },
        };
      }
    }

    const srcPath = String(art.sourcePath || "").trim();
    if (!srcPath || isSensitiveArtifactPath(srcPath) || !existsSync(srcPath)) {
      return {
        found: true,
        available: false,
        reason: "source_unavailable",
        allowDownload: rec.allowDownload !== false,
        artifact: {
          id: art.id,
          name: art.name,
          ext: art.ext,
          size: art.size,
          mimeType: art.mimeType,
          mediaKind: art.mediaKind,
          snapshotStored: false,
        },
      };
    }

    let safePath = srcPath;
    if (!art.fromAttachment && config && typeof config.resolveAllowedPath === "function") {
      try {
        safePath = await config.resolveAllowedPath(srcPath, { mustExist: true, accessMode: "read" });
      } catch {
        return {
          found: true,
          available: false,
          reason: "source_unavailable",
          allowDownload: rec.allowDownload !== false,
          artifact: {
            id: art.id,
            name: art.name,
            ext: art.ext,
            size: art.size,
            mimeType: art.mimeType,
            mediaKind: art.mediaKind,
            snapshotStored: false,
          },
        };
      }
    }

    return {
      found: true,
      available: true,
      filePath: safePath,
      fromSnapshot: false,
      allowDownload: rec.allowDownload !== false,
      artifact: {
        id: art.id,
        name: art.name,
        ext: art.ext,
        size: art.size,
        mimeType: art.mimeType,
        mediaKind: art.mediaKind,
        snapshotStored: false,
      },
    };
  }

  function listShares({ sessionId = "" } = {}) {
    const idx = pruneExpired();
    const filterSid = String(sessionId || "").trim();
    return Object.values(idx.shares)
      .filter((rec) => !filterSid || rec.sessionId === filterSid)
      .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))
      .map(formatOwnerMeta);
  }

  function getStats() {
    const list = listShares();
    const totalBlobBytes = list.reduce((sum, item) => sum + Number(item.snapshotArtifactBytes || 0), 0);
    return {
      activeCount: list.length,
      totalBlobBytes,
      maxSnapshotBytes,
      shares: list,
    };
  }

  function revokeShare(shareId) {
    const cleanId = String(shareId || "").trim();
    const idx = pruneExpired();
    const existed = Boolean(idx.shares[cleanId]);
    if (existed) {
      delete idx.shares[cleanId];
      writeIndex(idx);
    }
    removeShareFiles(cleanId);
    return { revoked: existed, shareId: cleanId };
  }

  function revokeAllShares() {
    const idx = readIndex();
    const ids = Object.keys(idx.shares);
    for (const id of ids) {
      removeShareFiles(id);
    }
    writeIndex({ version: 1, shares: {} });
    return { revokedCount: ids.length };
  }

  async function exportOfflineHtmlByShareId(shareId, { lang = "zh" } = {}) {
    const cleanId = String(shareId || "").trim();
    const idx = pruneExpired();
    const rec = idx.shares[cleanId];
    if (!rec) return null;
    const snap = readShareSnapshot(rec.shareId);
    if (!snap) return null;
    const privateMap = readPrivateArtifactMap(rec.shareId);
    const resolveLocal = (artId) => {
      const art = privateMap[artId];
      if (!art) return null;
      if (art.snapshotStored && art.blobFile) {
        const bp = path.join(shareFolder(rec.shareId), "blobs", path.basename(art.blobFile));
        if (existsSync(bp)) return { filePath: bp };
      }
      if (art.sourcePath && !isSensitiveArtifactPath(art.sourcePath) && existsSync(art.sourcePath)) {
        return { filePath: art.sourcePath };
      }
      return null;
    };
    const html = await buildOfflineShareHtml({
      sharePayload: snap,
      resolveArtifactFile: resolveLocal,
      lang,
    });
    return {
      filename: `${sanitizeDisplayFilename(rec.title).slice(0, 60) || "shared-session"}.html`,
      html,
    };
  }

  async function exportOfflineHtmlDirect({ detail, attachmentStore = null, lang = "zh" } = {}) {
    const sanitized = await sanitizeSessionForShare({
      detail,
      config,
      attachmentStore,
      shareDir: "",
      maxSnapshotBytes,
    });
    const sharePayload = {
      title: sanitized.title,
      engine: sanitized.engine,
      status: sanitized.status,
      allowDownload: true,
      artifacts: sanitized.artifacts,
      timeline: sanitized.timeline,
    };
    const resolveLocal = (artId) => {
      const art = sanitized.privateArtifactMap[artId];
      if (!art?.sourcePath || isSensitiveArtifactPath(art.sourcePath) || !existsSync(art.sourcePath)) {
        return null;
      }
      return { filePath: art.sourcePath };
    };
    const html = await buildOfflineShareHtml({
      sharePayload,
      resolveArtifactFile: resolveLocal,
      lang,
    });
    return {
      filename: `${sanitizeDisplayFilename(sanitized.title).slice(0, 60) || "shared-session"}.html`,
      html,
    };
  }

  const cleanupTimer = setInterval(() => {
    try {
      pruneExpired();
    } catch {}
  }, 10 * 60 * 1000);
  cleanupTimer.unref?.();

  return {
    createShare,
    refreshShare,
    getPublicShare,
    resolvePublicArtifact,
    listShares,
    getStats,
    revokeShare,
    revokeAllShares,
    exportOfflineHtmlByShareId,
    exportOfflineHtmlDirect,
    pruneExpired,
    dispose() {
      clearInterval(cleanupTimer);
    },
  };
}

export async function inspectArtifactDescriptorForShare({
  filePath,
  artifact,
  allowDownload = true,
  rawBaseUrl,
  maxTextPreviewBytes = 512 * 1024,
} = {}) {
  const st = statSync(filePath);
  const name = artifact.name;
  const ext = String(artifact.ext || path.extname(name)).toLowerCase();
  const sniff = await sniffWorkspaceFile(filePath, { size: st.size, maxBytes: 8192 });
  const rawUrl = `${rawBaseUrl}?mode=raw`;
  const previewUrl = `${rawBaseUrl}?mode=preview&w=1600`;
  const downloadUrl = allowDownload ? `${rawBaseUrl}?mode=raw&download=1` : "";

  if (sniff.category === "image") {
    return {
      ok: true,
      kind: "image",
      name,
      ext,
      size: st.size,
      mime: sniff.mime || artifact.mimeType || "image/png",
      previewUrl: ext === ".svg" ? rawUrl : previewUrl,
      rawUrl,
      ...(downloadUrl ? { downloadUrl } : {}),
      isSvg: ext === ".svg" || sniff.mime === "image/svg+xml",
    };
  }
  if (sniff.category === "video" || sniff.category === "audio") {
    return {
      ok: true,
      kind: sniff.category,
      name,
      ext,
      size: st.size,
      mime: sniff.mime || artifact.mimeType,
      streamUrl: rawUrl,
      ...(downloadUrl ? { downloadUrl } : {}),
    };
  }
  if (ext === ".pdf" || sniff.mime === "application/pdf") {
    return {
      ok: true,
      kind: "pdf",
      name,
      ext,
      size: st.size,
      mime: "application/pdf",
      previewUrl: rawUrl,
      ...(downloadUrl ? { downloadUrl } : {}),
    };
  }
  if (st.size > maxTextPreviewBytes) {
    return {
      ok: true,
      kind: "download",
      reason: "too_large",
      name,
      ext,
      size: st.size,
      ...(downloadUrl ? { downloadUrl } : {}),
    };
  }

  const rawBuf = readFileSync(filePath);
  if (rawBuf.includes(0x00)) {
    return {
      ok: true,
      kind: "download",
      reason: "binary",
      name,
      ext,
      size: st.size,
      ...(downloadUrl ? { downloadUrl } : {}),
    };
  }

  let content;
  if (sniff.encoding === "gb18030") {
    try {
      content = new TextDecoder("gb18030").decode(rawBuf);
    } catch {
      content = rawBuf.toString("utf8");
    }
  } else {
    content = rawBuf.toString("utf8");
  }

  if (ext === ".html" || ext === ".htm") {
    return {
      ok: true,
      kind: "html",
      name,
      ext,
      size: st.size,
      content,
      ...(downloadUrl ? { downloadUrl } : {}),
    };
  }

  return {
    ok: true,
    kind: "text",
    isMarkdown: ext === ".md" || ext === ".markdown",
    isSvg: Boolean(sniff.isSvgText || ext === ".svg"),
    name,
    ext,
    size: st.size,
    content,
    ...(downloadUrl ? { downloadUrl } : {}),
  };
}
