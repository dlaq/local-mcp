export const WORKFLOW_PRESET_IDS = Object.freeze(["handoff", "advisor", "committee"]);

export const WORKFLOW_PRESETS = Object.freeze({
  handoff: Object.freeze({
    id: "handoff",
    slash: "/handoff",
    aliases: Object.freeze(["handoff", "paseo-handoff"]),
    titlePrefix: "[Handoff]",
    prefersNewSession: true,
    readOnly: false,
    instruction: [
      "[WORKFLOW PRESET: /handoff]",
      "Operate as the fresh receiving agent taking over this task with zero assumed prior context.",
      "Preserve the user's exact task semantics (investigate-only vs implement fix vs refactor).",
      "Work against concrete paths and produce a structured handoff summary containing:",
      "## Task / ## Context / ## Relevant files / ## Current state / ## What was tried / ## Decisions / ## Acceptance criteria / ## Constraints.",
    ].join("\n"),
  }),
  advisor: Object.freeze({
    id: "advisor",
    slash: "/advisor",
    aliases: Object.freeze(["advisor", "paseo-advisor"]),
    titlePrefix: "[Advisor]",
    prefersNewSession: false,
    readOnly: true,
    instruction: [
      "[WORKFLOW PRESET: /advisor]",
      "Provide an independent architectural second opinion grounded in the actual workspace files.",
      "Evaluate risks, tradeoffs, alternatives, and deliver a sharp recommendation with concrete reasoning.",
      "This is analysis only. Do NOT edit, create, or delete any files. Do NOT write code.",
    ].join("\n"),
  }),
  committee: Object.freeze({
    id: "committee",
    slash: "/committee",
    aliases: Object.freeze(["committee", "paseo-committee"]),
    titlePrefix: "[Committee]",
    prefersNewSession: true,
    readOnly: true,
    instruction: [
      "[WORKFLOW PRESET: /committee]",
      "Step back to perform deep root-cause analysis and produce a verified multi-perspective architectural plan.",
      "Examine counter-arguments, failure modes, edge cases, and synthesize a clear consensus recommendation.",
      "This is analysis only. Do NOT edit, create, or delete any files. Do NOT write code.",
    ].join("\n"),
  }),
});

const ALIAS_TO_PRESET = new Map();
for (const preset of Object.values(WORKFLOW_PRESETS)) {
  ALIAS_TO_PRESET.set(preset.id, preset.id);
  for (const alias of preset.aliases) {
    ALIAS_TO_PRESET.set(alias, preset.id);
  }
}

export function normalizeWorkflowPresetId(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/^[/|$]+/, "")
    .replace(/^skill:/i, "")
    .toLowerCase();
  return ALIAS_TO_PRESET.get(clean) || "";
}

/**
 * Parse a leading slash workflow command such as `/handoff ...`, `/advisor --profile ...`, `/committee ...`.
 */
export function parseSlashPresetCommand(rawPrompt) {
  const text = String(rawPrompt || "").trim();
  if (!text) {
    return { matched: false, presetId: "", profileArg: "", forwardedSkills: [], remainingPrompt: "" };
  }
  const lead = text.match(/^\/(?:skill:)?([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
  if (!lead) {
    return { matched: false, presetId: "", profileArg: "", forwardedSkills: [], remainingPrompt: text };
  }
  const presetId = normalizeWorkflowPresetId(lead[1]);
  if (!presetId) {
    return { matched: false, presetId: "", profileArg: "", forwardedSkills: [], remainingPrompt: text };
  }

  let rest = String(lead[2] || "").trim();
  let profileArg = "";
  const profileMatch = rest.match(/(?:^|\s)--profile\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (profileMatch) {
    profileArg = String(profileMatch[1] || profileMatch[2] || profileMatch[3] || "").trim();
    rest = `${rest.slice(0, profileMatch.index)} ${rest.slice((profileMatch.index || 0) + profileMatch[0].length)}`.trim();
  }

  const forwardedSkills = [];
  if (presetId === "advisor" || presetId === "committee") {
    const skillMatch = rest.match(/^(?:\/(?:skill:)?|\$)([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
    if (skillMatch && !normalizeWorkflowPresetId(skillMatch[1])) {
      forwardedSkills.push(skillMatch[1]);
      rest = String(skillMatch[2] || "").trim();
    }
  }

  return {
    matched: true,
    presetId,
    profileArg,
    forwardedSkills,
    remainingPrompt: rest,
  };
}

/**
 * Format active workflow preset instruction blocks cleanly without duplicating directives.
 */
export function buildWorkflowPresetInstruction({
  presets = [],
  profileArg = "",
  forwardedSkills = [],
} = {}) {
  const list = [];
  const seen = new Set();
  for (const raw of Array.isArray(presets) ? presets : [presets]) {
    const id = normalizeWorkflowPresetId(raw);
    if (id && !seen.has(id)) {
      seen.add(id);
      list.push(WORKFLOW_PRESETS[id]);
    }
  }
  if (list.length === 0) return "";
  const sections = list.map((p) => p.instruction);
  if (profileArg) {
    sections.push(`[PREFERRED PROFILE]\nTarget perspective/profile requested: ${profileArg}`);
  }
  if (Array.isArray(forwardedSkills) && forwardedSkills.length > 0) {
    const skillLines = forwardedSkills.map(
      (sk) => `Invoke the \`${sk}\` skill against this task and follow its instructions before answering.`
    );
    sections.push(`[FORWARDED SKILLS]\n${skillLines.join("\n")}`);
  }
  return sections.join("\n\n");
}
