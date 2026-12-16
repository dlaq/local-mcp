import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ACTIVE_MTIME_WINDOW_MS,
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  foldTimelineItems,
  getSqliteSync,
  normalizeToolStep,
  stripInjectedXml,
  summarizeTitle,
} from "./io-cache.js";

const CURSOR_CLOUD_ID_RE = /^bc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_DEEPLINK_SCHEME_RE = /^(?:cursor|grok-?build):\/\//i;
const CLOUD_ACTIVE_STALE_MS = 30 * 60_000;

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function isCursorCloudAgentId(rawId) {
  const clean = String(rawId || "").trim();
  return Boolean(clean && (CURSOR_CLOUD_ID_RE.test(clean) || /^bc-[0-9a-z_-]{8,}$/i.test(clean)));
}

export function normalizeCursorCloudAgentId(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return "";
  if (CURSOR_CLOUD_ID_RE.test(clean) || /^bc-/i.test(clean)) return clean;
  if (CURSOR_UUID_RE.test(clean)) return `bc-${clean}`;
  return clean;
}

export function buildCursorDeepLink(sessionId, { kind = "" } = {}) {
  const sid = String(sessionId || "").trim();
  if (!sid) return "";
  if (isCursorCloudAgentId(sid) || kind === "background-agent" || kind === "cloud_agent") {
    const bcId = normalizeCursorCloudAgentId(sid);
    return `cursor://anysphere.cursor-deeplink/background-agent?bcId=${encodeURIComponent(bcId)}`;
  }
  return "";
}

export function parseCursorDeepLink(rawInput) {
  const text = String(rawInput || "").trim();
  if (!text || !CURSOR_DEEPLINK_SCHEME_RE.test(text)) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  const host = String(parsed.hostname || "").trim().toLowerCase();
  const pathname = String(parsed.pathname || "").replace(/\/+$/, "").toLowerCase();
  const params = parsed.searchParams;

  const rawBcId = String(
    params.get("bcId") || params.get("bcid") || params.get("backgroundAgentId") || params.get("agentId") || ""
  ).trim();
  const rawComposerId = String(
    params.get("composerId") || params.get("sessionId") || params.get("chatId") || params.get("id") || ""
  ).trim();

  const isDeeplinkHost =
    host === "anysphere.cursor-deeplink" ||
    host === "cursor-deeplink" ||
    host === "background-agent" ||
    host === "agent";

  if (!isDeeplinkHost && !rawBcId && !rawComposerId) return null;

  const isBgRoute =
    host === "background-agent" ||
    pathname === "/background-agent" ||
    pathname.startsWith("/background-agent/");

  if (rawBcId) {
    const sessionId = isBgRoute || /^bc-/i.test(rawBcId) || CURSOR_UUID_RE.test(rawBcId)
      ? normalizeCursorCloudAgentId(rawBcId)
      : rawBcId;
    return {
      engine: "cursor",
      sessionId,
      kind: "background-agent",
      deeplink: buildCursorDeepLink(sessionId, { kind: "background-agent" }) || text,
    };
  }

  if (rawComposerId) {
    const isCloud = isBgRoute || isCursorCloudAgentId(rawComposerId);
    const sessionId = isCloud ? normalizeCursorCloudAgentId(rawComposerId) : rawComposerId;
    return {
      engine: "cursor",
      sessionId,
      kind: isCloud ? "background-agent" : "agent",
      deeplink: isCloud ? buildCursorDeepLink(sessionId, { kind: "background-agent" }) : text,
    };
  }

  // Fallback path segment: cursor://anysphere.cursor-deeplink/background-agent/<bcId>
  const segs = pathname.split("/").filter(Boolean);
  const tail = segs.length >= 2 ? decodeURIComponent(segs[segs.length - 1] || "").trim() : "";
  if (tail && (isCursorCloudAgentId(tail) || CURSOR_UUID_RE.test(tail))) {
    const sessionId = isBgRoute ? normalizeCursorCloudAgentId(tail) : tail;
    return {
      engine: "cursor",
      sessionId,
      kind: isBgRoute || isCursorCloudAgentId(sessionId) ? "background-agent" : "agent",
      deeplink: isBgRoute || isCursorCloudAgentId(sessionId) ? buildCursorDeepLink(sessionId, { kind: "background-agent" }) : text,
    };
  }

  return null;
}

export function resolveCursorUserDataDirs({ homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const osHome = os.homedir();
  const home = String(homeDir || osHome).trim();
  const isCustomHome = Boolean(
    home &&
      osHome &&
      (platform === "win32"
        ? path.resolve(home).toLowerCase() !== path.resolve(osHome).toLowerCase()
        : path.resolve(home) !== path.resolve(osHome))
  );
  const candidates = [];
  const appNames = ["Cursor", "Grok Build", "GrokBuild"];
  if (platform === "win32") {
    const inheritedAppData = Boolean(
      isCustomHome &&
        env?.APPDATA &&
        process.env.APPDATA &&
        path.resolve(env.APPDATA).toLowerCase() === path.resolve(process.env.APPDATA).toLowerCase()
    );
    const appData = !inheritedAppData && env?.APPDATA ? env.APPDATA : path.join(home, "AppData", "Roaming");
    for (const name of appNames) {
      candidates.push(path.join(appData, name));
    }
  } else if (platform === "darwin") {
    for (const name of appNames) {
      candidates.push(path.join(home, "Library", "Application Support", name));
    }
  } else {
    const inheritedXdg = Boolean(
      isCustomHome &&
        env?.XDG_CONFIG_HOME &&
        process.env.XDG_CONFIG_HOME &&
        path.resolve(env.XDG_CONFIG_HOME) === path.resolve(process.env.XDG_CONFIG_HOME)
    );
    const xdgConfig = !inheritedXdg && env?.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : path.join(home, ".config");
    for (const name of appNames) {
      candidates.push(path.join(xdgConfig, name));
    }
  }

  const out = [];
  const seen = new Set();
  for (const dir of candidates) {
    if (!dir) continue;
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    if (existsSync(dir)) out.push(dir);
  }
  return out;
}

export function resolveCursorStoragePaths({ homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const userDataDirs = resolveCursorUserDataDirs({ homeDir, env, platform });
  const globalDbPaths = [];
  const searchDbPaths = [];
  const workspaceStorageDirs = [];
  for (const dir of userDataDirs) {
    const gs = path.join(dir, "User", "globalStorage");
    const stateDb = path.join(gs, "state.vscdb");
    const searchDb = path.join(gs, "conversation-search.db");
    const wsDir = path.join(dir, "User", "workspaceStorage");
    if (existsSync(stateDb)) globalDbPaths.push(stateDb);
    if (existsSync(searchDb)) searchDbPaths.push(searchDb);
    if (existsSync(wsDir)) workspaceStorageDirs.push(wsDir);
  }
  const cursorDotDir = path.join(String(homeDir || os.homedir()).trim(), ".cursor");
  return {
    userDataDirs,
    globalDbPaths,
    searchDbPaths,
    workspaceStorageDirs,
    cursorDotDir: existsSync(cursorDotDir) ? cursorDotDir : "",
  };
}

function decodeFileUriToLocalPath(rawUri, platform = process.platform) {
  const text = String(rawUri || "").trim();
  if (!text) return "";
  if (!/^file:\/\//i.test(text)) {
    if (/^[a-z]+:\/\//i.test(text)) return "";
    return text;
  }
  try {
    const u = new URL(text);
    let pathname = decodeURIComponent(u.pathname || "");
    if (platform === "win32" && /^\/[a-zA-Z]:/.test(pathname)) {
      pathname = pathname.slice(1).replace(/\//g, "\\");
    }
    return pathname;
  } catch {
    return "";
  }
}

function isUsableLocalCwd(rawPath, platform = process.platform) {
  const clean = String(rawPath || "").trim();
  if (!clean) return false;
  if (/^[a-z]+:\/\//i.test(clean)) return false;
  if (clean === "/agent" || clean === "/workspace" || clean === "empty-window") return false;
  if (platform === "win32") {
    return /^[a-zA-Z]:[\\/]/.test(clean) || /^\\\\[^\\]+\\[^\\]+/.test(clean);
  }
  return clean.startsWith("/") && existsSync(clean);
}

function deriveProjectNameFromRepo(repoUrl = "", fallback = "") {
  const clean = String(repoUrl || "").trim().replace(/^https?:\/\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!clean) return fallback;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const tail = parts.slice(-2).join("/");
    return tail;
  }
  return parts[parts.length - 1] || fallback;
}

function buildWorkspacePathMap(workspaceStorageDirs, platform = process.platform) {
  const map = new Map();
  for (const wsRoot of workspaceStorageDirs) {
    let entries = [];
    try {
      entries = readdirSync(wsRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const wsJson = path.join(wsRoot, ent.name, "workspace.json");
      if (!existsSync(wsJson)) continue;
      const parsed = safeJsonParse(readFileSafe(wsJson));
      if (!parsed || typeof parsed !== "object") continue;
      const rawFolder = parsed.folder || parsed.workspace || "";
      const localPath = decodeFileUriToLocalPath(rawFolder, platform);
      if (localPath && isUsableLocalCwd(localPath, platform)) {
        map.set(ent.name, localPath);
      }
    }
  }
  return map;
}

function readFileSafe(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function openReadOnlySqlite(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;
  try {
    return new sqlite.DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function getSqliteTables(db) {
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    return new Set(rows.map((r) => String(r?.name || "")));
  } catch {
    return new Set();
  }
}

function mapCloudAgentStatus(agent, now = Date.now()) {
  if (!agent || typeof agent !== "object") return "ready";
  if (agent.hasPendingInteraction) return "waiting";
  const status = Number(agent.status);
  const wf = Number(agent.workflowStatus);
  const updatedMs = Number(agent.lastMessageActivityAtMs || agent.updatedAt || agent.createdAt || 0);
  const ageMs = updatedMs > 0 ? Math.max(0, now - updatedMs) : 0;
  if (status === 3 || wf === 3) return "error";
  if ((status === 1 || status === 4 || wf === 1 || wf === 7) && ageMs < CLOUD_ACTIVE_STALE_MS) {
    return "running";
  }
  return "ready";
}

export function parseConversationSearchBody(rawBody, { source = "" } = {}) {
  const text = String(rawBody || "").replace(/\r\n/g, "\n").trim();
  if (!text) return [];

  const headerRe = /(?:^|\n\n)(user|assistant|system|tool):\n/gi;
  const matches = [];
  let m;
  while ((m = headerRe.exec(text)) !== null) {
    matches.push({
      role: String(m[1] || "").toLowerCase(),
      matchStart: m.index,
      contentStart: m.index + m[0].length,
    });
  }

  if (matches.length === 0) {
    const clean = stripInjectedXml(text);
    return clean ? [{ kind: "assistant", text: clean, time: "" }] : [];
  }

  const turns = [];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].matchStart : text.length;
    const rawSegment = text.slice(cur.contentStart, nextStart).trim();
    if (!rawSegment) continue;
    const clean = stripInjectedXml(rawSegment);
    if (!clean) continue;
    if (cur.role === "user") {
      turns.push({ kind: "user", text: clean, time: "" });
    } else if (cur.role === "assistant") {
      turns.push({ kind: "assistant", text: clean, time: "" });
    } else if (cur.role === "tool") {
      turns.push({ kind: "assistant", text: clean, time: "" });
    }
  }

  // Cursor cloud-cache FTS stores turns newest-first (e.g. assistant reply before user prompt).
  // Self-calibrate: reverse when turns start with assistant and end with user, or cloud-cache starts with assistant.
  if (turns.length >= 2) {
    const firstKind = turns[0].kind;
    const lastKind = turns[turns.length - 1].kind;
    if ((firstKind === "assistant" && lastKind === "user") || (source === "cloud-cache" && firstKind === "assistant")) {
      turns.reverse();
    }
  }
  return turns;
}

function readConversationSearchIndex(searchDbPaths) {
  const byId = new Map();
  for (const dbPath of searchDbPaths) {
    const db = openReadOnlySqlite(dbPath);
    if (!db) continue;
    try {
      const tables = getSqliteTables(db);
      if (!tables.has("conversations")) continue;
      const hasFtsContent = tables.has("conversation_fts_content");
      const sql = hasFtsContent
        ? `SELECT c.fts_rowid, c.source, c.scope, c.id, c.title, c.branches, c.updated_at, c.is_archived,
                  f.c1 AS body
             FROM conversations c
             LEFT JOIN conversation_fts_content f ON f.id = c.fts_rowid
            ORDER BY c.updated_at DESC
            LIMIT ?`
        : `SELECT fts_rowid, source, scope, id, title, branches, updated_at, is_archived, '' AS body
             FROM conversations
            ORDER BY updated_at DESC
            LIMIT ?`;
      const rows = db.prepare(sql).all(MAX_SESSIONS_PER_ENGINE);
      for (const row of rows) {
        const sid = String(row?.id || "").trim();
        if (!sid) continue;
        const updatedAt = Number(row.updated_at || 0);
        const body = typeof row.body === "string" ? row.body : "";
        const existing = byId.get(sid);
        if (!existing || updatedAt > existing.updatedAt || (!existing.body && body)) {
          byId.set(sid, {
            id: sid,
            source: String(row.source || "").trim(),
            scope: String(row.scope || "").trim(),
            title: String(row.title || "").trim(),
            branches: String(row.branches || "").trim(),
            updatedAt,
            isArchived: Boolean(row.is_archived),
            body,
            dbPath,
          });
        }
      }
    } catch {
      // Ignore transient lock or schema drift
    } finally {
      try { db.close(); } catch {}
    }
  }
  return byId;
}

function readCloudAgentsFromStateDb(db) {
  const agents = [];
  const projectsById = new Map();
  const membershipByBcId = new Map();
  try {
    const projRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'glass.cloudAgentProjects.v1'").get();
    const projList = safeJsonParse(projRow?.value, []);
    if (Array.isArray(projList)) {
      for (const p of projList) {
        if (p?.id) projectsById.set(String(p.id), p);
      }
    }
  } catch {}
  try {
    const memRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'glass.cloudAgentProjectMembership.v1'").get();
    const memObj = safeJsonParse(memRow?.value, null);
    if (memObj && typeof memObj === "object") {
      for (const [bcId, projId] of Object.entries(memObj)) {
        if (bcId && projId) membershipByBcId.set(String(bcId), String(projId));
      }
    }
  } catch {}
  try {
    const rows = db.prepare("SELECT key, value FROM ItemTable WHERE key LIKE 'cloudAgentRepository.agents.%'").all();
    for (const row of rows) {
      const list = safeJsonParse(row?.value, []);
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object" || !item.bcId) continue;
        const bcId = String(item.bcId).trim();
        const projId = membershipByBcId.get(bcId) || "";
        const project = projId ? projectsById.get(projId) || null : null;
        agents.push({ agent: item, project });
      }
    }
  } catch {}
  return agents;
}

function isDraftOrEmptyComposerId(composerId, headObj) {
  const id = String(composerId || "").trim();
  if (!id) return true;
  if (id === "empty-state-draft" || /^draft-/i.test(id)) return true;
  if (headObj?.isDraft === true) return true;
  if (headObj?.isSubagent === true) return true;
  return false;
}

function readComposerBubbleHeaders(db, composerId, composerData) {
  if (Array.isArray(composerData?.fullConversationHeadersOnly) && composerData.fullConversationHeadersOnly.length > 0) {
    return composerData.fullConversationHeadersOnly;
  }
  const chunked = [];
  try {
    const rows = db
      .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE ? ORDER BY key ASC")
      .all(`composerConvHeaders:${composerId}:%`);
    for (const row of rows) {
      const arr = safeJsonParse(typeof row.value === "string" ? row.value : Buffer.from(row.value || "").toString("utf8"), null);
      if (Array.isArray(arr)) chunked.push(...arr);
    }
  } catch {}
  return chunked;
}

function extractBubbleTurnsFromComposer(db, composerId, composerData, cwd = "") {
  const rawItems = [];
  let model = "";

  const pushBubbleObj = (b, fallbackType = 0) => {
    if (!b || typeof b !== "object") return;
    const bType = Number(b.type || fallbackType || 0);
    const createdAt = b.createdAt || b.timingInfo?.clientRpcSendTime || "";
    const time = typeof createdAt === "number" ? new Date(createdAt).toISOString() : String(createdAt || "");
    const mName = b.modelInfo?.modelName || b.modelName || b.requestedModel?.modelId || "";
    if (mName && mName !== "default") model = String(mName);

    if (bType === 1) {
      const txt = stripInjectedXml(String(b.text || b.richText || "").trim());
      if (txt) rawItems.push({ kind: "user", text: txt, time });
      return;
    }

    const thinkingText = typeof b.thinking?.text === "string" ? b.thinking.text.trim() : typeof b.thinkingText === "string" ? b.thinkingText.trim() : "";
    if (thinkingText) {
      rawItems.push({ kind: "thinking", text: thinkingText, time });
    }

    if (b.toolFormerData && typeof b.toolFormerData === "object") {
      const tf = b.toolFormerData;
      const toolName = String(tf.name || tf.tool || tf.toolName || "cursor_tool").trim();
      const rawArgs = tf.rawArgs ?? tf.params ?? tf.args ?? {};
      const parsedArgs = typeof rawArgs === "string" ? safeJsonParse(rawArgs, rawArgs) : rawArgs;
      const output = typeof tf.result === "string" ? tf.result : tf.result != null ? JSON.stringify(tf.result) : "";
      const isError = tf.status === "error" || tf.status === "cancelled" || Boolean(tf.error);
      const step = normalizeToolStep(
        {
          id: tf.toolCallId || b.bubbleId || "",
          name: toolName,
          arguments: parsedArgs,
          output,
          status: isError ? "error" : "ok",
          isError,
          time,
        },
        cwd
      );
      rawItems.push({ kind: "tool", ...step });
    }

    const asstText = stripInjectedXml(String(b.text || "").trim());
    if (asstText) {
      rawItems.push({ kind: "assistant", text: asstText, time });
    }
  };

  if (Array.isArray(composerData?.conversation) && composerData.conversation.length > 0) {
    for (const msg of composerData.conversation) {
      pushBubbleObj(msg);
    }
    return { rawItems, model };
  }

  const headers = readComposerBubbleHeaders(db, composerId, composerData);
  const convMap = composerData?.conversationMap && typeof composerData.conversationMap === "object" ? composerData.conversationMap : null;

  if (headers.length > 0) {
    let getBubbleStmt = null;
    try {
      getBubbleStmt = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
    } catch {}
    for (const h of headers) {
      const bid = String(h?.bubbleId || "").trim();
      if (!bid) continue;
      let bubble = convMap?.[bid] || null;
      if (!bubble && getBubbleStmt) {
        try {
          const row = getBubbleStmt.get(`bubbleId:${composerId}:${bid}`);
          if (row?.value) {
            const raw = typeof row.value === "string" ? row.value : Buffer.from(row.value).toString("utf8");
            bubble = safeJsonParse(raw, null);
          }
        } catch {}
      }
      if (bubble) pushBubbleObj(bubble, h?.type);
    }
  } else {
    // Fallback: direct scan of bubbleId:<composerId>:% rows when headers are missing
    try {
      const rows = db
        .prepare("SELECT value FROM cursorDiskKV WHERE key LIKE ?")
        .all(`bubbleId:${composerId}:%`);
      const parsedBubbles = [];
      for (const row of rows) {
        const raw = typeof row.value === "string" ? row.value : Buffer.from(row.value || "").toString("utf8");
        const b = safeJsonParse(raw, null);
        if (b && typeof b === "object") parsedBubbles.push(b);
      }
      parsedBubbles.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
      for (const b of parsedBubbles) pushBubbleObj(b);
    } catch {}
  }

  return { rawItems, model };
}

function scanTranscriptFiles(cursorDotDir, platform = process.platform) {
  const out = [];
  if (!cursorDotDir) return out;
  const projectsDir = path.join(cursorDotDir, "projects");
  if (!existsSync(projectsDir)) return out;
  let projEntries = [];
  try {
    projEntries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const proj of projEntries) {
    if (!proj.isDirectory()) continue;
    const tDir = path.join(projectsDir, proj.name, "agent-transcripts");
    if (!existsSync(tDir)) continue;
    let files = [];
    try {
      files = readdirSync(tDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(tDir, f.name);
      if (f.isFile() && /\.(?:jsonl|txt)$/i.test(f.name)) {
        const sid = f.name.replace(/\.(?:jsonl|txt)$/i, "");
        try {
          const st = statSync(full);
          if (st.size <= 0) continue;
          out.push({ sid, filePath: full, mtimeMs: st.mtimeMs, size: st.size, projectSlug: proj.name });
        } catch {}
      } else if (f.isDirectory()) {
        const nested = path.join(full, `${f.name}.jsonl`);
        if (existsSync(nested)) {
          try {
            const st = statSync(nested);
            if (st.size <= 0) continue;
            out.push({ sid: f.name, filePath: nested, mtimeMs: st.mtimeMs, size: st.size, projectSlug: proj.name });
          } catch {}
        }
      }
    }
  }
  return out;
}

function parseTranscriptJsonl(filePath, cwd = "") {
  const raw = readFileSafe(filePath);
  if (!raw.trim()) return [];
  const items = [];
  if (filePath.endsWith(".txt")) {
    return parseConversationSearchBody(raw, { source: "local" });
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const obj = safeJsonParse(trimmed, null);
    if (!obj || typeof obj !== "object") continue;
    const role = String(obj.role || obj.message?.role || obj.type || "").toLowerCase();
    const content = obj.message?.content ?? obj.content ?? obj.text ?? "";
    let text = "";
    if (typeof content === "string") {
      text = stripInjectedXml(content);
    } else if (Array.isArray(content)) {
      text = stripInjectedXml(
        content
          .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
          .filter(Boolean)
          .join("\n")
      );
    }
    if (!text) continue;
    if (role === "user" || role === "human") {
      items.push({ kind: "user", text, time: String(obj.timestamp || obj.createdAt || "") });
    } else if (role === "assistant" || role === "model") {
      items.push({ kind: "assistant", text, time: String(obj.timestamp || obj.createdAt || "") });
    }
  }
  return items;
}

function matchesCwdFilter(sessionCwd, cwdFilter, platform = process.platform) {
  const cleanFilter = String(cwdFilter || "").trim();
  if (!cleanFilter) return true;
  const cleanCwd = String(sessionCwd || "").trim();
  if (!cleanCwd) return false;
  const normFilter = path.resolve(cleanFilter);
  const normCwd = path.resolve(cleanCwd);
  if (platform === "win32") {
    return normCwd.toLowerCase() === normFilter.toLowerCase() || normCwd.toLowerCase().startsWith(normFilter.toLowerCase() + "\\");
  }
  return normCwd === normFilter || normCwd.startsWith(normFilter + "/");
}

function pickPreviewFromTurns(turns = []) {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if ((t?.kind === "assistant" || t?.kind === "user") && typeof t.text === "string" && t.text.trim()) {
      return t.text.replace(/\s+/g, " ").trim().slice(0, 140);
    }
  }
  return "";
}

export function scanCursorSessions(homeDir, cwdFilter = "", { env = process.env, platform = process.platform } = {}) {
  const storage = resolveCursorStoragePaths({ homeDir, env, platform });
  const now = Date.now();
  const wsMap = buildWorkspacePathMap(storage.workspaceStorageDirs, platform);
  const searchIndex = readConversationSearchIndex(storage.searchDbPaths);
  const bySid = new Map();

  const upsertCandidate = (sid, entry) => {
    const prev = bySid.get(sid);
    if (!prev) {
      bySid.set(sid, entry);
      return;
    }
    const nextMtime = Math.max(Number(prev.mtimeMs || 0), Number(entry.mtimeMs || 0));
    bySid.set(sid, {
      ...prev,
      ...entry,
      title: entry.title && !entry.isFallbackTitle ? entry.title : prev.title || entry.title,
      cwd: prev.cwd || entry.cwd || "",
      projectName: prev.projectName || entry.projectName || "",
      preview: entry.preview || prev.preview || "",
      status: prev.status === "running" || prev.status === "waiting" ? prev.status : entry.status || prev.status,
      mtimeMs: nextMtime,
      sourceMtimeMs: Math.max(Number(prev.sourceMtimeMs || 0), Number(entry.sourceMtimeMs || 0), nextMtime),
      sourcePath: entry.sourcePath || prev.sourcePath,
      extra: {
        ...(prev.extra || {}),
        ...(entry.extra || {}),
        _cursorMeta: {
          ...(prev.extra?._cursorMeta || {}),
          ...(entry.extra?._cursorMeta || {}),
        },
      },
    });
  };

  // 1. Scan state.vscdb (Cloud/Background Agents + local composerHeaders + composerData + remoteAgentHeaders)
  for (const dbPath of storage.globalDbPaths) {
    const db = openReadOnlySqlite(dbPath);
    if (!db) continue;
    try {
      const tables = getSqliteTables(db);
      const primarySearchDb = storage.searchDbPaths[0] || "";

      // 1a. Cloud / Background Agents (bc-*)
      if (tables.has("ItemTable")) {
        const cloudAgents = readCloudAgentsFromStateDb(db);
        for (const { agent, project } of cloudAgents) {
          const sid = String(agent.bcId || "").trim();
          if (!sid) continue;
          const searchHit = searchIndex.get(sid) || null;
          const turns = searchHit?.body ? parseConversationSearchBody(searchHit.body, { source: searchHit.source }) : [];
          if (agent.isArchived && turns.length === 0) continue;

          const updatedMs =
            Number(agent.lastMessageActivityAtMs) ||
            Number(agent.updatedAt) ||
            Number(searchHit?.updatedAt) ||
            Number(agent.createdAt) ||
            now;
          const rawCwd = String(agent.workspaceRootPath || "").trim();
          const cwd = isUsableLocalCwd(rawCwd, platform) ? rawCwd : "";
          const projectName =
            String(project?.name || "").trim() ||
            deriveProjectNameFromRepo(agent.repoUrl || (Array.isArray(agent.repoUrls) ? agent.repoUrls[0] : ""), "") ||
            (cwd ? path.basename(cwd) : "");
          const status = mapCloudAgentStatus(agent, now);
          const rawName = String(agent.name || searchHit?.title || "").trim();
          const title = summarizeTitle(rawName, projectName ? `${projectName} · ${sid.slice(0, 11)}` : `Grok Build ${sid.slice(0, 11)}`);
          const preview = pickPreviewFromTurns(turns) || summarizeTitle(rawName, "");
          const modelName = String(agent.modelDetails?.modelName || agent.requestedModel?.modelId || "").trim();
          const usage = modelName && modelName !== "default" ? { model: modelName } : undefined;
          const deeplink = buildCursorDeepLink(sid, { kind: "background-agent" });

          upsertCandidate(sid, {
            sid,
            title,
            isFallbackTitle: !rawName,
            cwd,
            projectName,
            status,
            mtimeMs: updatedMs,
            sourcePath: searchHit?.dbPath || dbPath,
            sourceMtimeMs: updatedMs,
            preview,
            usage,
            extra: {
              source: "cursor_sqlite",
              sessionKind: "cloud_agent",
              deeplink,
              ...(agent.branchName ? { branch: String(agent.branchName) } : {}),
              ...(agent.repoUrl ? { repoUrl: String(agent.repoUrl) } : {}),
              ...(status === "ready" ? { _logTerminalDone: true } : {}),
              _cursorMeta: {
                globalDbPath: dbPath,
                searchDbPath: searchHit?.dbPath || primarySearchDb,
                isCloudAgent: true,
                deeplink,
              },
            },
          });
        }
      }

      // 1b. Local Composer sessions from composerHeaders (Cursor 3.x / Grok Build)
      const composerHeaderIds = new Set();
      if (tables.has("composerHeaders")) {
        let rows = [];
        try {
          rows = db
            .prepare(
              "SELECT composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, value FROM composerHeaders ORDER BY COALESCE(lastUpdatedAt, recency, createdAt, 0) DESC LIMIT ?"
            )
            .all(MAX_SESSIONS_PER_ENGINE);
        } catch {}
        let getKvStmt = null;
        if (tables.has("cursorDiskKV")) {
          try {
            getKvStmt = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
          } catch {}
        }
        for (const row of rows) {
          const sid = String(row.composerId || "").trim();
          if (!sid) continue;
          const headObj = safeJsonParse(row.value, {}) || {};
          if (row.isSubagent || isDraftOrEmptyComposerId(sid, headObj)) continue;
          composerHeaderIds.add(sid);

          const searchHit = searchIndex.get(sid) || null;
          let composerData = null;
          if (getKvStmt) {
            try {
              const kv = getKvStmt.get(`composerData:${sid}`);
              if (kv?.value) {
                const raw = typeof kv.value === "string" ? kv.value : Buffer.from(kv.value).toString("utf8");
                composerData = safeJsonParse(raw, null);
              }
            } catch {}
          }

          const hasKvMessages = Boolean(
            (Array.isArray(composerData?.fullConversationHeadersOnly) && composerData.fullConversationHeadersOnly.length > 0) ||
              (Array.isArray(composerData?.conversation) && composerData.conversation.length > 0)
          );
          const searchBody = String(searchHit?.body || "").trim();
          const rawTitle = String(headObj.name || composerData?.name || searchHit?.title || "").trim();
          // Skip blank ephemeral tabs with no conversation content
          if (!hasKvMessages && !searchBody && !rawTitle) continue;
          if (headObj.isEphemeral && !hasKvMessages && !searchBody) continue;

          const wsId = String(row.workspaceId || headObj.workspaceIdentifier?.id || "").trim();
          const cwd = wsMap.get(wsId) || "";
          const updatedMs =
            Number(row.lastUpdatedAt) ||
            Number(headObj.lastUpdatedAt) ||
            Number(searchHit?.updatedAt) ||
            Number(row.recency) ||
            Number(row.createdAt) ||
            now;
          const ageMs = now - updatedMs;
          const isRunning =
            (composerData?.status === "generating" || composerData?.status === "running") && ageMs < ACTIVE_MTIME_WINDOW_MS;
          const status = isRunning ? "running" : "ready";
          const turns = searchBody ? parseConversationSearchBody(searchBody, { source: "local" }) : [];
          const preview =
            pickPreviewFromTurns(turns) ||
            summarizeTitle(String(composerData?.text || headObj.subtitle || rawTitle || ""), "");
          const title = summarizeTitle(rawTitle || preview, cwd ? `${path.basename(cwd)} · ${sid.slice(0, 8)}` : `Cursor ${sid.slice(0, 8)}`);

          upsertCandidate(sid, {
            sid,
            title,
            isFallbackTitle: !rawTitle,
            cwd,
            projectName: cwd ? path.basename(cwd) : "",
            status,
            mtimeMs: updatedMs,
            sourcePath: dbPath,
            sourceMtimeMs: updatedMs,
            preview,
            extra: {
              source: "cursor_sqlite",
              sessionKind: "local_composer",
              ...(status === "ready" ? { _logTerminalDone: true } : {}),
              _cursorMeta: {
                globalDbPath: dbPath,
                searchDbPath: searchHit?.dbPath || primarySearchDb,
                isCloudAgent: false,
                workspaceId: wsId,
              },
            },
          });
        }
      }

      // 1c. Legacy / fallback cursorDiskKV composerData:* not present in composerHeaders
      if (tables.has("cursorDiskKV")) {
        let kvRows = [];
        try {
          kvRows = db
            .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%' LIMIT ?")
            .all(MAX_SESSIONS_PER_ENGINE);
        } catch {}
        for (const row of kvRows) {
          const sid = String(row.key || "").slice("composerData:".length).trim();
          if (!sid || composerHeaderIds.has(sid) || bySid.has(sid)) continue;
          const raw = typeof row.value === "string" ? row.value : Buffer.from(row.value || "").toString("utf8");
          const data = safeJsonParse(raw, null);
          if (!data || typeof data !== "object" || isDraftOrEmptyComposerId(sid, data)) continue;
          const hasMessages = Boolean(
            (Array.isArray(data.fullConversationHeadersOnly) && data.fullConversationHeadersOnly.length > 0) ||
              (Array.isArray(data.conversation) && data.conversation.length > 0)
          );
          const searchHit = searchIndex.get(sid) || null;
          if (!hasMessages && !String(searchHit?.body || "").trim()) continue;
          const updatedMs = Number(data.lastUpdatedAt || data.createdAt || searchHit?.updatedAt || now);
          const rawTitle = String(data.name || searchHit?.title || "").trim();
          const title = summarizeTitle(rawTitle, `Cursor ${sid.slice(0, 8)}`);
          const preview = summarizeTitle(String(data.text || rawTitle || ""), "");
          upsertCandidate(sid, {
            sid,
            title,
            isFallbackTitle: !rawTitle,
            cwd: "",
            projectName: "",
            status: "ready",
            mtimeMs: updatedMs,
            sourcePath: dbPath,
            sourceMtimeMs: updatedMs,
            preview,
            extra: {
              source: "cursor_sqlite",
              sessionKind: "local_composer",
              _logTerminalDone: true,
              _cursorMeta: {
                globalDbPath: dbPath,
                searchDbPath: searchHit?.dbPath || primarySearchDb,
                isCloudAgent: false,
              },
            },
          });
        }
      }

      // 1d. remoteAgentHeaders table (SSH / WSL / container remote agents)
      if (tables.has("remoteAgentHeaders")) {
        let remoteRows = [];
        try {
          remoteRows = db
            .prepare("SELECT sessionId, hostKey, updatedAtMs, value FROM remoteAgentHeaders ORDER BY updatedAtMs DESC LIMIT ?")
            .all(MAX_SESSIONS_PER_ENGINE);
        } catch {}
        for (const row of remoteRows) {
          const sid = String(row.sessionId || "").trim();
          if (!sid) continue;
          const val = safeJsonParse(row.value, {}) || {};
          const updatedMs = Number(row.updatedAtMs || val.updatedAt || now);
          const rawTitle = String(val.name || val.title || "").trim();
          const hostKey = String(row.hostKey || "").trim();
          const title = summarizeTitle(rawTitle, hostKey ? `${hostKey} · ${sid.slice(0, 8)}` : `Cursor Remote ${sid.slice(0, 8)}`);
          upsertCandidate(sid, {
            sid,
            title,
            isFallbackTitle: !rawTitle,
            cwd: "",
            projectName: hostKey || "",
            status: "ready",
            mtimeMs: updatedMs,
            sourcePath: dbPath,
            sourceMtimeMs: updatedMs,
            preview: summarizeTitle(rawTitle, ""),
            extra: {
              source: "cursor_sqlite",
              sessionKind: "remote_agent",
              _logTerminalDone: true,
              _cursorMeta: {
                globalDbPath: dbPath,
                searchDbPath: primarySearchDb,
                isCloudAgent: isCursorCloudAgentId(sid),
              },
            },
          });
        }
      }
    } catch {
      // Ignore transient errors
    } finally {
      try { db.close(); } catch {}
    }
  }

  // 2. Include any remaining conversations from conversation-search.db (cloud-cache or local with actual content)
  for (const [sid, hit] of searchIndex.entries()) {
    if (bySid.has(sid)) continue;
    const isCloud = hit.source === "cloud-cache" || isCursorCloudAgentId(sid);
    const hasContent = Boolean(hit.title || hit.body.trim());
    if (!hasContent) continue;
    const turns = hit.body ? parseConversationSearchBody(hit.body, { source: hit.source }) : [];
    const preview = pickPreviewFromTurns(turns) || summarizeTitle(hit.title, "");
    const title = summarizeTitle(hit.title || preview, isCloud ? `Grok Build ${sid.slice(0, 11)}` : `Cursor ${sid.slice(0, 8)}`);
    const deeplink = isCloud ? buildCursorDeepLink(sid, { kind: "background-agent" }) : "";
    upsertCandidate(sid, {
      sid,
      title,
      isFallbackTitle: !hit.title,
      cwd: "",
      projectName: "",
      status: "ready",
      mtimeMs: hit.updatedAt || now,
      sourcePath: hit.dbPath,
      sourceMtimeMs: hit.updatedAt || now,
      preview,
      extra: {
        source: "cursor_sqlite",
        sessionKind: isCloud ? "cloud_agent" : "local_composer",
        ...(deeplink ? { deeplink } : {}),
        ...(hit.branches ? { branch: hit.branches } : {}),
        _logTerminalDone: true,
        _cursorMeta: {
          globalDbPath: storage.globalDbPaths[0] || "",
          searchDbPath: hit.dbPath,
          isCloudAgent: isCloud,
          ...(deeplink ? { deeplink } : {}),
        },
      },
    });
  }

  // 3. Scan ~/.cursor/projects/*/agent-transcripts/*.{jsonl,txt} when present
  for (const t of scanTranscriptFiles(storage.cursorDotDir, platform)) {
    if (bySid.has(t.sid)) {
      const prev = bySid.get(t.sid);
      prev.extra._cursorMeta.transcriptPath = t.filePath;
      continue;
    }
    const turns = parseTranscriptJsonl(t.filePath);
    if (turns.length === 0) continue;
    const firstUser = turns.find((x) => x.kind === "user")?.text || "";
    const title = summarizeTitle(firstUser, `Cursor ${t.sid.slice(0, 8)}`);
    upsertCandidate(t.sid, {
      sid: t.sid,
      title,
      isFallbackTitle: !firstUser,
      cwd: "",
      projectName: t.projectSlug || "",
      status: "ready",
      mtimeMs: t.mtimeMs || now,
      sourcePath: t.filePath,
      sourceMtimeMs: t.mtimeMs || now,
      sourceSize: t.size,
      preview: pickPreviewFromTurns(turns),
      extra: {
        source: "cursor_transcript",
        sessionKind: "local_transcript",
        _logTerminalDone: true,
        _cursorMeta: {
          globalDbPath: storage.globalDbPaths[0] || "",
          searchDbPath: storage.searchDbPaths[0] || "",
          transcriptPath: t.filePath,
          isCloudAgent: false,
        },
      },
    });
  }

  return Array.from(bySid.values())
    .filter((item) => matchesCwdFilter(item.cwd, cwdFilter, platform))
    .sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0))
    .slice(0, MAX_SESSIONS_PER_ENGINE)
    .map((item) =>
      buildSessionSummary({
        engine: "cursor",
        sessionId: item.sid,
        title: item.title,
        cwd: item.cwd,
        projectName: item.projectName,
        status: item.status,
        mtimeMs: item.mtimeMs,
        sourcePath: item.sourcePath,
        sourceMtimeMs: item.sourceMtimeMs,
        sourceSize: item.sourceSize,
        preview: item.preview,
        usage: item.usage,
        canReply: false,
        canStop: false,
        extra: item.extra,
      })
    );
}

export function scanCursorSessionIds(homeDir, maxItems = 200, { env = process.env, platform = process.platform } = {}) {
  const limit = Math.max(1, Math.min(Number(maxItems) || 200, 500));
  return scanCursorSessions(homeDir, "", { env, platform })
    .slice(0, limit)
    .map((s) => ({
      engine: "cursor",
      sessionId: s.sessionId,
      cwd: s.cwd || "",
      title: s.title || "",
      updatedAt: s.updatedAt || new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
}

export function loadCursorSessionDetail(
  homeDir,
  rawSid,
  existing = null,
  { collabCtx = null, env = process.env, platform = process.platform } = {}
) {
  const parsedLink = parseCursorDeepLink(rawSid);
  const sid = String(parsedLink?.sessionId || rawSid || "").trim();
  if (!sid) return null;

  const storage = resolveCursorStoragePaths({ homeDir, env, platform });
  const wsMap = buildWorkspacePathMap(storage.workspaceStorageDirs, platform);
  const now = Date.now();
  const fullId = `cursor:${sid}`;

  const globalDbCandidates = [];
  if (existing?._cursorMeta?.globalDbPath) globalDbCandidates.push(existing._cursorMeta.globalDbPath);
  for (const p of storage.globalDbPaths) {
    if (!globalDbCandidates.includes(p)) globalDbCandidates.push(p);
  }
  const searchDbCandidates = [];
  if (existing?._cursorMeta?.searchDbPath) searchDbCandidates.push(existing._cursorMeta.searchDbPath);
  for (const p of storage.searchDbPaths) {
    if (!searchDbCandidates.includes(p)) searchDbCandidates.push(p);
  }

  let title = existing?.title || "";
  let cwd = existing?.cwd || "";
  let projectName = existing?.projectName || "";
  let status = existing?.status || "ready";
  let mtimeMs = Number(existing?.mtimeMs || 0);
  let sourcePath = existing?.sourcePath || "";
  let model = existing?.usage?.model || "";
  let branch = existing?.branch || "";
  let repoUrl = existing?.repoUrl || "";
  let sessionKind = existing?.sessionKind || (isCursorCloudAgentId(sid) ? "cloud_agent" : "local_composer");
  let deeplink = existing?.deeplink || buildCursorDeepLink(sid, { kind: sessionKind });
  let foundAny = Boolean(existing);
  let rawItems = [];

  // 1. Check state.vscdb for cloud agent metadata + rich local composerData/bubbles
  for (const dbPath of globalDbCandidates) {
    const db = openReadOnlySqlite(dbPath);
    if (!db) continue;
    try {
      const tables = getSqliteTables(db);

      // Cloud agent metadata
      if (tables.has("ItemTable")) {
        const cloudAgents = readCloudAgentsFromStateDb(db);
        const match = cloudAgents.find((x) => String(x.agent?.bcId || "").trim() === sid);
        if (match) {
          foundAny = true;
          sessionKind = "cloud_agent";
          deeplink = buildCursorDeepLink(sid, { kind: "background-agent" });
          const { agent, project } = match;
          const ts = Number(agent.lastMessageActivityAtMs || agent.updatedAt || agent.createdAt || 0);
          if (ts > mtimeMs) mtimeMs = ts;
          if (!title || title.startsWith("Grok Build ")) title = String(agent.name || title || "").trim();
          const rawCwd = String(agent.workspaceRootPath || "").trim();
          if (!cwd && isUsableLocalCwd(rawCwd, platform)) cwd = rawCwd;
          if (!projectName) {
            projectName =
              String(project?.name || "").trim() ||
              deriveProjectNameFromRepo(agent.repoUrl || (Array.isArray(agent.repoUrls) ? agent.repoUrls[0] : ""), "");
          }
          status = mapCloudAgentStatus(agent, now);
          if (agent.branchName) branch = String(agent.branchName);
          if (agent.repoUrl) repoUrl = String(agent.repoUrl);
          const mName = String(agent.modelDetails?.modelName || agent.requestedModel?.modelId || "").trim();
          if (mName && mName !== "default") model = mName;
          if (!sourcePath) sourcePath = dbPath;
        }
      }

      // Composer header + cursorDiskKV rich turns
      if (tables.has("composerHeaders")) {
        try {
          const hRow = db
            .prepare("SELECT workspaceId, createdAt, lastUpdatedAt, recency, value FROM composerHeaders WHERE composerId = ?")
            .get(sid);
          if (hRow) {
            foundAny = true;
            const headObj = safeJsonParse(hRow.value, {}) || {};
            const wsId = String(hRow.workspaceId || headObj.workspaceIdentifier?.id || "").trim();
            if (!cwd && wsMap.has(wsId)) cwd = wsMap.get(wsId);
            if (!title && headObj.name) title = String(headObj.name).trim();
            const ts = Number(hRow.lastUpdatedAt || headObj.lastUpdatedAt || hRow.recency || hRow.createdAt || 0);
            if (ts > mtimeMs) mtimeMs = ts;
            if (!sourcePath) sourcePath = dbPath;
          }
        } catch {}
      }

      if (tables.has("cursorDiskKV") && rawItems.length === 0) {
        try {
          const kv = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${sid}`);
          if (kv?.value) {
            foundAny = true;
            const raw = typeof kv.value === "string" ? kv.value : Buffer.from(kv.value).toString("utf8");
            const comp = safeJsonParse(raw, null);
            if (comp) {
              if (!title && comp.name) title = String(comp.name).trim();
              const ts = Number(comp.lastUpdatedAt || comp.createdAt || 0);
              if (ts > mtimeMs) mtimeMs = ts;
              const extracted = extractBubbleTurnsFromComposer(db, sid, comp, cwd);
              if (extracted.rawItems.length > 0) {
                rawItems = extracted.rawItems;
                if (!model && extracted.model) model = extracted.model;
                sourcePath = dbPath;
              }
            }
          }
        } catch {}
      }
    } catch {
      // Ignore transient errors
    } finally {
      try { db.close(); } catch {}
    }
  }

  // 2. Fallback or primary body from transcript file if present
  if (rawItems.length === 0) {
    let transcriptPath = existing?._cursorMeta?.transcriptPath || "";
    if (!transcriptPath && storage.cursorDotDir) {
      const found = scanTranscriptFiles(storage.cursorDotDir, platform).find((x) => x.sid === sid);
      if (found) transcriptPath = found.filePath;
    }
    if (transcriptPath && existsSync(transcriptPath)) {
      const parsed = parseTranscriptJsonl(transcriptPath, cwd);
      if (parsed.length > 0) {
        foundAny = true;
        rawItems = parsed;
        sourcePath = transcriptPath;
      }
    }
  }

  // 3. Fallback / primary body for Cloud Agents & cached local chats from conversation-search.db
  if (rawItems.length === 0) {
    for (const dbPath of searchDbCandidates) {
      const db = openReadOnlySqlite(dbPath);
      if (!db) continue;
      try {
        const tables = getSqliteTables(db);
        if (!tables.has("conversations")) continue;
        const hasFtsContent = tables.has("conversation_fts_content");
        const row = hasFtsContent
          ? db
              .prepare(
                `SELECT c.source, c.title, c.branches, c.updated_at, f.c1 AS body
                   FROM conversations c
                   LEFT JOIN conversation_fts_content f ON f.id = c.fts_rowid
                  WHERE c.id = ?
                  ORDER BY c.updated_at DESC
                  LIMIT 1`
              )
              .get(sid)
          : db
              .prepare("SELECT source, title, branches, updated_at, '' AS body FROM conversations WHERE id = ? ORDER BY updated_at DESC LIMIT 1")
              .get(sid);
        if (row) {
          foundAny = true;
          if (!title && row.title) title = String(row.title).trim();
          if (!branch && row.branches) branch = String(row.branches).trim();
          const ts = Number(row.updated_at || 0);
          if (ts > mtimeMs) mtimeMs = ts;
          if (row.source === "cloud-cache") {
            sessionKind = "cloud_agent";
            deeplink = deeplink || buildCursorDeepLink(sid, { kind: "background-agent" });
          }
          const bodyStr = typeof row.body === "string" ? row.body : "";
          if (bodyStr.trim()) {
            rawItems = parseConversationSearchBody(bodyStr, { source: String(row.source || "") });
            sourcePath = dbPath;
            break;
          }
        }
      } catch {
        // Ignore transient errors
      } finally {
        try { db.close(); } catch {}
      }
    }
  }

  if (!foundAny) return null;

  const timeline = foldTimelineItems(rawItems, {
    maxItems: 0,
    sessionStatus: status,
    cwd,
    collabCtx,
    currentSessionId: fullId,
  });

  if (!title) {
    const firstUser = rawItems.find((x) => x.kind === "user")?.text || "";
    title = summarizeTitle(
      firstUser,
      sessionKind === "cloud_agent" ? `Grok Build ${sid.slice(0, 11)}` : `Cursor ${sid.slice(0, 8)}`
    );
  }
  const preview = pickPreviewFromTurns(rawItems) || existing?.preview || summarizeTitle(title, "");
  const effectiveMtime = mtimeMs || now;

  return buildSessionSummary({
    engine: "cursor",
    sessionId: sid,
    title: summarizeTitle(title, `Cursor ${sid.slice(0, 8)}`),
    cwd,
    projectName: projectName || (cwd ? path.basename(cwd) : ""),
    status,
    mtimeMs: effectiveMtime,
    sourcePath: sourcePath || globalDbCandidates[0] || searchDbCandidates[0] || "",
    sourceMtimeMs: effectiveMtime,
    preview,
    usage: model ? { model } : existing?.usage,
    canReply: Boolean(existing?.canReply),
    canStop: Boolean(existing?.canStop),
    timeline,
    extra: {
      source: "cursor_sqlite",
      sessionKind,
      ...(deeplink ? { deeplink } : {}),
      ...(branch ? { branch } : {}),
      ...(repoUrl ? { repoUrl } : {}),
      ...(status === "ready" ? { _logTerminalDone: true } : {}),
      _cursorMeta: {
        globalDbPath: globalDbCandidates[0] || "",
        searchDbPath: searchDbCandidates[0] || "",
        isCloudAgent: sessionKind === "cloud_agent",
        ...(deeplink ? { deeplink } : {}),
      },
    },
  });
}
