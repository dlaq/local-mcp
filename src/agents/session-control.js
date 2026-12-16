/**
 * Unified cross-engine session delivery, mid-turn steering, queueing,
 * and interrupt-settle primitives for LocalMCP AgentHub and providers.
 */

export const DELIVERY_MODES = Object.freeze(["auto", "steer", "queue", "interrupt"]);

const DELIVERY_MODE_SET = new Set(DELIVERY_MODES);

/**
 * Resolve the effective delivery mode from explicit parameters, action shorthand,
 * and legacy `interrupt: true` boolean flags.
 */
export function normalizeDeliveryMode({
  deliveryMode = "",
  delivery_mode = "",
  interrupt = false,
  action = "",
} = {}) {
  const cleanAction = String(action || "").trim().toLowerCase();
  const rawMode = String(deliveryMode || delivery_mode || "").trim().toLowerCase();

  if (cleanAction === "interrupt" || Boolean(interrupt) || rawMode === "interrupt") {
    return "interrupt";
  }
  if (rawMode && DELIVERY_MODE_SET.has(rawMode)) {
    return rawMode;
  }
  if (cleanAction === "steer") {
    return "steer";
  }
  return "auto";
}

/**
 * Determine a session/engine transport's native steering, interrupt, and queueing
 * capabilities so AgentHub, `agent_list`, and callers share one consistent matrix.
 */
export function resolveSessionControlCapabilities({
  engine = "",
  probe = null,
  transport = "",
  useAcp = false,
  isArmedInbox = false,
} = {}) {
  const normEngine = String(engine || probe?.engine || "").trim().toLowerCase();
  const normTransport = String(transport || probe?.transport || "").trim().toLowerCase();
  const acp = Boolean(useAcp || normTransport === "acp");

  if (acp) {
    return {
      steerSupported: false,
      steerStrategy: "priority_queue",
      interruptSupported: true,
      interruptStrategy: "acp_cancel",
      nativeQueueSupported: false,
    };
  }

  if (normTransport === "codex_app_server") {
    return {
      steerSupported: true,
      steerStrategy: "turn_steer",
      interruptSupported: true,
      interruptStrategy: "turn_interrupt",
      nativeQueueSupported: false,
    };
  }

  if (normTransport === "pi_rpc") {
    return {
      steerSupported: true,
      steerStrategy: "pi_steer",
      interruptSupported: true,
      interruptStrategy: "pi_abort",
      nativeQueueSupported: true,
    };
  }

  if (normTransport === "claude_stream_json") {
    return {
      steerSupported: true,
      steerStrategy: "claude_stream_json",
      interruptSupported: true,
      interruptStrategy: "claude_control_interrupt",
      nativeQueueSupported: false,
    };
  }

  if (normTransport === "opencode_http") {
    return {
      steerSupported: true,
      steerStrategy: "opencode_prompt_async",
      interruptSupported: true,
      interruptStrategy: "opencode_abort",
      nativeQueueSupported: Boolean(probe?.sseSupported),
    };
  }

  if (normTransport === "dsh_http") {
    return {
      steerSupported: true,
      steerStrategy: "dsh_steer",
      interruptSupported: true,
      interruptStrategy: "dsh_cancel",
      nativeQueueSupported: true,
    };
  }

  if (normTransport === "agentapi" || normTransport === "agentapi_connectrpc") {
    return {
      steerSupported: true,
      steerStrategy: "agentapi_inject",
      interruptSupported: true,
      interruptStrategy: "connect_rpc_cancel",
      nativeQueueSupported: false,
    };
  }

  if (isArmedInbox || normTransport === "claude_inbox" || normTransport === "zcode_inbox") {
    const inboxStrategy = normTransport === "zcode_inbox" || normEngine === "zcode" ? "zcode_inbox" : "claude_inbox";
    return {
      steerSupported: true,
      steerStrategy: inboxStrategy,
      interruptSupported: Boolean(probe?.cliReady),
      interruptStrategy: probe?.cliReady ? "process_kill" : "none",
      nativeQueueSupported: true,
    };
  }

  if (normTransport === "zcode_app_server") {
    return {
      steerSupported: true,
      steerStrategy: "zcode_app_server",
      interruptSupported: true,
      interruptStrategy: "zcode_rpc_cancel",
      nativeQueueSupported: false,
    };
  }

  if (normTransport === "cua_ui") {
    return {
      steerSupported: true,
      steerStrategy: "cua_live_inject",
      interruptSupported: true,
      interruptStrategy: "cua_stop",
      nativeQueueSupported: false,
    };
  }

  if (normTransport === "codex_queue") {
    return {
      steerSupported: false,
      steerStrategy: "codex_queue",
      interruptSupported: false,
      interruptStrategy: "none",
      nativeQueueSupported: true,
    };
  }

  if (
    normTransport === "codex_exec" ||
    normTransport === "codex_exec_resume" ||
    normTransport === "claude_cli" ||
    normTransport === "gemini_cli" ||
    normTransport === "opencode_cli" ||
    normTransport === "dsh_cli" ||
    normTransport === "zcode_cli" ||
    normTransport === "agy_cli" ||
    normTransport === "codebuddy_cli" ||
    normTransport.endsWith("_cli")
  ) {
    const zcodeAppServerSteer = Boolean(normEngine === "zcode" && probe?.appServerSupported);
    return {
      steerSupported: zcodeAppServerSteer,
      steerStrategy: zcodeAppServerSteer ? "zcode_app_server" : "priority_queue",
      interruptSupported: true,
      interruptStrategy: zcodeAppServerSteer ? "zcode_rpc_cancel" : "process_kill",
      nativeQueueSupported: false,
    };
  }

  if (normEngine === "antigravity" && (probe?.running || probe?.desktopRunning)) {
    return {
      steerSupported: true,
      steerStrategy: "agentapi_inject",
      interruptSupported: true,
      interruptStrategy: "connect_rpc_cancel",
      nativeQueueSupported: false,
    };
  }

  return {
    steerSupported: false,
    steerStrategy: normTransport === "inbox" ? "inbox" : "priority_queue",
    interruptSupported: false,
    interruptStrategy: "none",
    nativeQueueSupported: false,
  };
}

/**
 * Poll a busy predicate briefly after issuing an interrupt/cancel so a subsequent
 * prompt does not collide with an unwinding turn or process lock.
 */
export async function waitForSessionSettled({
  checkBusy,
  timeoutMs = 2500,
  pollMs = 60,
} = {}) {
  if (typeof checkBusy !== "function") {
    return { settled: true, waitedMs: 0, attempts: 0 };
  }
  const start = Date.now();
  const maxWait = Math.max(0, Number(timeoutMs) || 0);
  const stepMs = Math.max(15, Math.min(Number(pollMs) || 60, 500));
  let attempts = 0;

  while (true) {
    attempts += 1;
    let busy = false;
    try {
      busy = Boolean(await checkBusy());
    } catch {
      busy = false;
    }
    if (!busy) {
      return { settled: true, waitedMs: Date.now() - start, attempts };
    }
    const elapsed = Date.now() - start;
    if (elapsed >= maxWait) {
      return { settled: false, waitedMs: elapsed, attempts };
    }
    const remaining = maxWait - elapsed;
    await new Promise((resolve) => setTimeout(resolve, Math.min(stepMs, remaining)));
  }
}

/**
 * Format an explicit fallback guidance hint when a transport cannot inject a
 * mid-turn steering message natively and falls back to priority head-of-queue.
 */
export function formatSteerFallbackHint({ engine = "", transport = "" } = {}) {
  const label = transport || engine || "target";
  return `Transport '${label}' does not support mid-turn live steering; message was placed at the front of the session queue. Pass delivery_mode='interrupt' (or interrupt=true) to stop the active turn and apply guidance immediately.`;
}
