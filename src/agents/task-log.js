import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { sanitizeSensitiveText } from "./store.js";

const SAFE_LOG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * Redact common credential/token shapes in CLI arguments and streaming log lines.
 */
export function sanitizeLogText(value) {
  return sanitizeSensitiveText(value)
    .replace(/\b(Bearer\s+)[^\s"'`]+/gi, "$1[REDACTED]")
    .replace(/((?:--?(?:api[-_]?key|token|secret|secret[-_]?key|password|csrf[-_]?token)|\b(?:api[-_]?key|token|secret|secret[-_]?key|password|csrf[-_]?token))\s*[=:]\s*)(?:Bearer\s+)?("[^"]*"|'[^']*'|[^\s]+)/gi, "$1[REDACTED]")
    .replace(/\b(sk-(?:ant|proj|or-v1|live|test)?[A-Za-z0-9_-]{12,})\b/g, "[REDACTED]");
}

/**
 * Resolve the target `~/.local-mcp/logs/tasks/<taskId>.log` file path when logging is backed
 * by an AgentStore or explicit homeDir/logDir override. Returns empty string for ephemeral mock stores.
 */
export function resolveTaskLogPath({ taskId, store = null, homeDir = "", logDir = "" } = {}) {
  const cleanId = String(taskId || "").trim();
  if (!cleanId || !SAFE_LOG_ID_RE.test(cleanId)) return "";
  if (typeof store?.resolveTaskLogPath === "function") {
    try {
      return store.resolveTaskLogPath(cleanId);
    } catch {
      // Fall through if a test store rejects non-hex synthetic IDs.
    }
  }
  const explicitDir = String(logDir || store?.taskLogsDir || process.env.LOCAL_MCP_TASK_LOGS_DIR || "").trim();
  if (explicitDir) {
    return path.join(path.resolve(explicitDir), `${cleanId}.log`);
  }
  const cleanHome = String(homeDir || store?.homeDir || "").trim();
  if (cleanHome) {
    return path.join(path.resolve(cleanHome), ".local-mcp", "logs", "tasks", `${cleanId}.log`);
  }
  return "";
}

function formatArgForLog(arg) {
  const text = sanitizeLogText(String(arg ?? ""));
  if (text.length > 500) {
    return `${text.slice(0, 480)}...(+${text.length - 480} chars)`;
  }
  return /\s/.test(text) || text === "" ? JSON.stringify(text) : text;
}

function formatStampedLines(stream, text) {
  const clean = sanitizeLogText(String(text || ""));
  if (!clean) return "";
  const ts = new Date().toISOString();
  const normalized = clean.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const hasTrailingNl = normalized.endsWith("\n");
  const lines = (hasTrailingNl ? normalized.slice(0, -1) : normalized).split("\n");
  return `${lines.map((line) => `[${ts}] [${stream}] ${line}`).join("\n")}\n`;
}

/**
 * Append a single timestamped lifecycle event line (`start`, `cmd`, `error`, `cancel`, `exit`) to disk.
 */
export function appendTaskLogEvent(logPath, tag, detail = "") {
  if (!logPath) return false;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    const ts = new Date().toISOString();
    const cleanDetail = sanitizeLogText(String(detail || "")).replace(/\r?\n/g, " ").trim();
    const line = cleanDetail ? `[${ts}] [${tag}] ${cleanDetail}\n` : `[${ts}] [${tag}]\n`;
    appendFileSync(logPath, line, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a zero-FD-leak streaming disk logger for headless CLI background tasks.
 * Each write flushes immediately via appendFileSync so mid-run kills never lose buffered output.
 */
export function createTaskDiskLogger({
  taskId,
  bin = "",
  args = [],
  cwd = "",
  store = null,
  homeDir = "",
  logDir = "",
  transport = "",
} = {}) {
  const logPath = resolveTaskLogPath({ taskId, store, homeDir, logDir });
  if (!logPath) {
    return {
      logPath: "",
      logStart() {},
      writeChunk() {},
      logEvent() {},
      logExit() {},
    };
  }

  let closed = false;
  const writeRaw = (chunk) => {
    if (!chunk) return;
    try {
      mkdirSync(path.dirname(logPath), { recursive: true });
      appendFileSync(logPath, chunk, "utf8");
    } catch {
      // Never crash child spawning on disk write failure.
    }
  };

  return {
    logPath,
    logStart({ pid = null } = {}) {
      const startParts = [
        `taskId=${taskId}`,
        transport ? `transport=${transport}` : "",
        Number.isInteger(pid) && pid > 0 ? `pid=${pid}` : "pid=null",
        cwd ? `cwd=${cwd}` : "",
      ].filter(Boolean);
      const ts = new Date().toISOString();
      const cmdArgs = (Array.isArray(args) ? args : []).map(formatArgForLog).join(" ");
      const header =
        `[${ts}] [start] ${startParts.join(" ")}\n` +
        `[${ts}] [cmd] ${formatArgForLog(bin)}${cmdArgs ? ` ${cmdArgs}` : ""}\n`;
      writeRaw(header);
    },
    writeChunk(stream, text) {
      if (!text) return;
      writeRaw(formatStampedLines(stream || "stdout", text));
    },
    logEvent(tag, detail = "") {
      appendTaskLogEvent(logPath, tag, detail);
    },
    logExit({ code = null, signal = null } = {}) {
      if (closed) return;
      closed = true;
      const codeStr = code === null || code === undefined ? "null" : String(code);
      const sigStr = signal ? String(signal) : "none";
      appendTaskLogEvent(logPath, "exit", `code=${codeStr} signal=${sigStr}`);
    },
  };
}

/**
 * Read the tail lines from a task disk log file for post-mortem failure/cancel reporting.
 */
export function readTaskLogTail(logPath, { maxLines = 25, maxChars = 2000 } = {}) {
  const target = String(logPath || "").trim();
  if (!target || !existsSync(target)) return "";
  try {
    const st = statSync(target);
    if (!st.isFile() || st.size === 0) return "";
    const content = sanitizeLogText(readFileSync(target, "utf8"));
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    if (lines.length === 0) return "";
    const tail = lines.slice(-Math.max(1, maxLines)).join("\n");
    if (tail.length <= maxChars) return tail;
    return `... (truncated)\n${tail.slice(-(Math.max(100, maxChars - 16)))}`;
  } catch {
    return "";
  }
}

export function resolveDefaultTaskLogsDir(homeDir = os.homedir()) {
  return path.join(homeDir || os.homedir(), ".local-mcp", "logs", "tasks");
}
