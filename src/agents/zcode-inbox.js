import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_ZCODE_INBOX_STALE_MS = 15_000;
export const DEFAULT_ZCODE_INBOX_WAIT_MS = 4_000;

function isPidAliveDefault(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

const JSON_RETRY_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function readJsonSafe(filePath) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const raw = readFileSync(filePath, "utf8");
      if (!raw.trim() && attempt < 2) {
        Atomics.wait(JSON_RETRY_WAIT_BUF, 0, 0, 12);
        continue;
      }
      return JSON.parse(raw);
    } catch {
      if (attempt < 2 && existsSync(filePath)) {
        Atomics.wait(JSON_RETRY_WAIT_BUF, 0, 0, 12);
        continue;
      }
      return null;
    }
  }
  return null;
}

export function resolveEngineInboxRoot(engine = "zcode", inboxRootOverride, homeDir = os.homedir()) {
  const cleanEngine = String(engine || "zcode").trim().toLowerCase();
  if (inboxRootOverride !== undefined) {
    const clean = String(inboxRootOverride || "").trim();
    return clean ? path.resolve(clean) : "";
  }
  if (cleanEngine === "zcode") {
    const envRoot = String(process.env.ZCODE_INBOX_ROOT || "").trim();
    if (envRoot) return path.resolve(envRoot);
    return path.join(homeDir || os.homedir(), ".zcode", "mesh-inbox");
  }
  const envGeneric = String(process.env.LOCALMCP_MESH_INBOX_ROOT || "").trim();
  if (envGeneric) return path.join(path.resolve(envGeneric), cleanEngine);
  return path.join(homeDir || os.homedir(), ".local-mcp", "mesh-inbox", cleanEngine);
}

export function resolveZCodeInboxRoot(inboxRootOverride, homeDir = os.homedir()) {
  return resolveEngineInboxRoot("zcode", inboxRootOverride, homeDir);
}

export function normalizeEngineSessionId(engine, raw) {
  const cleanEngine = String(engine || "zcode").trim().toLowerCase();
  const re = new RegExp(`^${cleanEngine}:`, "i");
  return String(raw || "").trim().replace(re, "").trim();
}

export function normalizeZCodeSessionId(raw) {
  return normalizeEngineSessionId("zcode", raw);
}

export function readArmedEngineSession(
  engine,
  sessionId,
  { inboxRoot, homeDir = os.homedir(), staleMs = DEFAULT_ZCODE_INBOX_STALE_MS, nowMs = Date.now(), isAliveFn = isPidAliveDefault } = {}
) {
  const cleanId = normalizeEngineSessionId(engine, sessionId);
  const root = resolveEngineInboxRoot(engine, inboxRoot, homeDir);
  if (!cleanId || !root) return null;
  const armedPath = path.join(root, cleanId, "armed.json");
  if (!existsSync(armedPath)) return null;
  const armed = readJsonSafe(armedPath);
  if (!armed || armed.session !== cleanId || !isAliveFn(Number(armed.pid))) return null;
  const heartbeatAt = Number(armed.heartbeatAt || 0);
  if (!heartbeatAt || nowMs - heartbeatAt > staleMs) return null;
  return {
    engine: String(engine || "zcode").trim().toLowerCase(),
    session: cleanId,
    pid: Number(armed.pid),
    heartbeatAt,
    startedAt: String(armed.startedAt || ""),
    workspace: String(armed.workspace || ""),
    armedPath,
  };
}

export function readArmedZCodeSession(sessionId, opts = {}) {
  return readArmedEngineSession("zcode", sessionId, opts);
}

export function listArmedEngineSessions(
  engine,
  {
    inboxRoot,
    homeDir = os.homedir(),
    staleMs = DEFAULT_ZCODE_INBOX_STALE_MS,
    nowMs = Date.now(),
    isAliveFn = isPidAliveDefault,
  } = {}
) {
  const root = resolveEngineInboxRoot(engine, inboxRoot, homeDir);
  if (!root || !existsSync(root)) return [];
  const results = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const armed = readArmedEngineSession(engine, entry.name, { inboxRoot: root, staleMs, nowMs, isAliveFn });
      if (armed) results.push(armed);
    }
  } catch {
    return [];
  }
  results.sort((a, b) => b.heartbeatAt - a.heartbeatAt);
  return results;
}

export function listArmedZCodeSessions(opts = {}) {
  return listArmedEngineSessions("zcode", opts);
}

export async function deliverEngineInboxMessage(
  engine,
  {
    sessionId,
    from = "localmcp",
    title = "Agent Notification",
    body = "",
    mode = "send",
    inboxRoot,
    homeDir = os.homedir(),
    staleMs = DEFAULT_ZCODE_INBOX_STALE_MS,
    waitMs = DEFAULT_ZCODE_INBOX_WAIT_MS,
    isAliveFn = isPidAliveDefault,
  } = {}
) {
  const cleanId = normalizeEngineSessionId(engine, sessionId);
  const root = resolveEngineInboxRoot(engine, inboxRoot, homeDir);
  const cleanBody = String(body || "");
  if (!cleanId || !root || !cleanBody.trim()) {
    return { ok: false, reason: "invalid_arguments" };
  }
  const armed = readArmedEngineSession(engine, cleanId, { inboxRoot: root, staleMs, isAliveFn });
  if (!armed) {
    return { ok: false, reason: "not_armed" };
  }

  const sessionDir = path.join(root, cleanId);
  const inboxDir = path.join(sessionDir, "inbox");
  const receivedDir = path.join(sessionDir, "received");
  mkdirSync(inboxDir, { recursive: true });

  const cleanMode = String(mode || "send").trim().toLowerCase();
  const priority = cleanMode === "steer" || cleanMode === "interrupt" ? "high" : "normal";
  const id = `msg_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const envelope = {
    v: 1,
    engine: String(engine || "zcode").trim().toLowerCase(),
    id,
    from: String(from || "localmcp").trim(),
    to: cleanId,
    title: String(title || "Agent Notification").trim(),
    body: cleanBody,
    mode: cleanMode || "send",
    priority,
    sentAt: new Date().toISOString(),
  };

  const finalPath = path.join(inboxDir, `${id}.json`);
  const tempPath = path.join(inboxDir, `${id}.json.tmp`);
  writeFileSync(tempPath, JSON.stringify(envelope), "utf8");
  renameSync(tempPath, finalPath);

  const receivedPath = path.join(receivedDir, `${id}.json`);
  const maxWait = Math.max(0, Number(waitMs) || 0);
  const deadline = Date.now() + maxWait;
  while (Date.now() <= deadline) {
    if (existsSync(receivedPath)) {
      const receipt = readJsonSafe(receivedPath);
      return {
        ok: true,
        status: "delivered",
        id,
        sessionId: cleanId,
        watcherPid: armed.pid,
        receivedAt: receipt?.receivedAt || null,
      };
    }
    if (!isAliveFn(armed.pid)) {
      return {
        ok: true,
        status: "queued",
        id,
        sessionId: cleanId,
        watcherPid: armed.pid,
        note: "watcher_exited_before_receipt",
      };
    }
    if (maxWait === 0 || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    ok: true,
    status: "queued",
    id,
    sessionId: cleanId,
    watcherPid: armed.pid,
  };
}

export async function deliverZCodeInboxMessage(opts = {}) {
  return deliverEngineInboxMessage("zcode", opts);
}
