import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectClaudeAuth,
} from "../availability.js";
import { pushViaCua, stopViaCua } from "../cua-push.js";
import { normalizeEffortToken, resolveEngineDispatchDefaults } from "../model-catalog.js";
import { ensureClaudeProjectRegistered } from "../projects.js";
import {
  deliverEngineInboxMessage,
  listArmedEngineSessions,
  readArmedEngineSession,
  resolveEngineInboxRoot,
} from "../zcode-inbox.js";
import {
  createBinResolver,
  findBundledAppExecutable,
  findBundledClaudeCandidates,
  guardMacAppQuarantine,
  resolveCwdPath,
} from "./bin-resolve.js";
import {
  createCliProcessCanceller,
  createCliProcessInspector,
  createWindowProbeState,
  execCliCommand,
  formatCuaDispatchResult,
  spawnAsyncCli,
} from "./cli-runner.js";
import { createClaudeStreamPool } from "./claude-rpc.js";

export function checkClaudeErrorText(rawText, state) {
  const text = String(rawText || "").trim();
  if (!text) return;
  if (/connectors are disabled because\s+anthropic_api_key/i.test(text)) return;
  if (
    /not logged in|please run\s+[`'"]?claude login[`'"]?|invalid api key|invalid x-api-key|authentication_error|oauth token.*expired|unauthorized/i.test(
      text
    )
  ) {
    state.abortError = "Claude Code CLI 未登录或凭据无效，请先执行 claude login 或检查 ANTHROPIC_API_KEY。";
    return;
  }
  if (/\b429\b|rate[ _-]?limit|too many requests|overloaded_error/i.test(text)) {
    state.rateLimitCount = (state.rateLimitCount || 0) + 1;
    if (state.rateLimitCount >= 3) {
      state.abortError = "Claude Code CLI 触发上游限流（429），已快速中止。";
    }
  }
}

export function parseClaudeLine(line, state) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return;
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj.session_id) state.sessionId = String(obj.session_id);
      if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
        const textParts = obj.message.content
          .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim())
          .map((b) => b.text);
        if (textParts.length) {
          state.finalMessage = textParts.join("\n");
        }
      }
      if (obj.type === "result") {
        if (typeof obj.result === "string") {
          state.finalMessage = obj.result;
        }
        if (obj.is_error === true) {
          checkClaudeErrorText(obj.result || obj.error || obj.message || "", state);
        }
      } else if (obj.type === "error" || obj.error) {
        const errMsg =
          typeof obj.error === "string"
            ? obj.error
            : obj.error?.message || obj.message || JSON.stringify(obj.error || obj);
        checkClaudeErrorText(errMsg, state);
      }
      return;
    } catch {
      // Non-JSON line.
    }
  }
  checkClaudeErrorText(trimmed, state);
}

export function createClaudeAdapter({
  findBin: findBinOverride,
  spawnCli: spawnCliOverride,
  streamRpc: streamRpcOption,
  spawnStreamRpc,
  cuaClient,
  inboxRoot,
  inboxWaitMs,
  env: envOverride,
  homeDir: homeDirOverride,
  authStatusFn,
  checkQuarantine,
} = {}) {
  const winState = createWindowProbeState("claude", { cuaClient });
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const resolveClaudeBin = createBinResolver({
    findBinOverride,
    names: ["claude"],
    extraCandidates: () => findBundledClaudeCandidates({ home: effectiveHome, env: effectiveEnv }),
    env: effectiveEnv,
    home: effectiveHome,
    allowEverything: true,
  });
  const findBin = () => resolveClaudeBin().path;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;
  const hasLegacyOverrides = Boolean(
    typeof findBinOverride === "function" || typeof spawnCliOverride === "function"
  );
  const claudeRpc = createClaudeStreamPool({
    env: effectiveEnv,
    homeDir: effectiveHome,
    spawnStreamRpc,
    checkErrorText: checkClaudeErrorText,
  });

  let cachedStreamRpcBin = "";
  let cachedStreamRpcSupport = Boolean(streamRpcOption === true || typeof spawnStreamRpc === "function");
  const detectStreamRpcSupport = async (bin) => {
    if (streamRpcOption === true || typeof spawnStreamRpc === "function") return true;
    if (streamRpcOption === false || hasLegacyOverrides || !bin) return false;
    if (cachedStreamRpcBin === bin) return cachedStreamRpcSupport;
    let supported = false;
    try {
      const { stdout, stderr } = await execCliCommand(bin, ["--help"], {
        timeoutMs: 2500,
        env: effectiveEnv,
      });
      supported = /--input-format/i.test(`${stdout}\n${stderr}`) && /stream-json/i.test(`${stdout}\n${stderr}`);
    } catch {
      supported = false;
    }
    cachedStreamRpcBin = bin;
    cachedStreamRpcSupport = supported;
    return supported;
  };

  const skipImplicitInboxScan =
    !inboxRoot &&
    !process.env.LOCALMCP_MESH_INBOX_ROOT &&
    (typeof findBinOverride === "function" || typeof spawnCliOverride === "function");
  const getArmedSessions = () => (skipImplicitInboxScan ? [] : listArmedEngineSessions("claude", { inboxRoot }));
  const getArmedSession = (sid) => (skipImplicitInboxScan ? null : readArmedEngineSession("claude", sid, { inboxRoot }));

  const checkAuth = (bin) =>
    inspectClaudeAuth({
      bin,
      home: effectiveHome,
      env: effectiveEnv,
      authStatusFn,
      skipLiveAuthCommand: typeof authStatusFn !== "function",
    });

  const baseInspector = createCliProcessInspector("Claude Code process");
  const baseCanceller = createCliProcessCanceller({ remoteStopFromPid: false });

  return {
    name: "claude",
    supportsPush: true,
    async refreshProbe(opts) {
      await winState.refresh(opts);
    },
    probe() {
      const binRes = resolveClaudeBin();
      const bin = binRes.path;
      const desktopExe = typeof findBinOverride === "function" ? "" : findBundledAppExecutable("claude", { home: effectiveHome, env: effectiveEnv });
      const dataDir = path.join(effectiveHome, ".claude");
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const armed = getArmedSessions();
      const inboxArmed = armed.length > 0;
      const claudeAuth = bin ? checkAuth(bin) : undefined;
      const cliReady = Boolean(bin && claudeAuth?.loggedIn);
      const desktopInstalled = Boolean(desktopExe || windowDetected);
      const available = Boolean(inboxArmed || bin || windowDetected);
      const streamRpcReady = Boolean(
        streamRpcOption === true ||
          typeof spawnStreamRpc === "function" ||
          (!hasLegacyOverrides && streamRpcOption !== false && bin && cachedStreamRpcBin === bin && cachedStreamRpcSupport)
      );
      const transport = inboxArmed
        ? "claude_inbox"
        : cliReady
        ? streamRpcReady
          ? "claude_stream_json"
          : "claude_cli"
        : windowDetected
        ? "cua_ui"
        : bin
        ? streamRpcReady
          ? "claude_stream_json"
          : "claude_cli"
        : "none";
      const baseProbe = {
        engine: "claude",
        available,
        installed: Boolean(inboxArmed || bin || desktopExe || windowDetected),
        running: inboxArmed || windowDetected,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled,
        desktopRunning: windowDetected,
        supportsPush: available,
        foregroundPush: inboxArmed || windowDetected,
        queueSupported: inboxArmed || Boolean(cliReady && streamRpcReady),
        steerSupported: Boolean(inboxArmed || (cliReady && streamRpcReady) || (!cliReady && windowDetected)),
        streamRpcSupported: streamRpcReady,
        bundledBin: Boolean(bin || desktopExe),
        windowDetected,
        transport,
        armedSessions: armed.map((s) => s.session),
        inboxRoot: resolveEngineInboxRoot("claude", inboxRoot),
        foregroundHint: inboxArmed
          ? `Claude Code live inbox armed (${armed.length} session${armed.length > 1 ? "s" : ""}, native wakeup & queue ready)`
          : cliReady
          ? windowDetected
            ? "Claude Code CLI ready (Desktop window also open; pass foreground=true for CUA)"
            : "Background resume via claude --resume (or arm mesh-inbox-watch.mjs --engine claude for live wakeup)"
          : windowDetected
          ? "Claude Desktop window open (CUA foreground push ready)"
          : desktopInstalled
          ? "Open Claude Desktop app (or install/login Claude Code CLI)"
          : "Claude Code CLI not installed",
        executable: bin || desktopExe || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail: inboxArmed
          ? `Claude Code live inbox active (${armed.length} armed session${armed.length > 1 ? "s" : ""})`
          : cliReady
          ? `Claude Code CLI ready (${path.basename(bin)})`
          : transport === "cua_ui"
          ? "Claude Desktop window ready (CUA UI)"
          : bin
          ? `Claude Code CLI detected (${path.basename(bin)})`
          : desktopExe
          ? "Claude Desktop installed (open window or install Claude Code CLI)"
          : "Claude Code CLI not installed",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        claudeAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async getSessionStatus(sessionId) {
      return claudeRpc.getSessionStatus(sessionId);
    },
    async steer({ targetId = "", message, title = "", cwd, fromAgent = "local-mcp", taskId, store } = {}) {
      const cleanSid = String(targetId || "").trim();
      if (cleanSid && claudeRpc.hasActiveSession(cleanSid)) {
        return await claudeRpc.steerTurn({
          bin: findBin(),
          prompt: message,
          cwd,
          sessionId: cleanSid,
          taskId,
          store,
        });
      }
      const armedTarget = cleanSid ? getArmedSession(cleanSid) : null;
      if (armedTarget) {
        const res = await deliverEngineInboxMessage("claude", {
          sessionId: armedTarget.session,
          from: fromAgent || "local-mcp",
          title: title || "Agent Steer",
          body: message,
          mode: "steer",
          inboxRoot,
          waitMs: Number.isFinite(Number(inboxWaitMs)) ? Number(inboxWaitMs) : 12_000,
        });
        if (res.ok) {
          return {
            delivered: true,
            steered: true,
            steerStrategy: "claude_inbox",
            transport: "claude_inbox",
            foregroundVisible: true,
            queueSupported: true,
            sessionId: res.sessionId,
            messageId: res.id,
            deliveryStatus: res.status,
            watcherPid: res.watcherPid,
            output: `Steered live Claude Code session ${res.sessionId} via claude_inbox (${res.status}).`,
          };
        }
      }
      const bin = findBin();
      const cliAuthed = Boolean(bin && checkAuth(bin).loggedIn);
      if (!bin || !cliAuthed || !cleanSid) {
        await winState.refresh();
        if (winState.get().detected) {
          return await pushViaCua({ engine: "claude", message, title, cwd, mode: "steer", cuaClient });
        }
      }
      return { supported: false, reason: "no_active_claude_stream_or_inbox" };
    },
    async dispatch({ prompt, cwd, model, effort = "", mode = "", profile = "", title = "", foreground = false, taskId, store }) {
      const bin = findBin();
      const normalizedCwd = resolveCwdPath(cwd);
      const cliAuthed = Boolean(bin && checkAuth(bin).loggedIn);
      if (foreground || !bin || !cliAuthed) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({ engine: "claude", message: prompt, title, cwd: normalizedCwd, newSession: true, cuaClient });
          return formatCuaDispatchResult(cuaRes);
        }
      }
      if (!bin) throw new Error("Claude Code CLI is not installed on this machine.");
      await guardMacAppQuarantine({ engine: "claude", bin, checkQuarantine, allowCuaFallback: false });
      if (normalizedCwd) ensureClaudeProjectRegistered(normalizedCwd, effectiveHome);
      const { model: effectiveModel, effort: effectiveEffort } = resolveEngineDispatchDefaults("claude", {
        model,
        effort,
        homeDir: effectiveHome,
        env: effectiveEnv,
        allowNativeFallback: true,
      });
      const wantStreamRpc =
        profile === "rpc" ||
        streamRpcOption === true ||
        typeof spawnStreamRpc === "function" ||
        (await detectStreamRpcSupport(bin));
      if (wantStreamRpc) {
        try {
          return await claudeRpc.runTurn({
            bin,
            prompt,
            cwd: normalizedCwd || cwd,
            model: effectiveModel,
            effort: effectiveEffort,
            mode,
            taskId,
            store,
          });
        } catch (err) {
          if (profile === "rpc" || streamRpcOption === true || typeof spawnStreamRpc === "function") {
            throw err;
          }
        }
      }
      const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
      if (effectiveModel) args.push("--model", effectiveModel);
      const cleanEffort = normalizeEffortToken(effectiveEffort);
      if (cleanEffort) args.push("--effort", cleanEffort);
      const cleanPermMode = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"].includes(String(mode || "").trim())
        ? String(mode).trim()
        : "";
      if (cleanPermMode) args.push("--permission-mode", cleanPermMode);
      const child = runSpawnCli({
        bin,
        args,
        cwd: normalizedCwd || cwd,
        ...(envOverride ? { env: effectiveEnv } : {}),
        taskId,
        store,
        parseLine: parseClaudeLine,
        parseStderr: true,
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "Claude Code CLI task started",
        remoteStopSupported: true,
        transport: "claude_cli",
        foregroundVisible: false,
      };
    },
    async pushMessage({ targetId = "", message, title = "", cwd, model = "", effort = "", mode = "", profile = "", deliveryMode = "auto", fromAgent = "local-mcp", foreground = false, taskId, store }) {
      let armedTarget = targetId ? getArmedSession(targetId) : null;
      if (!armedTarget && !targetId) {
        const armedList = getArmedSessions();
        if (armedList.length > 0) {
          const normCwd = cwd ? path.resolve(cwd).toLowerCase() : "";
          armedTarget =
            (normCwd && armedList.find((s) => s.workspace && path.resolve(s.workspace).toLowerCase() === normCwd)) ||
            armedList[0];
        }
      }
      if (armedTarget) {
        const res = await deliverEngineInboxMessage("claude", {
          sessionId: armedTarget.session,
          from: fromAgent || "local-mcp",
          title: title || "Agent Notification",
          body: message,
          mode: deliveryMode === "steer" || deliveryMode === "interrupt" ? deliveryMode : "send",
          inboxRoot,
          waitMs: Number.isFinite(Number(inboxWaitMs)) ? Number(inboxWaitMs) : 12_000,
        });
        if (res.ok) {
          return {
            delivered: true,
            ...(deliveryMode === "steer" ? { steered: true, steerStrategy: "claude_inbox" } : {}),
            transport: "claude_inbox",
            foregroundVisible: true,
            queueSupported: true,
            sessionId: res.sessionId,
            messageId: res.id,
            deliveryStatus: res.status,
            watcherPid: res.watcherPid,
            output:
              res.status === "delivered"
                ? `Delivered to live Claude Code session ${res.sessionId} via claude_inbox (watcher PID ${res.watcherPid} woken).`
                : `Queued for live Claude Code session ${res.sessionId} via claude_inbox (watcher PID ${res.watcherPid}).`,
          };
        }
      }

      const bin = findBin();
      const cliAuthed = Boolean(bin && checkAuth(bin).loggedIn);
      if (foreground || !bin || !cliAuthed || !targetId) {
        await winState.refresh();
        if (winState.get().detected && (foreground || !bin || !cliAuthed || !targetId)) {
          return await pushViaCua({
            engine: "claude",
            message,
            title,
            cwd,
            mode: deliveryMode === "interrupt" ? "interrupt" : deliveryMode === "steer" ? "steer" : "send",
            cuaClient,
          });
        }
      }
      if (!bin) throw new Error("Claude Code CLI is not installed on this machine.");
      const guard = await guardMacAppQuarantine({
        engine: "claude",
        bin,
        checkQuarantine,
        winState,
        cuaClient,
        message,
        title,
        allowCuaFallback: true,
      });
      if (guard.cuaResult) return guard.cuaResult;

      const wantStreamRpc =
        profile === "rpc" ||
        streamRpcOption === true ||
        typeof spawnStreamRpc === "function" ||
        claudeRpc.hasActiveSession(targetId) ||
        (await detectStreamRpcSupport(bin));
      if (wantStreamRpc && targetId) {
        try {
          return await claudeRpc.runTurn({
            bin,
            prompt: message,
            cwd,
            sessionId: targetId,
            model,
            effort,
            mode,
            deliveryMode,
            taskId,
            store,
          });
        } catch (err) {
          if (profile === "rpc" || streamRpcOption === true || typeof spawnStreamRpc === "function") {
            throw err;
          }
        }
      }

      const args = ["-p", message, "--resume", targetId, "--output-format", "stream-json", "--verbose"];
      if (model) args.push("--model", model);
      const cleanEffort = normalizeEffortToken(effort);
      if (cleanEffort) args.push("--effort", cleanEffort);
      const cleanPermMode = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"].includes(String(mode || "").trim())
        ? String(mode).trim()
        : "";
      if (cleanPermMode) args.push("--permission-mode", cleanPermMode);
      const child = runSpawnCli({ bin, args, cwd, taskId, store, parseLine: parseClaudeLine, parseStderr: true });
      return {
        delivered: true,
        transport: "claude_cli",
        foregroundVisible: false,
        pid: child.pid || null,
      };
    },
    async inspect(task) {
      if (task?.transport === "claude_stream_json" || claudeRpc.hasActiveTask(task?.taskId)) {
        return null;
      }
      return await baseInspector(task);
    },
    async cancel(task, reason) {
      if (
        task?.transport === "claude_stream_json" ||
        claudeRpc.hasActiveTask(task?.taskId) ||
        claudeRpc.hasActiveSession(task?.sessionId)
      ) {
        return await claudeRpc.interruptTurn(task, reason);
      }
      if (task?.transport === "cua_ui") {
        return await stopViaCua({ engine: "claude", cwd: task?.cwd || "", cuaClient });
      }
      return await baseCanceller(task, reason);
    },
    async close() {
      await claudeRpc.close();
    },
  };
}
