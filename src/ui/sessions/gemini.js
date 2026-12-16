import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { sanitizeSensitiveText } from "../../agents/store.js";
import { enrichToolStepWithOutput } from "../tool-normalizer.js";
import {
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  extractContentText,
  foldTimelineItems,
  normalizeToolStep,
  stripInjectedXml,
  summarizeTitle,
} from "./io-cache.js";

export function parseGeminiChatFile(fp, rootCwd = "", needFull = false) {
  const st = statSync(fp);
  const data = JSON.parse(readFileSync(fp, "utf8"));
  const sid = String(data.sessionId || path.basename(fp).replace(/\.json$/i, ""));
  const cwd = String(data.cwd || rootCwd || "");
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  const firstUser = msgs.find((m) => m?.role === "user" || m?.type === "user");
  const firstTxt = extractContentText(firstUser?.parts || firstUser?.content || "");
  let model = "";
  let contextTokens = 0;
  const rawItems = [];
  const toolMap = new Map();

  for (const m of msgs) {
    if (!m) continue;
    if (m.model) model = String(m.model);
    if (m.usageMetadata?.promptTokenCount) contextTokens = Number(m.usageMetadata.promptTokenCount);
    if (!needFull) continue;
    const time = m.timestamp || "";
    const role = m.role === "user" || m.type === "user" ? "user" : "assistant";

    if (Array.isArray(m.thoughts)) {
      for (const th of m.thoughts) {
        const thText = typeof th === "string" ? th : th?.description || th?.subject || th?.text || "";
        if (thText) rawItems.push({ kind: "thinking", text: thText, time });
      }
    }

    const parts = Array.isArray(m.parts) ? m.parts : Array.isArray(m.content) ? m.content : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.thought && typeof part.text === "string" && part.text.trim()) {
        rawItems.push({ kind: "thinking", text: part.text.trim(), time });
        continue;
      }
      const fc = part.functionCall || part.toolCall || (part.type === "tool_use" || part.type === "function_call" ? part : null);
      if (fc) {
        const callId = String(fc.id || fc.callId || fc.call_id || "");
        const step = normalizeToolStep(
          {
            id: callId,
            name: fc.name || fc.toolName || fc.function?.name || "tool",
            arguments: fc.args ?? fc.arguments ?? fc.input ?? fc.parameters ?? fc.function?.arguments ?? {},
            time,
          },
          cwd
        );
        const toolItem = { kind: "tool", ...step };
        rawItems.push(toolItem);
        if (callId) toolMap.set(callId, toolItem);
        continue;
      }
      const fr = part.functionResponse || part.toolResult || (part.type === "tool_result" ? part : null);
      if (fr) {
        const refId = String(fr.id || fr.callId || fr.call_id || fr.tool_use_id || "");
        const target = refId ? toolMap.get(refId) : null;
        if (target) {
          const outVal = fr.response ?? fr.output ?? fr.result ?? fr.content ?? "";
          enrichToolStepWithOutput(
            target,
            typeof outVal === "string" ? outVal : JSON.stringify(outVal),
            { isError: Boolean(fr.isError || fr.is_error || fr.error), sanitize: sanitizeSensitiveText }
          );
        }
      }
    }

    if (Array.isArray(m.toolCalls)) {
      for (const tc of m.toolCalls) {
        if (!tc || typeof tc !== "object") continue;
        const callId = String(tc.id || tc.callId || tc.call_id || "");
        if (callId && toolMap.has(callId)) continue;
        const step = normalizeToolStep(
          {
            id: callId,
            name: tc.name || tc.displayName || tc.toolName || tc.function?.name || "tool",
            arguments: tc.args ?? tc.arguments ?? tc.input ?? tc.parameters ?? {},
            output: tc.resultDisplay ?? tc.result ?? tc.output ?? "",
            isError: tc.status === "error" || Boolean(tc.error),
            time: tc.timestamp || time,
          },
          cwd
        );
        const toolItem = { kind: "tool", ...step };
        rawItems.push(toolItem);
        if (callId) toolMap.set(callId, toolItem);
      }
    }

    const nonThoughtParts = parts.length > 0 ? parts.filter((p) => !p?.thought) : m.parts || m.content || "";
    const text = stripInjectedXml(extractContentText(nonThoughtParts));
    if (text) {
      const hasCalls = Boolean(Array.isArray(m.toolCalls) && m.toolCalls.length > 0);
      rawItems.push({ kind: role, text, ...(role === "assistant" && hasCalls ? { isStageReply: true } : {}), time });
    }
  }

  const usage =
    model || contextTokens > 0
      ? { ...(model ? { model } : {}), ...(contextTokens > 0 ? { contextTokens } : {}) }
      : undefined;

  return buildSessionSummary({
    engine: "gemini",
    sessionId: sid,
    title: summarizeTitle(firstTxt, cwd ? `${path.basename(cwd)} · ${sid.slice(0, 8)}` : `Gemini ${sid.slice(0, 8)}`),
    cwd,
    status: "ready",
    mtimeMs: st.mtimeMs,
    sourcePath: fp,
    sourceMtimeMs: st.mtimeMs,
    sourceSize: st.size,
    preview: summarizeTitle(firstTxt, ""),
    usage,
    canReply: true,
    canStop: false,
    timeline: needFull ? foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: "ready", cwd }) : undefined,
  });
}

export function loadGeminiSessionDetail(homeDir, sessionId, existingMeta = null) {
  if (existingMeta?.sourcePath && existsSync(existingMeta.sourcePath)) {
    try {
      return parseGeminiChatFile(existingMeta.sourcePath, existingMeta.cwd || "", true);
    } catch {}
  }
  const tmpRoot = path.join(homeDir, ".gemini", "tmp");
  if (!existsSync(tmpRoot)) return existingMeta || null;
  try {
    for (const sub of readdirSync(tmpRoot)) {
      const subDir = path.join(tmpRoot, sub);
      let rootCwd = "";
      const rootFile = path.join(subDir, ".project_root");
      if (existsSync(rootFile)) {
        try { rootCwd = readFileSync(rootFile, "utf8").trim(); } catch {}
      }
      const chatsDir = path.join(subDir, "chats");
      if (!existsSync(chatsDir)) continue;
      for (const f of readdirSync(chatsDir)) {
        if (!f.endsWith(".json")) continue;
        const fp = path.join(chatsDir, f);
        try {
          const data = JSON.parse(readFileSync(fp, "utf8"));
          const sid = String(data.sessionId || f.replace(/\.json$/i, ""));
          if (sid === sessionId) {
            return parseGeminiChatFile(fp, rootCwd, true);
          }
        } catch {}
      }
    }
  } catch {}
  return existingMeta || null;
}

export function scanGeminiSessions(homeDir) {
  const tmpRoot = path.join(homeDir, ".gemini", "tmp");
  if (!existsSync(tmpRoot)) return [];
  const results = [];
  try {
    for (const sub of readdirSync(tmpRoot)) {
      const subDir = path.join(tmpRoot, sub);
      let rootCwd = "";
      const rootFile = path.join(subDir, ".project_root");
      if (existsSync(rootFile)) {
        try { rootCwd = readFileSync(rootFile, "utf8").trim(); } catch {}
      }
      const chatsDir = path.join(subDir, "chats");
      if (!existsSync(chatsDir)) continue;
      for (const f of readdirSync(chatsDir)) {
        if (!f.endsWith(".json")) continue;
        const fp = path.join(chatsDir, f);
        try {
          results.push(parseGeminiChatFile(fp, rootCwd, false));
        } catch {}
      }
    }
  } catch {}
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function scanGeminiSessionIds(homeDir, maxItems) {
  const tmpRoot = path.join(homeDir, ".gemini", "tmp");
  if (!existsSync(tmpRoot)) return [];
  const files = [];
  try {
    for (const sub of readdirSync(tmpRoot)) {
      const chatsDir = path.join(tmpRoot, sub, "chats");
      if (!existsSync(chatsDir)) continue;
      for (const f of readdirSync(chatsDir)) {
        if (!f.endsWith(".json")) continue;
        const fp = path.join(chatsDir, f);
        try {
          const st = statSync(fp);
          files.push({ fp, name: f, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  } catch {
    return [];
  }
  return files
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxItems)
    .map((f) => {
      let sid = f.name.replace(/\.json$/i, "");
      try {
        const data = JSON.parse(readFileSync(f.fp, "utf8"));
        if (data?.sessionId) sid = String(data.sessionId);
      } catch {}
      return { engine: "gemini", sessionId: sid, updatedAt: new Date(f.mtimeMs).toISOString() };
    });
}
