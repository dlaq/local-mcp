export const USER_MSG_COLLAPSE_MAX_LINES = 6;
export const USER_MSG_COLLAPSE_MAX_CHARS = 380;

export function analyzeUserMessageCollapse(text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!normalized) {
    return { shouldCollapse: false, lineCount: 0, charCount: 0 };
  }
  const lineCount = normalized.split("\n").length;
  const charCount = normalized.length;
  return {
    shouldCollapse: lineCount > USER_MSG_COLLAPSE_MAX_LINES || charCount > USER_MSG_COLLAPSE_MAX_CHARS,
    lineCount,
    charCount,
  };
}

export function shouldCollapseUserMessage(text) {
  return analyzeUserMessageCollapse(text).shouldCollapse;
}

export function getUserMessageCollapseKey(scopeId, item, idx = 0) {
  const scope = String(scopeId || "session");
  if (item && item.seq !== undefined && item.seq !== null && String(item.seq).trim() !== "") {
    return `${scope}::u::${String(item.seq).trim()}`;
  }
  if (item && item._optimisticId) {
    return `${scope}::uopt::${String(item._optimisticId)}`;
  }
  return `${scope}::uidx::${Number.isFinite(Number(idx)) ? Number(idx) : 0}`;
}
