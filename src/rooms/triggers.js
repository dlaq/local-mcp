import { createHmac, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";

export const TRIGGER_TYPES = Object.freeze([
  "mention_or_master",
  "keyword_regex_slash",
  "task_lifecycle",
  "schedule_probe",
  "webhook",
]);

export const BUILTIN_TRIGGER_KEYS = Object.freeze({
  WORKER_DONE_TO_MASTER: "worker_done_to_master",
  SOFT_ARBITER: "soft_arbiter",
});

export function buildDefaultRoomTriggers(roomId, { softLimit = 10, hardLimit = 50 } = {}) {
  const safeHard = Math.max(2, Math.min(50, Number(hardLimit) || 50));
  const safeSoft = Math.max(2, Math.min(safeHard, Number(softLimit) || 10));
  return [
    {
      roomId,
      name: "Worker 完结回推主控",
      triggerType: "task_lifecycle",
      enabled: true,
      builtinKey: BUILTIN_TRIGGER_KEYS.WORKER_DONE_TO_MASTER,
      config: {
        events: ["on_task_completed", "on_task_failed"],
        roleFilter: "worker",
      },
      action: {
        kind: "wake_master_review",
      },
    },
    {
      roomId,
      name: "10 步主控阶段仲裁",
      triggerType: "task_lifecycle",
      enabled: true,
      builtinKey: BUILTIN_TRIGGER_KEYS.SOFT_ARBITER,
      config: {
        events: ["on_chain_budget"],
        softLimit: safeSoft,
        hardLimit: safeHard,
      },
      action: {
        kind: "semantic_arbitration",
      },
    },
  ];
}

export function parseMessageMentions(rawText, members = []) {
  const text = String(rawText || "");
  if (!text) return { tokens: [], matchedMembers: [], mentionMaster: false, mentionAll: false };

  const memberByAlias = new Map();
  for (const m of Array.isArray(members) ? members : []) {
    if (m?.alias) memberByAlias.set(String(m.alias).toLowerCase(), m);
  }

  const tokens = [];
  const seenTokens = new Set();
  const matchedMembers = [];
  const seenMemberIds = new Set();
  let mentionMaster = false;
  let mentionAll = false;

  const re = /(?:^|[\s([{\u3000,，:：;；])@([a-zA-Z0-9_\u4e00-\u9fff-]{1,40})/g;
  for (const match of text.matchAll(re)) {
    const rawToken = String(match[1] || "").trim();
    if (!rawToken) continue;
    const lower = rawToken.toLowerCase();
    if (!seenTokens.has(lower)) {
      seenTokens.add(lower);
      tokens.push(rawToken);
    }
    if (lower === "master" || lower === "主控") {
      mentionMaster = true;
      continue;
    }
    if (lower === "all" || lower === "所有人" || lower === "全体") {
      mentionAll = true;
      continue;
    }
    const found = memberByAlias.get(lower);
    if (found && !seenMemberIds.has(found.id)) {
      seenMemberIds.add(found.id);
      matchedMembers.push(found);
    }
  }

  return { tokens, matchedMembers, mentionMaster, mentionAll };
}

export function matchMentionOrMasterTrigger(trigger, { text = "", members = [], masterMember = null, senderKind = "human" } = {}) {
  if (!trigger?.enabled || trigger.triggerType !== "mention_or_master") {
    return { matched: false, targets: [] };
  }
  const cfg = trigger.config || {};
  const parsed = parseMessageMentions(text, members);
  if (parsed.mentionAll) {
    return { matched: members.length > 0, targets: [...members], matchedBy: "mention_all", parsed };
  }
  const targets = [...parsed.matchedMembers];
  if (parsed.mentionMaster && masterMember && !targets.some((m) => m.id === masterMember.id)) {
    targets.push(masterMember);
  }
  if (targets.length > 0) {
    if (cfg.targetAlias) {
      const want = String(cfg.targetAlias).trim().toLowerCase();
      const filtered = targets.filter((m) => String(m.alias || "").toLowerCase() === want);
      return { matched: filtered.length > 0, targets: filtered, matchedBy: "mention_filtered", parsed };
    }
    return { matched: true, targets, matchedBy: "mention", parsed };
  }
  if (senderKind === "human" && cfg.fallbackToMaster !== false && masterMember) {
    return { matched: true, targets: [masterMember], matchedBy: "locked_master", parsed };
  }
  return { matched: false, targets: [], parsed };
}

export function matchKeywordRegexSlash(trigger, rawText) {
  if (!trigger?.enabled || trigger.triggerType !== "keyword_regex_slash") {
    return { matched: false, matchedBy: "", matchValue: "", remainingText: String(rawText || "").trim() };
  }
  const text = String(rawText || "").trim();
  if (!text) return { matched: false, matchedBy: "", matchValue: "", remainingText: "" };
  const cfg = trigger.config || {};

  const slashes = Array.isArray(cfg.slashes)
    ? cfg.slashes
    : cfg.slash
    ? [cfg.slash]
    : [];
  for (const rawSlash of slashes) {
    const clean = String(rawSlash || "").trim();
    if (!clean) continue;
    const normalized = clean.startsWith("/") ? clean.toLowerCase() : `/${clean.toLowerCase()}`;
    const lowerText = text.toLowerCase();
    if (lowerText === normalized || lowerText.startsWith(`${normalized} `) || lowerText.startsWith(`${normalized}\n`)) {
      return {
        matched: true,
        matchedBy: "slash",
        matchValue: normalized,
        remainingText: text.slice(normalized.length).trim(),
      };
    }
  }

  const rawKeywords = Array.isArray(cfg.keywords)
    ? cfg.keywords
    : typeof cfg.keywords === "string"
    ? cfg.keywords.split(/[,，\n]/)
    : cfg.keyword
    ? [cfg.keyword]
    : [];
  const lower = text.toLowerCase();
  for (const kw of rawKeywords) {
    const cleanKw = String(kw || "").trim();
    if (!cleanKw) continue;
    if (lower.includes(cleanKw.toLowerCase())) {
      return { matched: true, matchedBy: "keyword", matchValue: cleanKw, remainingText: text };
    }
  }

  const regexStr = String(cfg.regex || "").trim();
  if (regexStr && regexStr.length <= 200) {
    try {
      const flags = String(cfg.regexFlags || "i").replace(/[^gimsuy]/g, "") || "i";
      const re = new RegExp(regexStr, flags);
      const m = text.match(re);
      if (m) {
        return { matched: true, matchedBy: "regex", matchValue: m[0], remainingText: text };
      }
    } catch {
      // Invalid regex safely ignored
    }
  }

  return { matched: false, matchedBy: "", matchValue: "", remainingText: text };
}

export function matchTaskLifecycleTrigger(trigger, event = {}) {
  if (!trigger?.enabled || trigger.triggerType !== "task_lifecycle") {
    return { matched: false, reason: "disabled_or_wrong_type" };
  }
  const cfg = trigger.config || {};
  const events = Array.isArray(cfg.events)
    ? cfg.events.map((e) => String(e || "").trim())
    : cfg.event
    ? [String(cfg.event).trim()]
    : [];
  const eventName = String(event.eventName || "").trim();
  if (!eventName || !events.includes(eventName)) {
    return { matched: false, reason: "event_mismatch" };
  }
  if (cfg.roleFilter && event.memberRole && String(cfg.roleFilter).toLowerCase() !== String(event.memberRole).toLowerCase()) {
    return { matched: false, reason: "role_mismatch" };
  }
  if (cfg.aliasFilter && event.memberAlias && String(cfg.aliasFilter).toLowerCase() !== String(event.memberAlias).toLowerCase()) {
    return { matched: false, reason: "alias_mismatch" };
  }
  if (eventName === "on_chain_budget") {
    const threshold = Math.max(2, Number(cfg.softLimit || event.softLimit || 10));
    const step = Number(event.stepCount || 0);
    if (step < threshold) {
      return { matched: false, reason: "below_soft_threshold" };
    }
  }
  return { matched: true, reason: "matched", eventName };
}

function defaultExecProbe(command, { cwd = process.cwd(), timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    const shell = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
    const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
    const child = spawn(shell, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, Math.max(500, Math.min(30_000, Number(timeoutMs) || 10_000)));
    timer.unref?.();
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout: "", stderr: String(e?.message || e), timedOut: false });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : Number(code ?? 1),
        stdout: Buffer.concat(out).toString("utf8").slice(0, 8192),
        stderr: Buffer.concat(err).toString("utf8").slice(0, 4096),
        timedOut,
      });
    });
  });
}

export async function evaluateScheduleProbe(trigger, { execProbeFn = defaultExecProbe, cwd = process.cwd() } = {}) {
  if (!trigger?.enabled || trigger.triggerType !== "schedule_probe") {
    return { shouldWake: false, skipped: true, reason: "disabled" };
  }
  const cfg = trigger.config || {};
  const probeCommand = String(cfg.probeCommand || "").trim();
  if (!probeCommand) {
    return { shouldWake: true, skipped: false, exitCode: 0, stdout: "", stderr: "", reason: "timer_only" };
  }
  const runResult = await execProbeFn(probeCommand, {
    cwd: String(cfg.cwd || cwd || process.cwd()),
    timeoutMs: Number(cfg.timeoutMs) || 10_000,
  });
  const expectExit = cfg.expectExitCode !== undefined && cfg.expectExitCode !== "" ? Number(cfg.expectExitCode) : 0;
  if (Number(runResult?.exitCode) !== expectExit) {
    return {
      shouldWake: false,
      skipped: true,
      exitCode: Number(runResult?.exitCode ?? 1),
      stdout: String(runResult?.stdout || ""),
      stderr: String(runResult?.stderr || ""),
      reason: `exit_code_${runResult?.exitCode}_ne_${expectExit}`,
    };
  }
  const stdout = String(runResult?.stdout || "");
  if (cfg.nonEmptyOutput && !stdout.trim()) {
    return {
      shouldWake: false,
      skipped: true,
      exitCode: Number(runResult?.exitCode ?? 0),
      stdout,
      stderr: String(runResult?.stderr || ""),
      reason: "empty_output",
    };
  }
  const outputRegex = String(cfg.outputRegex || "").trim();
  if (outputRegex && outputRegex.length <= 200) {
    try {
      const re = new RegExp(outputRegex, "i");
      if (!re.test(stdout)) {
        return {
          shouldWake: false,
          skipped: true,
          exitCode: Number(runResult?.exitCode ?? 0),
          stdout,
          stderr: String(runResult?.stderr || ""),
          reason: "output_regex_unmatched",
        };
      }
    } catch {
      return { shouldWake: false, skipped: true, exitCode: 0, stdout, stderr: "", reason: "invalid_output_regex" };
    }
  }
  return {
    shouldWake: true,
    skipped: false,
    exitCode: Number(runResult?.exitCode ?? 0),
    stdout,
    stderr: String(runResult?.stderr || ""),
    reason: "probe_matched",
  };
}

function safeStrEqual(a, b) {
  const left = Buffer.from(String(a || ""), "utf8");
  const right = Buffer.from(String(b || ""), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function verifyInboundWebhook(trigger, { token = "", headers = {}, body = {} } = {}) {
  if (!trigger?.enabled || trigger.triggerType !== "webhook") {
    return { ok: false, status: 404, error: "Webhook trigger is disabled or unavailable." };
  }
  const cfg = trigger.config || {};
  const direction = String(cfg.direction || "inbound").toLowerCase();
  if (direction !== "inbound" && direction !== "both") {
    return { ok: false, status: 400, error: "Trigger does not accept inbound webhooks." };
  }
  const expectedSecret = String(cfg.secret || "").trim();
  if (expectedSecret) {
    const provided =
      String(token || "").trim() ||
      String(headers["x-webhook-token"] || headers["x-localmcp-webhook-token"] || "").trim() ||
      String(headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    if (!provided || !safeStrEqual(provided, expectedSecret)) {
      return { ok: false, status: 401, error: "Invalid webhook token." };
    }
  }
  const payloadObj = body && typeof body === "object" ? body : { text: String(body || "") };
  const summary =
    String(payloadObj.summary || payloadObj.message || payloadObj.text || payloadObj.event || "").trim() ||
    JSON.stringify(payloadObj).slice(0, 400);
  const template = String(trigger.action?.promptTemplate || cfg.promptTemplate || "").trim();
  const renderedPrompt = template
    ? template
        .replace(/\{\{\s*summary\s*\}\}/gi, summary)
        .replace(/\{\{\s*event\s*\}\}/gi, String(payloadObj.event || "webhook"))
        .replace(/\{\{\s*payload\s*\}\}/gi, JSON.stringify(payloadObj).slice(0, 2000))
    : `[Webhook ${trigger.name}] ${summary}`;
  return { ok: true, status: 200, summary, renderedPrompt, payload: payloadObj };
}

export async function deliverOutboundWebhook(trigger, payload, { fetchFn = globalThis.fetch } = {}) {
  if (!trigger?.enabled || trigger.triggerType !== "webhook") {
    return { ok: false, skipped: true, reason: "disabled" };
  }
  const cfg = trigger.config || {};
  const direction = String(cfg.direction || "outbound").toLowerCase();
  if (direction !== "outbound" && direction !== "both") {
    return { ok: false, skipped: true, reason: "not_outbound" };
  }
  const targetUrl = String(cfg.url || trigger.action?.url || "").trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    return { ok: false, skipped: true, reason: "invalid_url" };
  }
  const bodyStr = JSON.stringify(payload || {});
  const headers = {
    "content-type": "application/json",
    "x-localmcp-room": String(trigger.roomId || ""),
    "x-localmcp-trigger": String(trigger.id || ""),
  };
  const secret = String(cfg.secret || "").trim();
  if (secret) {
    headers["x-localmcp-signature-256"] = `sha256=${createHmac("sha256", secret).update(bodyStr).digest("hex")}`;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  timer.unref?.();
  try {
    const res = await fetchFn(targetUrl, {
      method: "POST",
      headers,
      body: bodyStr,
      signal: ac.signal,
    });
    return { ok: Boolean(res?.ok), status: Number(res?.status || 0) };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
