import { spawn } from "node:child_process";

import { childEnvironment } from "../../core/config.js";
import { killProcessTree, resolveCliInvocation } from "../process-utils.js";
import { sanitizeSensitiveText } from "../store.js";
import { appendTaskLogEvent } from "../task-log.js";

const DEFAULT_LINE_CAP_BYTES = 64 * 1024 * 1024;
const STDERR_TAIL_LIMIT = 8192;

/**
 * Create a clean bidirectional JSONL subprocess transport supporting both
 * JSON-RPC 2.0 (`id` + `method`) and typed command/event (`type` + `id`) protocols.
 */
export function createJsonlRpcProcess({
  bin,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  spawnImpl = null,
  diagnosticName = "JSONL-RPC",
  defaultTimeoutMs = 30_000,
  maxLineBytes = DEFAULT_LINE_CAP_BYTES,
  onNotification = null,
  onRequest = null,
  onEvent = null,
  onExit = null,
  logPath = "",
} = {}) {
  const resolved = resolveCliInvocation(bin, args, childEnvironment(env));
  const child =
    typeof spawnImpl === "function"
      ? spawnImpl({ command: resolved.bin, args: resolved.args, cwd, env: resolved.env })
      : spawn(resolved.bin, resolved.args, {
          cwd,
          shell: false,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: resolved.env,
        });

  if (!child?.stdin || !child?.stdout) {
    throw new Error(`${diagnosticName} process spawned without stdio pipes.`);
  }

  let nextId = 1;
  let closed = false;
  let exited = false;
  let closingPromise = null;
  let stderrTail = "";
  let buffer = "";
  const pending = new Map();

  function recordLog(tag, detail) {
    if (logPath) appendTaskLogEvent(logPath, tag, detail);
  }

  function writeMessage(payload) {
    if (closed || exited || !child.stdin?.writable) {
      throw new Error(`${diagnosticName} transport is closed.`);
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function failAllPending(error) {
    for (const [key, item] of pending.entries()) {
      pending.delete(key);
      if (item.timer) clearTimeout(item.timer);
      item.reject(error);
    }
  }

  async function handleParsedMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

    // 1. JSON-RPC response (`id` + `result`/`error` without `method`)
    if (msg.id !== undefined && msg.method === undefined && msg.type !== "response") {
      const item = pending.get(String(msg.id));
      if (item) {
        pending.delete(String(msg.id));
        if (item.timer) clearTimeout(item.timer);
        if (msg.error) {
          const err = new Error(String(msg.error?.message || msg.error || `${diagnosticName} RPC error`));
          err.code = msg.error?.code;
          err.data = msg.error?.data;
          item.reject(err);
        } else {
          item.resolve(msg.result);
        }
        return;
      }
    }

    // 2. Typed RPC response (`type: "response"`, e.g. Pi `--mode rpc`)
    if (msg.type === "response" && msg.id !== undefined) {
      const item = pending.get(String(msg.id));
      if (item) {
        pending.delete(String(msg.id));
        if (item.timer) clearTimeout(item.timer);
        if (msg.success === false) {
          item.reject(new Error(String(msg.error || `${msg.command || "command"} failed`)));
        } else {
          item.resolve(msg.data !== undefined ? msg.data : msg);
        }
        return;
      }
    }

    // 3. Inbound JSON-RPC request (`method` + `id` without typed event discriminator)
    if (typeof msg.method === "string" && msg.id !== undefined && !msg.type) {
      try {
        const result = typeof onRequest === "function" ? await onRequest(msg.method, msg.params, msg.id) : {};
        if (!closed && !exited && child.stdin?.writable) {
          writeMessage({ id: msg.id, result: result === undefined ? {} : result });
        }
      } catch (err) {
        if (!closed && !exited && child.stdin?.writable) {
          writeMessage({
            id: msg.id,
            error: {
              code: err?.code ?? -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
      return;
    }

    // 4. JSON-RPC notification (`method` without `id`)
    if (typeof msg.method === "string") {
      if (typeof onNotification === "function") {
        onNotification(msg.method, msg.params);
      }
      if (typeof onEvent === "function") {
        onEvent(msg);
      }
      return;
    }

    // 5. General typed event (e.g. Pi events)
    if (typeof onEvent === "function") {
      onEvent(msg);
    }
  }

  function processChunk(chunk) {
    buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    if (Buffer.byteLength(buffer, "utf8") > maxLineBytes && !buffer.includes("\n")) {
      const err = new Error(`${diagnosticName} output line exceeded ${maxLineBytes} bytes`);
      buffer = "";
      void close(err);
      return;
    }
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const rawLine = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      const trimmed = rawLine.replace(/\r$/, "").trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      void handleParsedMessage(parsed).catch((err) => {
        recordLog("rpc_error", err instanceof Error ? err.message : String(err));
      });
    }
  }

  child.stdout.on("data", processChunk);
  child.stderr?.on("data", (chunk) => {
    const clean = sanitizeSensitiveText(String(chunk || ""));
    stderrTail = `${stderrTail}${clean}`;
    if (stderrTail.length > STDERR_TAIL_LIMIT) {
      stderrTail = stderrTail.slice(-STDERR_TAIL_LIMIT);
    }
  });
  child.stdin.on("error", (err) => {
    recordLog("stdin_error", err instanceof Error ? err.message : String(err));
  });
  child.on("error", (err) => {
    const wrapped = err instanceof Error ? err : new Error(String(err));
    failAllPending(wrapped);
    onExit?.({ code: null, signal: null, error: wrapped, stderr: stderrTail });
  });
  child.on("exit", (code, signal) => {
    exited = true;
    const err = new Error(
      `${diagnosticName} exited (${code ?? "null"}${signal ? `/${signal}` : ""})${
        stderrTail.trim() ? `: ${stderrTail.trim().slice(0, 400)}` : ""
      }`
    );
    failAllPending(err);
    onExit?.({ code, signal, error: err, stderr: stderrTail });
  });

  function sendWithReply(key, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (closed || exited) {
        reject(new Error(`${diagnosticName} is closed.`));
        return;
      }
      const effectiveTimeout = timeoutMs === null ? 0 : Math.max(0, Number(timeoutMs ?? defaultTimeoutMs) || 0);
      let timer = null;
      if (effectiveTimeout > 0) {
        timer = setTimeout(() => {
          pending.delete(key);
          reject(new Error(`${diagnosticName} request timed out (${payload.method || payload.type})`));
        }, effectiveTimeout);
        timer.unref?.();
      }
      pending.set(key, { resolve, reject, timer });
      try {
        writeMessage(payload);
      } catch (err) {
        pending.delete(key);
        if (timer) clearTimeout(timer);
        reject(err);
      }
    });
  }

  async function close(reason = null) {
    if (closingPromise) return await closingPromise;
    closingPromise = (async () => {
      closed = true;
      const err = reason instanceof Error ? reason : new Error(String(reason || `${diagnosticName} closed`));
      failAllPending(err);
      try {
        child.stdin?.end();
      } catch {}
      if (!exited && child.pid) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          child.once("exit", finish);
          const gracefulTimer = setTimeout(async () => {
            if (!exited && child.pid) {
              await killProcessTree(child.pid).catch(() => {});
              try {
                child.kill("SIGKILL");
              } catch {}
            }
            const hardTimer = setTimeout(finish, 400);
            hardTimer.unref?.();
          }, 250);
          gracefulTimer.unref?.();
        });
      }
    })();
    return await closingPromise;
  }

  return {
    get pid() {
      return child.pid || null;
    },
    get closed() {
      return closed || exited;
    },
    get exited() {
      return exited;
    },
    get stderr() {
      return stderrTail;
    },
    request(method, params = {}, timeoutMs = defaultTimeoutMs) {
      const id = nextId++;
      return sendWithReply(String(id), { jsonrpc: "2.0", id, method, params }, timeoutMs);
    },
    notify(method, params = {}) {
      writeMessage({ jsonrpc: "2.0", method, params });
    },
    command(payload, timeoutMs = defaultTimeoutMs) {
      const id = `cmd_${nextId++}`;
      return sendWithReply(id, { ...payload, id }, timeoutMs);
    },
    sendRaw(payload) {
      writeMessage(payload);
    },
    close,
  };
}
