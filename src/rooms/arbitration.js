import { createHash } from "node:crypto";

export const DEFAULT_CHAIN_SOFT_LIMIT = 10;
export const DEFAULT_CHAIN_HARD_LIMIT = 50;
export const MAX_CHAIN_HARD_LIMIT = 50;
export const MIN_CHAIN_SOFT_LIMIT = 2;

export function normalizeDispatchIntent(rawText) {
  return String(rawText || "")
    .replace(/room:\/\/[a-zA-Z0-9_-]+\/msg\/\d+/gi, "room://anchor")
    .replace(/\b(?:task|chn|msg|mbr)_[a-f0-9]{6,}\b/gi, "id")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "ts")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 600);
}

export function computeDispatchHash({ fromAlias = "", toAlias = "", prompt = "", intent = "" } = {}) {
  const from = String(fromAlias || "").trim().toLowerCase();
  const to = String(toAlias || "").trim().toLowerCase();
  const body = normalizeDispatchIntent(intent || prompt);
  return createHash("sha256").update(`${from}|${to}|${body}`).digest("hex").slice(0, 16);
}

export function detectDispatchOscillation(entries = []) {
  const list = (Array.isArray(entries) ? entries : []).filter((e) => e && e.hash);
  const n = list.length;
  if (n < 2) {
    return { oscillating: false, pattern: "", repeatedHash: "", senderAlias: "" };
  }
  const last = list[n - 1];
  const prev = list[n - 2];
  if (last.hash === prev.hash && String(last.senderAlias || "").toLowerCase() === String(prev.senderAlias || "").toLowerCase()) {
    return {
      oscillating: true,
      pattern: "consecutive_repeat",
      repeatedHash: last.hash,
      senderAlias: last.senderAlias || "",
    };
  }
  if (n >= 4) {
    const a1 = list[n - 4];
    const b1 = list[n - 3];
    const a2 = list[n - 2];
    const b2 = list[n - 1];
    if (a1.hash === a2.hash && b1.hash === b2.hash && a1.hash !== b1.hash) {
      return {
        oscillating: true,
        pattern: "two_cycle",
        repeatedHash: b2.hash,
        senderAlias: b2.senderAlias || "",
      };
    }
  }
  const windowSlice = list.slice(-6);
  let freq = 0;
  for (const item of windowSlice) {
    if (item.hash === last.hash) freq += 1;
  }
  if (freq >= 3) {
    return {
      oscillating: true,
      pattern: "high_frequency",
      repeatedHash: last.hash,
      senderAlias: last.senderAlias || "",
    };
  }
  return { oscillating: false, pattern: "", repeatedHash: "", senderAlias: "" };
}

export function parseArbitrationVerdict(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;

  const tripMatch = text.match(/\bTRIP_BREAKER\b(?:\s*[:\-]\s*(.+))?/i);
  if (tripMatch) {
    return {
      verdict: "TRIP_BREAKER",
      delta: 0,
      reason: String(tripMatch[1] || "").trim().slice(0, 300),
    };
  }

  const finMatch = text.match(/\bFINALIZE\b(?:\s*[:\-]\s*(.+))?/i);
  if (finMatch) {
    return {
      verdict: "FINALIZE",
      delta: 0,
      reason: String(finMatch[1] || "").trim().slice(0, 300),
    };
  }

  const contMatch = text.match(/\bCONTINUE\b(?:\s*\+\s*(\d{1,2}))?(?:\s*[:\-]\s*(.+))?/i);
  if (contMatch) {
    const rawDelta = Number(contMatch[1] || 5);
    const delta = Math.max(1, Math.min(20, Number.isFinite(rawDelta) ? rawDelta : 5));
    return {
      verdict: "CONTINUE",
      delta,
      reason: String(contMatch[2] || "").trim().slice(0, 300),
    };
  }

  return null;
}

export function evaluateChainBudget({
  chain,
  softLimit,
  hardLimit,
  nextEntry = null,
} = {}) {
  const effectiveHard = Math.min(
    MAX_CHAIN_HARD_LIMIT,
    Math.max(2, Number(hardLimit ?? chain?.hardLimit ?? DEFAULT_CHAIN_HARD_LIMIT) || DEFAULT_CHAIN_HARD_LIMIT)
  );
  const effectiveSoft = Math.min(
    effectiveHard,
    Math.max(MIN_CHAIN_SOFT_LIMIT, Number(softLimit ?? chain?.softLimit ?? DEFAULT_CHAIN_SOFT_LIMIT) || DEFAULT_CHAIN_SOFT_LIMIT)
  );
  const currentSteps = Math.max(0, Number(chain?.stepCount || 0));
  const nextStep = currentSteps + 1;
  const history = Array.isArray(chain?.dispatchHashes) ? [...chain.dispatchHashes] : [];
  if (nextEntry && nextEntry.hash) {
    history.push({ ...nextEntry, step: nextStep });
  }

  if (nextStep >= effectiveHard) {
    return {
      decision: "hard_cap_trip",
      nextStep,
      softLimit: effectiveSoft,
      hardLimit: effectiveHard,
      history,
      reason: `Physical hard step limit reached (${nextStep}/${effectiveHard}).`,
    };
  }

  const oscillation = detectDispatchOscillation(history);
  if (oscillation.oscillating) {
    return {
      decision: "oscillation_bypass",
      nextStep,
      softLimit: effectiveSoft,
      hardLimit: effectiveHard,
      history,
      oscillation,
      reason: `Dispatch oscillation detected (${oscillation.pattern}) from @${oscillation.senderAlias || "master"}.`,
    };
  }

  if (nextStep >= effectiveSoft) {
    return {
      decision: "soft_arbitrate",
      nextStep,
      softLimit: effectiveSoft,
      hardLimit: effectiveHard,
      history,
      reason: `Soft step threshold reached (${nextStep}/${effectiveSoft}, hard cap ${effectiveHard}).`,
    };
  }

  return {
    decision: "allow",
    nextStep,
    softLimit: effectiveSoft,
    hardLimit: effectiveHard,
    history,
    reason: "",
  };
}

export function selectBypassArbiter(members = [], { excludeMemberIds = [], masterMemberId = "" } = {}) {
  const excluded = new Set((Array.isArray(excludeMemberIds) ? excludeMemberIds : []).filter(Boolean));
  if (masterMemberId) excluded.add(masterMemberId);
  const candidates = (Array.isArray(members) ? members : []).filter(
    (m) => m && m.id && !excluded.has(m.id) && m.status !== "offline"
  );
  const explicitArbiter = candidates.find((m) => m.role === "arbiter");
  if (explicitArbiter) return explicitArbiter;
  return candidates[0] || null;
}

export function buildArbitrationPrompt({
  room,
  chain,
  recentMessages = [],
  isBypassArbiter = false,
  oscillation = null,
} = {}) {
  const deltaLines = (Array.isArray(recentMessages) ? recentMessages : [])
    .slice(-10)
    .map((m) => {
      const who = m.senderAlias || m.senderKind || "node";
      const snippet = String(m.summary || m.content || "").replace(/\s+/g, " ").trim().slice(0, 180);
      return `- [${m.anchorUri}] (${m.kind}) @${who}: ${snippet}`;
    });

  const header = isBypassArbiter
    ? `[ROOM SEMANTIC ARBITRATION · BYPASS INDEPENDENT ARBITER]`
    : `[ROOM SEMANTIC ARBITRATION · SOFT THRESHOLD CHECKPOINT]`;

  const lines = [
    header,
    `Room: ${room?.title || room?.id || ""} (${room?.id || ""})`,
    `Chain: ${chain?.chainId || ""} | Step: ${chain?.stepCount || 0}/${chain?.softLimit || 10} (Hard Cap: ${chain?.hardLimit || 50})`,
    ...(oscillation?.oscillating
      ? [`Oscillation Alert: Repeated dispatch state detected (${oscillation.pattern}) from @${oscillation.senderAlias || "master"}.`]
      : []),
    "",
    "Recent Stage Delta Snapshot:",
    ...(deltaLines.length > 0 ? deltaLines : ["- (no recent delta messages)"]),
    "",
    "Respond with ONE explicit arbitration verdict on the first line:",
    "- CONTINUE +5 : grant additional steps (up to hard cap 50) and specify the concrete next move.",
    "- FINALIZE: <summary> : close the relay chain and deliver final synthesis to the user.",
    "- TRIP_BREAKER: <reason> : stop the chain immediately and escalate to the human operator.",
  ];
  return lines.join("\n");
}
