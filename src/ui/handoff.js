import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const HANDOFF_SHORTCUT_PREFIX = "↪ @handoff/";
export const HANDOFF_SHORTCUT_RE = /^\s*(?:↪\s*)?@handoff\/([a-zA-Z0-9_-]{6,32})\s*(?:\r?\n|$)/i;
export const HANDOFF_REF_RE = /^(?:@handoff\/|handoff:\/\/|hof_)?([a-zA-Z0-9_-]{6,40})$/i;

export function resolveDefaultHandoffDir(homeDir = os.homedir()) {
  return path.join(homeDir || os.homedir(), ".local-mcp", "handoffs");
}

export function isHandoffAnchorRef(raw) {
  const s = String(raw || "").trim();
  return /^(?:@handoff\/|handoff:\/\/|hof_)/i.test(s);
}

export function normalizeHandoffRef(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.replace(/^@handoff\//i, "").replace(/^handoff:\/\//i, "").trim();
}

export function formatNativeShortcutPrompt(shortId, userPrompt) {
  const sid = String(shortId || "").trim();
  const body = String(userPrompt || "").trim();
  if (!sid) return body;
  return `${HANDOFF_SHORTCUT_PREFIX}${sid}\n${body}`;
}

export function stripLeadingHandoffShortcut(text) {
  const raw = String(text ?? "");
  const m = raw.match(HANDOFF_SHORTCUT_RE);
  if (!m) {
    return { matched: false, shortId: "", text: raw };
  }
  return {
    matched: true,
    shortId: m[1],
    text: raw.slice(m[0].length),
  };
}

export function supportsProtocolContextHook(engine = "", probe = null) {
  const eng = String(engine || "").trim().toLowerCase();
  if (!eng) return false;
  if (eng.startsWith("acp:") || eng === "acp") return true;
  if (probe && typeof probe === "object") {
    if (String(probe.transport || "").toLowerCase() === "acp") return true;
    if (probe.supportsContextHook === true || probe.protocolContextBlocks === true) return true;
  }
  return false;
}

export function collectWorkspaceGitSnapshot(cwd = "") {
  const dir = String(cwd || "").trim();
  if (!dir || !existsSync(dir)) {
    return { cwd: dir, agentsMdPath: "", git: { head: "", branch: "", diffStat: "" } };
  }
  let agentsMdPath = "";
  for (const cand of ["AGENTS.md", "CLAUDE.md", "GUIDE.md"]) {
    const full = path.join(dir, cand);
    if (existsSync(full)) {
      agentsMdPath = full;
      break;
    }
  }
  const runGit = (args) => {
    try {
      return String(
        execFileSync("git", args, {
          cwd: dir,
          encoding: "utf8",
          windowsHide: true,
          timeout: 1500,
          stdio: ["ignore", "pipe", "ignore"],
        }) || ""
      ).trim();
    } catch {
      return "";
    }
  };
  const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = runGit(["log", "-1", "--format=%h %s"]);
  const diffStat = runGit(["diff", "--stat"]).slice(0, 1200);
  return {
    cwd: dir,
    agentsMdPath,
    git: { head, branch, diffStat },
  };
}

/**
 * Reuses normalized session turns/timeline directly into standard ACP user/assistant
 * paired messages, stripping noisy intermediate tool dumps without inventing commentary.
 */
export function extractPairedAcpMessages(detail, { maxPairs = 24, maxTotalChars = 28000 } = {}) {
  const rawItems = Array.isArray(detail?.timeline) && detail.timeline.length > 0
    ? detail.timeline
    : Array.isArray(detail?.turns)
    ? detail.turns
    : [];

  const cleanMsgs = [];
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const kind = String(item.kind || item.role || "").toLowerCase();
    if (kind === "process_group" || kind === "tool_group" || kind === "tool" || kind === "thinking" || kind === "handoff_divider") {
      continue;
    }
    const role = kind === "user" ? "user" : kind === "assistant" || kind === "planner" || kind === "model" ? "assistant" : "";
    if (!role) continue;
    let rawText = String(item.text || item.content || "").trim();
    if (!rawText) continue;
    if (role === "user") {
      const stripped = stripLeadingHandoffShortcut(rawText);
      rawText = stripped.text.trim();
      if (!rawText) continue;
    }
    const clipped = rawText.length > 4000 ? `${rawText.slice(0, 3980)}\n...[truncated]` : rawText;
    // Merge adjacent same-role text entries cleanly so user/assistant pairing stays crisp
    const prev = cleanMsgs[cleanMsgs.length - 1];
    if (prev && prev.role === role) {
      prev.content[0].text = `${prev.content[0].text}\n\n${clipped}`.slice(0, 5000);
    } else {
      cleanMsgs.push({
        role,
        content: [{ type: "text", text: clipped }],
        ...(item.time ? { time: String(item.time) } : {}),
      });
    }
  }

  // Keep tail within maxPairs * 2 messages and maxTotalChars budget
  const maxMsgs = Math.max(2, Number(maxPairs || 24) * 2);
  let tail = cleanMsgs.slice(-maxMsgs);
  let totalChars = tail.reduce((acc, m) => acc + String(m.content?.[0]?.text || "").length, 0);
  while (tail.length > 2 && totalChars > maxTotalChars) {
    const removed = tail.shift();
    totalChars -= String(removed?.content?.[0]?.text || "").length;
  }
  return tail;
}

export function renderHandoffMarkdown(snapshot) {
  const ws = snapshot.workspace || {};
  const git = ws.git || {};
  const lines = [
    `# Cross-Engine Context Handoff (@handoff/${snapshot.shortId})`,
    "",
    `- Handoff ID: \`${snapshot.handoffId}\``,
    `- Source: \`${snapshot.source?.engine || "unknown"}:${snapshot.source?.sessionId || ""}\``,
    `- Target: \`${snapshot.target?.engine || "auto"}\`${snapshot.target?.model ? ` (${snapshot.target.model})` : ""}`,
    `- Created At: ${snapshot.createdAt}`,
    ...(ws.cwd ? [`- Workspace CWD: \`${ws.cwd}\``] : []),
    ...(ws.agentsMdPath ? [`- Workspace Guide: \`${ws.agentsMdPath}\``] : []),
    ...(git.branch || git.head ? [`- Git HEAD: \`${git.branch || ""}${git.head ? ` @ ${git.head}` : ""}\``] : []),
  ];
  if (git.diffStat) {
    lines.push("", "## Git Diff Stat", "```text", git.diffStat, "```");
  }
  lines.push("", "## Paired Conversation Context");
  for (const msg of snapshot.messages || []) {
    const roleTitle = msg.role === "user" ? "User" : "Assistant";
    const text = String(msg.content?.[0]?.text || "").trim();
    lines.push("", `### ${roleTitle}`, text);
  }
  lines.push("");
  return lines.join("\n");
}

export function createHandoffSnapshot({
  handoffDir = resolveDefaultHandoffDir(),
  fromSession = {},
  detail = null,
  targetEngine = "",
  targetModel = "",
  deliveryMode = "shortcut",
  chainId = "",
} = {}) {
  const hex = randomBytes(6).toString("hex");
  const handoffId = `hof_${hex}`;
  const shortId = hex.slice(0, 8);
  const createdAt = new Date().toISOString();
  const cwd = String(fromSession.cwd || detail?.cwd || "").trim();
  const workspace = collectWorkspaceGitSnapshot(cwd);
  const messages = extractPairedAcpMessages(detail || fromSession);

  const snapshot = {
    schemaVersion: "acp-handoff-v1",
    handoffId,
    shortId,
    shortcut: `@handoff/${shortId}`,
    chainId: String(chainId || ""),
    deliveryMode: deliveryMode === "hook" ? "hook" : "shortcut",
    createdAt,
    source: {
      engine: String(fromSession.engine || detail?.engine || "").trim(),
      sessionId: String(fromSession.sessionId || detail?.sessionId || "").trim(),
      sessionKey: String(fromSession.id || detail?.id || "").trim(),
      title: String(fromSession.title || detail?.title || "").trim(),
    },
    target: {
      engine: String(targetEngine || "").trim(),
      model: String(targetModel || "").trim(),
    },
    workspace,
    pairCount: Math.ceil(messages.length / 2),
    messages,
  };

  mkdirSync(handoffDir, { recursive: true });
  const jsonPath = path.join(handoffDir, `${handoffId}.json`);
  const mdPath = path.join(handoffDir, `${handoffId}.md`);
  writeFileSync(jsonPath, JSON.stringify(snapshot, null, 2), "utf8");
  writeFileSync(mdPath, renderHandoffMarkdown(snapshot), "utf8");

  return {
    snapshot,
    handoffId,
    shortId,
    jsonPath,
    mdPath,
  };
}

export function readHandoffSnapshot(ref, { handoffDir = resolveDefaultHandoffDir() } = {}) {
  const token = normalizeHandoffRef(ref);
  if (!token || !existsSync(handoffDir)) return null;
  const directCandidates = [
    path.join(handoffDir, `${token}.json`),
    path.join(handoffDir, `hof_${token}.json`),
  ];
  for (const file of directCandidates) {
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        return { ...parsed, jsonPath: file, mdPath: file.replace(/\.json$/i, ".md") };
      } catch {
        return null;
      }
    }
  }
  try {
    const entries = readdirSync(handoffDir);
    const low = token.toLowerCase();
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const stem = name.slice(0, -5).toLowerCase();
      if (stem === low || stem === `hof_${low}` || stem.startsWith(`hof_${low}`)) {
        const file = path.join(handoffDir, name);
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        return { ...parsed, jsonPath: file, mdPath: file.replace(/\.json$/i, ".md") };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function buildAcpHandoffPromptBlocks(snapshot, userPrompt) {
  const compact = {
    schemaVersion: snapshot.schemaVersion,
    handoffId: snapshot.handoffId,
    shortId: snapshot.shortId,
    source: snapshot.source,
    workspace: snapshot.workspace,
    messages: snapshot.messages,
  };
  return [
    {
      type: "resource",
      resource: {
        uri: `localmcp://handoff/${snapshot.shortId}`,
        mimeType: "application/json",
        text: JSON.stringify(compact),
      },
    },
    {
      type: "text",
      text: String(userPrompt || "").trim(),
    },
  ];
}

export function initSessionChainsTable(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_chains (
      id TEXT PRIMARY KEY,
      chain_id TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 1,
      prev_engine TEXT NOT NULL,
      prev_session_id TEXT NOT NULL,
      prev_session_key TEXT NOT NULL,
      next_engine TEXT NOT NULL,
      next_session_id TEXT NOT NULL,
      next_session_key TEXT NOT NULL,
      next_model TEXT NOT NULL DEFAULT '',
      handoff_id TEXT NOT NULL,
      short_id TEXT NOT NULL,
      delivery_mode TEXT NOT NULL DEFAULT 'shortcut',
      cwd TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_chains_chain ON session_chains(chain_id, seq ASC);
    CREATE INDEX IF NOT EXISTS idx_session_chains_prev ON session_chains(prev_session_key);
    CREATE INDEX IF NOT EXISTS idx_session_chains_next ON session_chains(next_session_key);
    CREATE INDEX IF NOT EXISTS idx_session_chains_short ON session_chains(short_id);
  `);
}

function rowToChainLink(row) {
  if (!row) return null;
  return {
    id: row.id,
    chainId: row.chain_id,
    seq: Number(row.seq) || 1,
    prevEngine: row.prev_engine || "",
    prevSessionId: row.prev_session_id || "",
    prevSessionKey: row.prev_session_key || "",
    nextEngine: row.next_engine || "",
    nextSessionId: row.next_session_id || "",
    nextSessionKey: row.next_session_key || "",
    nextModel: row.next_model || "",
    handoffId: row.handoff_id || "",
    shortId: row.short_id || "",
    deliveryMode: row.delivery_mode || "shortcut",
    cwd: row.cwd || "",
    createdAt: row.created_at || "",
  };
}

function summarizeChainLinks(chainId, links) {
  if (!Array.isArray(links) || links.length === 0) return null;
  const ordered = [...links].sort((a, b) => a.seq - b.seq);
  const allKeys = [];
  const pushKey = (k) => {
    if (k && !allKeys.includes(k)) allKeys.push(k);
  };
  for (const lk of ordered) {
    pushKey(lk.prevSessionKey);
    pushKey(lk.nextSessionKey);
  }
  return {
    chainId,
    links: ordered,
    headSessionKey: ordered[0].prevSessionKey,
    tailSessionKey: ordered[ordered.length - 1].nextSessionKey,
    allSessionKeys: allKeys,
  };
}

export function createSessionChainsRepository(db) {
  initSessionChainsTable(db);

  const stmtFindChainByKey = db.prepare(
    "SELECT chain_id FROM session_chains WHERE prev_session_key = ? OR next_session_key = ? ORDER BY seq DESC LIMIT 1"
  );
  const stmtListByChain = db.prepare("SELECT * FROM session_chains WHERE chain_id = ? ORDER BY seq ASC");
  const stmtNextSeq = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM session_chains WHERE chain_id = ?");
  const stmtFindByRef = db.prepare(
    "SELECT * FROM session_chains WHERE handoff_id = ? OR lower(short_id) = lower(?) LIMIT 1"
  );

  function getChainForSession(sessionKey) {
    const key = String(sessionKey || "").trim();
    if (!key) return null;
    const hit = stmtFindChainByKey.get(key, key);
    if (!hit?.chain_id) return null;
    const links = stmtListByChain.all(hit.chain_id).map(rowToChainLink);
    return summarizeChainLinks(hit.chain_id, links);
  }

  function appendLink(input = {}) {
    const prevSessionKey = String(input.prevSessionKey || "").trim();
    const nextSessionKey = String(input.nextSessionKey || "").trim();
    if (!prevSessionKey || !nextSessionKey) {
      throw new Error("prevSessionKey and nextSessionKey are required.");
    }
    const existing = getChainForSession(prevSessionKey);
    const chainId = String(input.chainId || existing?.chainId || `chn_${randomBytes(6).toString("hex")}`).trim();
    const seq = Number(stmtNextSeq.get(chainId)?.next_seq || 1);
    const id = `lnk_${randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO session_chains (
        id, chain_id, seq, prev_engine, prev_session_id, prev_session_key,
        next_engine, next_session_id, next_session_key, next_model,
        handoff_id, short_id, delivery_mode, cwd, created_at
      ) VALUES (
        @id, @chain_id, @seq, @prev_engine, @prev_session_id, @prev_session_key,
        @next_engine, @next_session_id, @next_session_key, @next_model,
        @handoff_id, @short_id, @delivery_mode, @cwd, @created_at
      )
    `).run({
      id,
      chain_id: chainId,
      seq,
      prev_engine: String(input.prevEngine || "").trim(),
      prev_session_id: String(input.prevSessionId || "").trim(),
      prev_session_key: prevSessionKey,
      next_engine: String(input.nextEngine || "").trim(),
      next_session_id: String(input.nextSessionId || "").trim(),
      next_session_key: nextSessionKey,
      next_model: String(input.nextModel || "").trim(),
      handoff_id: String(input.handoffId || "").trim(),
      short_id: String(input.shortId || "").trim(),
      delivery_mode: String(input.deliveryMode || "shortcut").trim(),
      cwd: String(input.cwd || "").trim(),
      created_at: now,
    });
    const chain = getChainForSession(nextSessionKey);
    const link = chain?.links?.find((l) => l.id === id) || null;
    return { chain, link };
  }

  function findByHandoffRef(ref) {
    const clean = normalizeHandoffRef(ref);
    if (!clean) return null;
    return rowToChainLink(stmtFindByRef.get(clean, clean));
  }

  return {
    appendLink,
    getChainForSession,
    findByHandoffRef,
  };
}

export function createInMemorySessionChainsRepository() {
  const links = [];

  function getChainForSession(sessionKey) {
    const key = String(sessionKey || "").trim();
    if (!key) return null;
    const hit = links.find((l) => l.prevSessionKey === key || l.nextSessionKey === key);
    if (!hit) return null;
    return summarizeChainLinks(
      hit.chainId,
      links.filter((l) => l.chainId === hit.chainId)
    );
  }

  function appendLink(input = {}) {
    const prevSessionKey = String(input.prevSessionKey || "").trim();
    const nextSessionKey = String(input.nextSessionKey || "").trim();
    if (!prevSessionKey || !nextSessionKey) {
      throw new Error("prevSessionKey and nextSessionKey are required.");
    }
    const existing = getChainForSession(prevSessionKey);
    const chainId = String(input.chainId || existing?.chainId || `chn_${randomBytes(6).toString("hex")}`).trim();
    const seq = links.filter((l) => l.chainId === chainId).length + 1;
    const link = {
      id: `lnk_${randomBytes(6).toString("hex")}`,
      chainId,
      seq,
      prevEngine: String(input.prevEngine || "").trim(),
      prevSessionId: String(input.prevSessionId || "").trim(),
      prevSessionKey,
      nextEngine: String(input.nextEngine || "").trim(),
      nextSessionId: String(input.nextSessionId || "").trim(),
      nextSessionKey,
      nextModel: String(input.nextModel || "").trim(),
      handoffId: String(input.handoffId || "").trim(),
      shortId: String(input.shortId || "").trim(),
      deliveryMode: String(input.deliveryMode || "shortcut").trim(),
      cwd: String(input.cwd || "").trim(),
      createdAt: new Date().toISOString(),
    };
    links.push(link);
    return { chain: getChainForSession(nextSessionKey), link };
  }

  function findByHandoffRef(ref) {
    const clean = normalizeHandoffRef(ref).toLowerCase();
    if (!clean) return null;
    return (
      links.find((l) => l.handoffId.toLowerCase() === clean || l.shortId.toLowerCase() === clean) || null
    );
  }

  return {
    appendLink,
    getChainForSession,
    findByHandoffRef,
  };
}
