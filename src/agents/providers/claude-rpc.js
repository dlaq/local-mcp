import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { normalizeEffortToken, resolveEngineDispatchDefaults } from "../model-catalog.js";
import { ensureClaudeProjectRegistered } from "../projects.js";
import { sanitizeSensitiveText } from "../store.js";
import { createTaskDiskLogger } from "../task-log.js";
import { createJsonlRpcProcess } from "./jsonl-rpc.js";

const DEFAULT_IDLE_TTL_MS = 5 * 60_000;

function extractClaudeAssistantText(msg) {
  if (!msg || typeof msg !== "object") return "";
  const content = msg.message?.content ?? msg.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text)
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

/**
 * Create a persistent bidirectional Claude Code CLI `--input-format stream-json`
 * session pool supporting live mid-turn user steering and in-process `control_request`
 * (`subtype: "interrupt"`) cancellation without killing the session process.
 */
export function createClaudeStreamPool({
  env = process.env,
  homeDir = os.homedir(),
  spawnStreamRpc = null,
  idleTtlMs = DEFAULT_IDLE_TTL_MS,
  checkErrorText = null,
} = {}) {
  const sessions = new Map();
  const activeRunsByTaskId = new Map();
  const activeRunsBySessionId = new Map();
  let closing = false;

  function clearIdleTimer(entry) {
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function touchIdleTimer(entry) {
    clearIdleTimer(entry);
    if (!entry || entry.rpc?.closed || entry.activeRun || !idleTtlMs || idleTtlMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      for (const [k, v] of sessions.entries()) {
        if (v === entry) sessions.delete(k);
      }
      void entry.rpc.close("Idle TTL expired").catch(() => {});
    }, idleTtlMs);
    entry.idleTimer.unref?.();
  }

  function finishRun(run, patch = {}) {
    if (!run || run.settled) return;
    run.settled = true;
    activeRunsByTaskId.delete(run.taskId);
    if (run.sessionId && activeRunsBySessionId.get(run.sessionId) === run) {
      activeRunsBySessionId.delete(run.sessionId);
    }
    if (run.entry && run.entry.activeRun === run) {
      run.entry.activeRun = null;
    }
    const status = patch.status || "completed";
    const summary = sanitizeSensitiveText(run.outputText || "").trim();
    if (run.store && run.taskId) {
      run.store.updateTask(run.taskId, {
        status,
        statusMessage:
          patch.statusMessage ||
          (status === "completed" ? "Claude stream-json turn completed" : "Claude stream-json turn stopped"),
        inputRequests: {},
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
        ...(status === "completed"
          ? {
              result: {
                summary: summary || "Claude turn completed.",
                ...(run.sessionId ? { sessionId: run.sessionId } : {}),
              },
            }
          : {}),
        ...(patch.error ? { error: patch.error } : {}),
      });
    }
    run.diskLogger?.logExit?.({ code: status === "failed" ? 1 : 0, status });
    run.settleResolve?.(status);
    if (run.entry) touchIdleTimer(run.entry);
  }

  function bindSessionId(entry, run, rawSid) {
    const sid = String(rawSid || "").trim();
    if (!sid) return;
    if (entry.sessionId !== sid) {
      entry.sessionId = sid;
      sessions.set(`sid:${sid}`, entry);
    }
    if (run && !run.settled && run.sessionId !== sid) {
      if (run.sessionId && activeRunsBySessionId.get(run.sessionId) === run) {
        activeRunsBySessionId.delete(run.sessionId);
      }
      run.sessionId = sid;
      activeRunsBySessionId.set(sid, run);
      run.store?.updateTask?.(run.taskId, { sessionId: sid });
    }
  }

  function handleClaudeEvent(entry, evt) {
    if (!evt || typeof evt !== "object") return;
    const run = entry.activeRun;
    if (evt.session_id) {
      bindSessionId(entry, run, evt.session_id);
    }

    if (evt.type === "control_response") {
      const reqId = String(evt.response?.request_id || evt.request_id || "");
      const waiter = reqId ? entry.pendingControl.get(reqId) : null;
      if (waiter) {
        entry.pendingControl.delete(reqId);
        clearTimeout(waiter.timer);
        waiter.resolve(evt.response || evt);
      }
      return;
    }

    if (!run || run.settled) return;

    if (evt.type === "assistant") {
      const text = sanitizeSensitiveText(extractClaudeAssistantText(evt));
      if (text) {
        if (text.startsWith(run.flushedAssistant)) {
          const delta = text.slice(run.flushedAssistant.length);
          if (delta) {
            run.outputText += delta;
            run.store?.appendTaskOutput?.(run.taskId, delta);
            run.diskLogger?.writeChunk?.("stdout", delta);
          }
          run.flushedAssistant = text;
        } else {
          const sep = run.outputText ? "\n" : "";
          run.outputText += `${sep}${text}`;
          run.store?.appendTaskOutput?.(run.taskId, `${sep}${text}`);
          run.diskLogger?.writeChunk?.("stdout", `${sep}${text}`);
          run.flushedAssistant = text;
        }
      }
      return;
    }

    if (evt.type === "stream_event" && evt.event?.type === "content_block_delta") {
      const deltaText = sanitizeSensitiveText(String(evt.event?.delta?.text || ""));
      if (deltaText) {
        run.outputText += deltaText;
        run.store?.appendTaskOutput?.(run.taskId, deltaText);
        run.diskLogger?.writeChunk?.("stdout", deltaText);
      }
      return;
    }

    if (evt.type === "result") {
      const resultText = typeof evt.result === "string" ? sanitizeSensitiveText(evt.result) : "";
      if (resultText && !run.outputText) {
        run.outputText = resultText;
        run.store?.appendTaskOutput?.(run.taskId, resultText);
        run.diskLogger?.writeChunk?.("stdout", resultText);
      }
      const errCheckState = { abortError: "" };
      if (evt.is_error === true) {
        if (typeof checkErrorText === "function") {
          checkErrorText(resultText || evt.error || evt.message || "", errCheckState);
        }
        const msg = errCheckState.abortError || resultText || "Claude turn failed";
        const isInterrupt = run.interrupting || /interrupt|cancel|abort/i.test(String(evt.subtype || msg));
        finishRun(run, {
          status: isInterrupt ? "cancelled" : "failed",
          statusMessage: isInterrupt ? run.cancelReason || "Claude turn interrupted" : msg,
          ...(isInterrupt ? {} : { error: { code: -32000, message: msg } }),
        });
      } else {
        finishRun(run, {
          status: run.interrupting ? "cancelled" : "completed",
          statusMessage: run.interrupting ? run.cancelReason || "Claude turn interrupted" : "Claude stream-json turn completed",
        });
      }
      return;
    }

    if (evt.type === "error" || evt.error) {
      const errMsg = sanitizeSensitiveText(
        typeof evt.error === "string" ? evt.error : evt.error?.message || evt.message || "Claude stream error"
      );
      const errCheckState = { abortError: "" };
      if (typeof checkErrorText === "function") {
        checkErrorText(errMsg, errCheckState);
      }
      finishRun(run, {
        status: "failed",
        statusMessage: errCheckState.abortError || errMsg,
        error: { code: -32000, message: errCheckState.abortError || errMsg },
      });
    }
  }

  async function acquireSession({ bin, cwd, sessionId = "", model = "", effort = "", mode = "" } = {}) {
    if (closing) throw new Error("Claude stream-json pool is closed.");
    const cleanSid = String(sessionId || "").trim();
    const key = cleanSid ? `sid:${cleanSid}` : `new:${randomUUID()}`;
    const existing = cleanSid ? sessions.get(`sid:${cleanSid}`) : null;
    if (existing && !existing.rpc.closed) {
      clearIdleTimer(existing);
      return existing;
    }
    if (existing) {
      sessions.delete(`sid:${cleanSid}`);
      await existing.rpc.close().catch(() => {});
    }

    const args = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
    if (cleanSid) {
      args.push("--resume", cleanSid);
    }
    if (model) {
      args.push("--model", model);
    }
    const cleanEffort = normalizeEffortToken(effort);
    if (cleanEffort) {
      args.push("--effort", cleanEffort);
    }
    const cleanPermMode = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"].includes(String(mode || "").trim())
      ? String(mode).trim()
      : "";
    if (cleanPermMode) {
      args.push("--permission-mode", cleanPermMode);
    }

    const entry = {
      key,
      bin,
      cwd,
      sessionId: cleanSid,
      idleTimer: null,
      activeRun: null,
      pendingControl: new Map(),
      rpc: null,
    };

    const spawnWrapped =
      typeof spawnStreamRpc === "function"
        ? ({ command, args: sArgs, cwd: sCwd, env: sEnv }) =>
            spawnStreamRpc({ bin: command, args: sArgs, cwd: sCwd, env: sEnv })
        : null;

    entry.rpc = createJsonlRpcProcess({
      bin,
      args,
      cwd: cwd || homeDir,
      env,
      spawnImpl: spawnWrapped,
      diagnosticName: "Claude stream-json",
      onEvent: (evt) => handleClaudeEvent(entry, evt),
      onExit: ({ error }) => {
        for (const [k, v] of sessions.entries()) {
          if (v === entry) sessions.delete(k);
        }
        for (const [reqId, waiter] of entry.pendingControl.entries()) {
          clearTimeout(waiter.timer);
          entry.pendingControl.delete(reqId);
          waiter.resolve(null);
        }
        if (entry.activeRun && !entry.activeRun.settled) {
          const isInterrupt = Boolean(entry.activeRun.interrupting);
          finishRun(entry.activeRun, {
            status: isInterrupt ? "cancelled" : "failed",
            statusMessage: isInterrupt
              ? entry.activeRun.cancelReason || "Claude turn interrupted"
              : error?.message || "Claude stream-json process exited",
            ...(isInterrupt ? {} : { error: { code: -32000, message: error?.message || "Claude stream-json exited" } }),
          });
        }
      },
    });

    sessions.set(key, entry);
    if (cleanSid) sessions.set(`sid:${cleanSid}`, entry);
    return entry;
  }

  async function runTurn({
    bin,
    prompt,
    cwd,
    sessionId = "",
    model = "",
    effort = "",
    mode = "",
    deliveryMode = "auto",
    taskId = "",
    store = null,
  } = {}) {
    const cleanCwd = cwd ? path.resolve(cwd) : homeDir;
    if (cleanCwd) ensureClaudeProjectRegistered(cleanCwd, homeDir);
    const cleanSid = String(sessionId || "").trim();
    const defaults = cleanSid
      ? { model: String(model || "").trim(), effort: normalizeEffortToken(effort) }
      : resolveEngineDispatchDefaults("claude", {
          model,
          effort,
          homeDir,
          env,
          allowNativeFallback: true,
        });

    const entry = await acquireSession({
      bin,
      cwd: cleanCwd,
      sessionId: cleanSid,
      model: defaults.model,
      effort: defaults.effort,
      mode,
    });

    const diskLogger =
      taskId && store
        ? createTaskDiskLogger({
            taskId,
            bin,
            args: ["--print", "--input-format", "stream-json", "--output-format", "stream-json"],
            cwd: cleanCwd,
            store,
            homeDir,
            transport: "claude_stream_json",
          })
        : null;
    diskLogger?.logStart?.({ pid: entry.rpc.pid || null });

    const existingRun = entry.activeRun;
    if (existingRun && !existingRun.settled && deliveryMode !== "queue") {
      entry.rpc.sendRaw({
        type: "user",
        message: { role: "user", content: String(prompt || "") },
      });
      const resolvedSid = entry.sessionId || cleanSid || existingRun.sessionId || "";
      if (store && taskId) {
        store.updateTask(taskId, {
          ...(resolvedSid ? { sessionId: resolvedSid } : {}),
          pid: entry.rpc.pid || null,
          status: "completed",
          statusMessage: `Steered active Claude session${resolvedSid ? ` (${resolvedSid.slice(0, 8)})` : ""}`,
          transport: "claude_stream_json",
          foregroundVisible: false,
          remoteStopSupported: true,
          result: {
            summary: `Steered active Claude turn${resolvedSid ? ` on ${resolvedSid}` : ""}.`,
            ...(resolvedSid ? { sessionId: resolvedSid } : {}),
            steered: true,
            steerStrategy: "claude_stream_json",
            targetTaskId: existingRun.taskId,
          },
          ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
        });
      }
      diskLogger?.logExit?.({ code: 0, status: "completed" });
      return {
        delivered: true,
        steered: true,
        steerStrategy: "claude_stream_json",
        targetTaskId: existingRun.taskId,
        sessionId: resolvedSid,
        pid: entry.rpc.pid || null,
        status: "completed",
        statusMessage: `Steered Claude turn${resolvedSid ? ` (${resolvedSid.slice(0, 8)})` : ""}`,
        transport: "claude_stream_json",
        foregroundVisible: false,
        remoteStopSupported: true,
      };
    }

    let settleResolve = null;
    const settlePromise = new Promise((r) => {
      settleResolve = r;
    });
    const run = {
      taskId: taskId || `claude_rpc_${Date.now()}`,
      sessionId: entry.sessionId || cleanSid,
      entry,
      store,
      diskLogger,
      outputText: "",
      flushedAssistant: "",
      interrupting: false,
      cancelReason: "",
      settled: false,
      settleResolve,
      settlePromise,
    };
    entry.activeRun = run;
    activeRunsByTaskId.set(run.taskId, run);
    if (run.sessionId) {
      activeRunsBySessionId.set(run.sessionId, run);
    }

    if (store && taskId) {
      store.updateTask(taskId, {
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
        pid: entry.rpc.pid || null,
        status: "working",
        statusMessage: "Claude stream-json session active",
        transport: "claude_stream_json",
        foregroundVisible: false,
        remoteStopSupported: true,
        ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
      });
    }

    try {
      entry.rpc.sendRaw({
        type: "user",
        message: { role: "user", content: String(prompt || "") },
      });
    } catch (err) {
      finishRun(run, {
        status: "failed",
        statusMessage: err instanceof Error ? err.message : String(err),
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }

    return {
      delivered: true,
      sessionId: run.sessionId || "",
      pid: entry.rpc.pid || null,
      status: run.settled ? "completed" : "working",
      statusMessage: "Claude stream-json session active",
      transport: "claude_stream_json",
      foregroundVisible: false,
      remoteStopSupported: true,
    };
  }

  async function steerTurn({ bin, prompt, cwd, sessionId = "", taskId = "", store = null } = {}) {
    const cleanSid = String(sessionId || "").trim();
    const existing = cleanSid ? activeRunsBySessionId.get(cleanSid) : null;
    if (!existing || existing.settled || existing.entry?.rpc?.closed) {
      return { supported: false, reason: "no_active_claude_stream_turn" };
    }
    return await runTurn({
      bin: bin || existing.entry?.bin || "claude",
      prompt,
      cwd: cwd || existing.entry?.cwd,
      sessionId: cleanSid,
      deliveryMode: "steer",
      taskId,
      store,
    });
  }

  async function interruptTurn({ taskId = "", sessionId = "" } = {}, reason = "Cancelled by caller") {
    let run = taskId ? activeRunsByTaskId.get(taskId) : null;
    const cleanSid = String(sessionId || "").trim();
    if (!run && cleanSid) {
      run = activeRunsBySessionId.get(cleanSid) || sessions.get(`sid:${cleanSid}`)?.activeRun || null;
    }
    if (!run || run.settled) {
      return { ok: false, processKilled: false, remoteStopSupported: true };
    }
    run.interrupting = true;
    run.cancelReason = reason;
    const entry = run.entry;
    if (entry && !entry.rpc.closed) {
      const reqId = `req_int_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const controlAck = new Promise((resolve) => {
        const timer = setTimeout(() => {
          entry.pendingControl.delete(reqId);
          resolve(null);
        }, 1200);
        timer.unref?.();
        entry.pendingControl.set(reqId, { resolve, timer });
      });
      try {
        entry.rpc.sendRaw({
          type: "control_request",
          request_id: reqId,
          request: { subtype: "interrupt" },
        });
      } catch {
        // Process stdin already closed; fall through to close/kill.
      }
      await Promise.race([run.settlePromise, controlAck]);
      if (!run.settled) {
        await Promise.race([run.settlePromise, new Promise((r) => setTimeout(r, 800))]);
      }
      if (!run.settled) {
        await entry.rpc.close("Interrupt fallback kill").catch(() => {});
      }
    }
    finishRun(run, { status: "cancelled", statusMessage: reason });
    return { ok: true, processKilled: true, remoteStopSupported: true, transport: "claude_stream_json" };
  }

  function hasActiveTask(taskId = "") {
    return Boolean(taskId && activeRunsByTaskId.has(taskId));
  }

  function hasActiveSession(sessionId = "") {
    const clean = String(sessionId || "").trim();
    if (!clean) return false;
    const run = activeRunsBySessionId.get(clean);
    return Boolean(run && !run.settled);
  }

  function getSessionStatus(sessionId = "") {
    const clean = String(sessionId || "").trim();
    if (!clean) return { status: "idle", busy: false, waiting: false };
    const run = activeRunsBySessionId.get(clean);
    if (run && !run.settled) {
      return {
        status: "busy",
        busy: true,
        waiting: false,
        taskId: run.taskId,
        reason: "Claude stream-json turn active",
      };
    }
    return { status: "idle", busy: false, waiting: false };
  }

  async function close() {
    closing = true;
    for (const run of Array.from(activeRunsByTaskId.values())) {
      finishRun(run, { status: "cancelled", statusMessage: "Provider closed" });
    }
    const uniq = Array.from(new Set(sessions.values()));
    sessions.clear();
    for (const entry of uniq) {
      clearIdleTimer(entry);
      for (const waiter of entry.pendingControl.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
      entry.pendingControl.clear();
    }
    await Promise.allSettled(uniq.map((entry) => entry.rpc.close("Provider closed")));
  }

  return {
    runTurn,
    steerTurn,
    interruptTurn,
    hasActiveTask,
    hasActiveSession,
    getSessionStatus,
    close,
  };
}
