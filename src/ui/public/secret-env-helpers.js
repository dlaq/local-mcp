const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const PLACEHOLDER_VALUE_RE =
  /^(?:<[^>]+>|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|process\.env\.[A-Za-z0-9_]+|os\.environ\b.*|your[_-].*(?:key|secret|token|password)|placeholder|changeme|change[-_]?me|replace[-_]?me|example[_-]?(?:key|secret|token|password)|dummy|sample|none|null|undefined|true|false|[*•·xX]+)$/i;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN (?:([A-Z0-9 ]+) )?PRIVATE KEY-----(?:[\s\S]{16,}?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|[ \t]*\r?\n[A-Za-z0-9+/=\r\n]{24,})/;

const ENV_ASSIGNMENT_RE =
  /(?<![A-Za-z0-9_])(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*_(?:KEY|SECRET|TOKEN|PASSWORD))[ \t]*=[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`;,\r\n]+))/i;

const TOKEN_PATTERNS = [
  {
    re: /(?<![A-Za-z0-9_-])sk-ant-(?:api\d+-)?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/,
    suggestedKey: "ANTHROPIC_API_KEY",
  },
  {
    re: /(?<![A-Za-z0-9_-])sk-proj-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/,
    suggestedKey: "OPENAI_API_KEY",
  },
  {
    re: /(?<![A-Za-z0-9_-])sk-(?:live-|test-)?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/,
    suggestedKey: "OPENAI_API_KEY",
  },
  {
    re: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{16,}(?![A-Za-z0-9_-])/,
    suggestedKey: "GITHUB_TOKEN",
  },
  {
    re: /(?<![A-Za-z0-9_-])ghp_[A-Za-z0-9]{16,}(?![A-Za-z0-9_-])/,
    suggestedKey: "GITHUB_TOKEN",
  },
  {
    re: /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9_-])/,
    suggestedKey: "AWS_ACCESS_KEY_ID",
  },
  {
    re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/,
    suggestedKey: "GEMINI_API_KEY",
  },
  {
    re: /(?<![A-Za-z0-9_-])xox[baprs]-[0-9A-Za-z-]{16,}(?![A-Za-z0-9_-])/,
    suggestedKey: "SLACK_TOKEN",
  },
];

function noMatchResult() {
  return {
    detected: false,
    suggestedKey: "",
    extractedValue: "",
    matchStart: -1,
    matchEnd: -1,
  };
}

function sanitizeEnvKey(candidate, fallback = "API_KEY") {
  const upper = String(candidate || "").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  if (VALID_ENV_KEY_RE.test(upper)) return upper;
  return fallback;
}

function isLikelyPlaceholderValue(val) {
  const trimmed = String(val || "").trim();
  if (!trimmed || trimmed.length < 8) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  if (/^(.)\1+$/.test(trimmed)) return true;
  if (/^https?:\/\/[^:@\s]+$/i.test(trimmed)) return true;
  return false;
}

function resolvePemSuggestedKey(headerKind) {
  const kind = String(headerKind || "").trim().toUpperCase().replace(/\s+/g, "_");
  if (!kind) return "PRIVATE_KEY";
  if (kind === "OPENSSH") return "SSH_PRIVATE_KEY";
  return sanitizeEnvKey(`${kind}_PRIVATE_KEY`, "PRIVATE_KEY");
}

export function detectPotentialSecret(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return noMatchResult();

  const pemMatch = PEM_PRIVATE_KEY_RE.exec(raw);
  if (pemMatch) {
    const matchStart = pemMatch.index;
    const matchEnd = matchStart + pemMatch[0].length;
    return {
      detected: true,
      suggestedKey: resolvePemSuggestedKey(pemMatch[1]),
      extractedValue: pemMatch[0],
      matchStart,
      matchEnd,
    };
  }

  const assignMatch = ENV_ASSIGNMENT_RE.exec(raw);
  if (assignMatch) {
    const rawVarName = assignMatch[1];
    const extracted = String(assignMatch[2] ?? assignMatch[3] ?? assignMatch[4] ?? "").trim();
    if (!isLikelyPlaceholderValue(extracted)) {
      const matchStart = assignMatch.index;
      const matchEnd = matchStart + assignMatch[0].length;
      return {
        detected: true,
        suggestedKey: sanitizeEnvKey(rawVarName, "API_KEY"),
        extractedValue: extracted,
        matchStart,
        matchEnd,
      };
    }
  }

  for (const entry of TOKEN_PATTERNS) {
    const m = entry.re.exec(raw);
    if (m) {
      return {
        detected: true,
        suggestedKey: entry.suggestedKey,
        extractedValue: m[0],
        matchStart: m.index,
        matchEnd: m.index + m[0].length,
      };
    }
  }

  return noMatchResult();
}

export function buildEnvSafeReplacement(text, detected, envKey, envFile = ".env", options = {}) {
  const raw = String(text ?? "");
  const key = sanitizeEnvKey(envKey || detected?.suggestedKey || "API_KEY", "API_KEY");
  const file = String(envFile || ".env").trim() || ".env";
  const wholeText =
    typeof options.wholeText === "string" && options.wholeText
      ? options.wholeText
      : `Please use ${key} from ${file} (saved securely to ${file}).`;
  const inlineRef =
    typeof options.inlineRef === "string" && options.inlineRef
      ? options.inlineRef
      : `${key} (saved to ${file})`;

  if (
    detected &&
    detected.detected &&
    Number.isInteger(detected.matchStart) &&
    Number.isInteger(detected.matchEnd) &&
    detected.matchStart >= 0 &&
    detected.matchEnd > detected.matchStart &&
    detected.matchEnd <= raw.length
  ) {
    let before = raw.slice(0, detected.matchStart);
    let after = raw.slice(detected.matchEnd);
    const quotePairs = ['"', "'", "`"];
    for (const q of quotePairs) {
      if (before.endsWith(q) && after.startsWith(q)) {
        before = before.slice(0, -1);
        after = after.slice(1);
        break;
      }
    }

    let next =
      before.trim() === "" && after.trim() === ""
        ? wholeText
        : `${before}${inlineRef}${after}`;

    const secretVal = String(detected.extractedValue || "");
    if (secretVal && secretVal.length >= 6 && next.includes(secretVal)) {
      next = next.split(secretVal).join(key);
    }
    return next;
  }

  if (raw.trim() === "") {
    return wholeText;
  }
  return raw;
}
