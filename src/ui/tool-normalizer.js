import path from "node:path";

const DETAIL_PRIORITY_KEYS = [
  "file_path",
  "path",
  "TargetFile",
  "AbsolutePath",
  "command",
  "cmd",
  "script",
  "CommandLine",
  "pattern",
  "query",
  "url",
  "target",
  "agent_id",
  "to_agent",
  "Recipient",
  "recipient",
  "name",
  "title",
  "description",
  "question",
  "reason",
  "prompt",
  "message",
];

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif|tiff?)$/i;
const DETAIL_TRUNCATE_LIMIT = 4800;

function defaultSanitize(s) {
  return String(s || "");
}

export function cleanToolPathString(rawPath) {
  let s = String(rawPath || "").trim();
  if (!s) return "";
  for (let i = 0; i < 2; i += 1) {
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      try {
        const parsed = JSON.parse(s);
        if (typeof parsed === "string") {
          s = parsed.trim();
          continue;
        }
      } catch {}
    }
    if (
      (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
      (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
      (s.startsWith("`") && s.endsWith("`") && s.length >= 2)
    ) {
      s = s.slice(1, -1).trim();
      continue;
    }
    break;
  }
  s = s.replace(/^["'`]+|["'`]+$/g, "").trim();
  return s.replace(/^\\\\\?\\/, "");
}

function getBaseName(rawPath) {
  const clean = cleanToolPathString(rawPath).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!clean) return "";
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function isDirectoryToolShort(c) {
  return (
    c === "listdirectory" ||
    c === "listdir" ||
    c === "listprojects" ||
    c === "listsessions" ||
    c === "listfiles" ||
    c === "ls"
  );
}

function isImagePath(rawPath) {
  const clean = String(rawPath || "").trim().split(/[?#]/)[0];
  return IMAGE_EXT_RE.test(clean);
}

export function resolveOpenFilePath(rawPath, cwd = "") {
  let trimmed = cleanToolPathString(rawPath);
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return "";
  if (/^file:\/\//i.test(trimmed)) {
    try {
      trimmed = decodeURIComponent(trimmed.replace(/^file:\/+/i, ""));
      if (/^[a-zA-Z]:/.test(trimmed)) {
        trimmed = trimmed.replace(/\//g, "\\");
      } else if (!trimmed.startsWith("/")) {
        trimmed = `/${trimmed}`;
      }
    } catch {
      return "";
    }
  }
  if (/[*?]/.test(trimmed) || /[\r\n]/.test(trimmed)) return "";
  const isAbs = /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\\\");
  if (!isAbs && cwd) {
    const useWin = /^[a-zA-Z]:/.test(cwd) || cwd.includes("\\");
    return useWin ? path.win32.resolve(cwd, trimmed) : path.posix.resolve(cwd, trimmed);
  }
  return trimmed;
}

export function extractShortToolName(rawName) {
  const raw = String(rawName || "tool").trim();
  if (!raw) return "tool";
  if (raw.includes("__")) return raw.split("__").pop() || raw;
  if (raw.includes(":")) return raw.split(":").pop() || raw;
  if (raw.includes(".") && !raw.includes("/") && !raw.includes("\\")) {
    return raw.split(".").pop() || raw;
  }
  return raw;
}

/**
 * Classify a tool name (and optional arguments) into a canonical UI category.
 */
export function classifyToolVariant(rawName, rawArgs = null) {
  const short = extractShortToolName(rawName);
  const n = short.toLowerCase();
  const c = n.replace(/[-_\s/]/g, "");

  if (
    c === "readimage" ||
    c === "imageview" ||
    c === "viewimage" ||
    c === "inspectimage" ||
    c === "ocrimage" ||
    c === "takescreenshot" ||
    c === "screenshot"
  ) {
    return "image";
  }

  if (
    c === "read" ||
    c === "readfile" ||
    c === "readfilecontent" ||
    c === "readworkspacefile" ||
    c === "cat" ||
    c === "head" ||
    c === "tail" ||
    c === "viewfile" ||
    c === "viewfileoutline" ||
    c === "viewcodeitem" ||
    c === "listdirectory" ||
    c === "listdir" ||
    c === "listprojects" ||
    c === "listsessions" ||
    c === "readsession" ||
    c === "quickoutline" ||
    c === "fastquickoutline" ||
    c === "readslices" ||
    c === "fastreadslices" ||
    c === "computerstatus" ||
    c === "getgoal" ||
    c === "schedulelist" ||
    c === "scheduleview" ||
    c === "joblist" ||
    c === "joboutput" ||
    c === "terminalread" ||
    c === "terminallist" ||
    n.endsWith("_inspect") ||
    c.endsWith("inspect") ||
    c.endsWith("inspectlist") ||
    c.endsWith("inspectquery")
  ) {
    if (rawArgs && (c === "read" || c === "readfile" || c === "readfilecontent" || c === "readworkspacefile" || c === "viewfile")) {
      const { obj } = parseArgsSafe(rawArgs);
      const candPath = obj?.file_path || obj?.path || obj?.TargetFile || obj?.AbsolutePath || obj?.Path || obj?.file || "";
      if (candPath && isImagePath(candPath)) {
        return "image";
      }
    }
    return "read";
  }

  if (
    c === "edit" ||
    c === "editfile" ||
    c === "applypatch" ||
    c === "filechange" ||
    c === "replacefilecontent" ||
    c === "multireplacefilecontent" ||
    c === "replaceinfile" ||
    c === "patchfile" ||
    c === "multiedit" ||
    c === "notebookedit" ||
    c === "deletefile" ||
    c === "movefile" ||
    c === "applyedits" ||
    c === "fastapplyedits"
  ) {
    return "edit";
  }

  if (c === "write" || c === "writefile" || c === "writetofile" || c === "createfile" || c === "transferfile") {
    return "write";
  }

  if (
    c === "bash" ||
    c === "pwsh" ||
    c === "powershell" ||
    c === "cmd" ||
    c === "sh" ||
    c === "zsh" ||
    c === "shell" ||
    c === "shellcommand" ||
    c === "runshell" ||
    c === "runpowershell" ||
    c === "runapplescript" ||
    c === "runcommand" ||
    c === "executebash" ||
    c === "exec" ||
    c === "execcommand" ||
    c === "executecommand" ||
    c === "localshellcall" ||
    c === "commandexecution" ||
    c === "writestdin" ||
    c === "sendcommandinput" ||
    c === "commandstatus" ||
    c === "runinterminal" ||
    c === "terminalopen" ||
    c === "terminalwrite" ||
    c === "terminalclose" ||
    c === "codediagnostics" ||
    c === "runcode" ||
    c === "cuaruncode" ||
    c === "bashtool" ||
    c === "commandrun" ||
    c === "slashcommand" ||
    c === "runchecks" ||
    c === "fastrunchecks"
  ) {
    return "bash";
  }

  if (
    c === "grep" ||
    c === "glob" ||
    c === "searchfiles" ||
    c === "findbyname" ||
    c === "findfiles" ||
    c === "listfiles" ||
    c === "grepsearch" ||
    c === "ripgrep" ||
    c === "rg" ||
    c === "find" ||
    c === "batchsearch" ||
    c === "fastbatchsearch" ||
    c === "cachesearch"
  ) {
    return "search";
  }

  if (
    c === "websearch" ||
    c === "websearchcall" ||
    c === "webfetch" ||
    c === "searchweb" ||
    c === "readurlcontent" ||
    c === "multisearch" ||
    c === "platformsearch" ||
    c === "advancedsearch" ||
    c === "domainsearch" ||
    c === "videosearch" ||
    c === "research" ||
    c === "weather" ||
    c === "search" ||
    c === "browse" ||
    n.startsWith("browser_")
  ) {
    return "web";
  }

  if (
    c === "todowrite" ||
    c === "updateplan" ||
    c === "updatesteps" ||
    c === "taskcreate" ||
    c === "taskupdate" ||
    c === "creategoal" ||
    c === "updategoal" ||
    c === "plan"
  ) {
    return "todo";
  }

  if (
    c === "askuserquestion" ||
    c === "askquestion" ||
    c === "askuser" ||
    c === "requestuserinput" ||
    c === "userinput" ||
    c === "question" ||
    c === "approvalasked" ||
    c === "approval" ||
    c === "clarify" ||
    c === "confirm"
  ) {
    return "ask";
  }

  if (
    c === "subagent" ||
    c === "subagentfork" ||
    c === "subagentactivity" ||
    c === "collabagenttoolcall" ||
    n.startsWith("agent_") ||
    c === "sendmessage" ||
    c === "listagents" ||
    c === "waitagent" ||
    c === "spawnteammate" ||
    c === "spawnagent" ||
    c === "sendinput" ||
    c === "closeagent" ||
    c === "managesubagents" ||
    c === "workflow" ||
    c === "invokesubagent" ||
    c === "task" ||
    c === "agent" ||
    c === "swarm" ||
    c === "sleep"
  ) {
    return "agent";
  }

  return "others";
}

/**
 * Resolve a stable canonical tool identifier across platforms.
 */
export function resolveCanonicalToolName(shortName, variant = "others") {
  const c = String(shortName || "").toLowerCase().replace(/[-_\s/]/g, "");
  if (variant === "image") {
    return c === "takescreenshot" || c === "screenshot" ? "take_screenshot" : "view_image";
  }
  if (variant === "read") {
    if (isDirectoryToolShort(c)) return "list_directory";
    if (c === "viewfileoutline" || c === "quickoutline" || c === "fastquickoutline") return "view_outline";
    if (c === "viewcodeitem") return "view_code_item";
    return "read_file";
  }
  if (variant === "edit") {
    if (c === "applypatch" || c === "filechange") return "apply_patch";
    if (c === "deletefile") return "delete_file";
    if (c === "movefile") return "move_file";
    return "edit_file";
  }
  if (variant === "write") return "write_file";
  if (variant === "bash") {
    if (c === "runcode" || c === "cuaruncode") return "run_code";
    if (c === "codediagnostics") return "code_diagnostics";
    if (c === "writestdin" || c === "sendcommandinput") return "write_stdin";
    return "run_shell";
  }
  if (variant === "search") {
    if (c === "glob" || c === "findbyname" || c === "findfiles" || c === "listfiles") return "find_files";
    return "search_code";
  }
  if (variant === "web") {
    if (c === "webfetch" || c === "readurlcontent") return "web_fetch";
    if (String(shortName || "").toLowerCase().startsWith("browser_")) return String(shortName).toLowerCase();
    return "web_search";
  }
  if (variant === "todo") return "update_plan";
  if (variant === "ask") return c.includes("approval") ? "approval_request" : "ask_user";
  if (variant === "agent") {
    if (c === "agentdispatch") return "agent_dispatch";
    if (c === "agentnotify" || c === "sendmessage") return "agent_notify";
    if (c === "agentresult") return "agent_result";
    if (c === "sleep") return "sleep";
    return "agent_collab";
  }
  return String(shortName || "tool").toLowerCase().replace(/[^a-z0-9_]+/g, "_");
}

export function parseArgsSafe(rawArgs) {
  if (!rawArgs) return { obj: null, rawText: "" };
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    try {
      return { obj: rawArgs, rawText: JSON.stringify(rawArgs, null, 2) };
    } catch {
      return { obj: rawArgs, rawText: "" };
    }
  }
  const str = String(rawArgs).trim();
  if (!str) return { obj: null, rawText: "" };
  if (str.startsWith("{")) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { obj: parsed, rawText: str };
      }
    } catch {}
  }
  return { obj: null, rawText: str };
}

export function formatCompactPath(filePath, cwd = "") {
  const raw = cleanToolPathString(filePath);
  if (!raw) return "";
  const normRaw = raw.replace(/\\/g, "/");
  const normCwd = String(cwd || "")
    .trim()
    .replace(/^\\\\\?\\/, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (normCwd && normRaw.toLowerCase().startsWith(`${normCwd.toLowerCase()}/`)) {
    return normRaw.slice(normCwd.length + 1);
  }
  const parts = normRaw.split("/").filter(Boolean);
  if (parts.length <= 3) return normRaw;
  return `.../${parts.slice(-3).join("/")}`;
}

export function extractPatchMeta(patchText, cwd = "") {
  const lines = String(patchText || "").replace(/\r\n/g, "\n").split("\n");
  const files = [];
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    const m1 = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/);
    const m2 = !m1 ? line.match(/^\+\+\+\s+(?:b\/)?(.+)$/) : null;
    const target = (m1?.[1] || m2?.[1] || "").trim();
    if (target && target !== "/dev/null") {
      const cleanTarget = formatCompactPath(target, cwd);
      if (cleanTarget && !files.includes(cleanTarget)) files.push(cleanTarget);
    }
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return {
    files,
    added,
    removed,
    preview: lines.slice(0, 140).join("\n").slice(0, DETAIL_TRUNCATE_LIMIT),
  };
}

/**
 * Compute concise line-level diff preview while trimming unchanged prefix/suffix lines.
 */
export function buildEditDiffPreview(oldStr, newStr, { startLine = null } = {}) {
  const rawOld = String(oldStr ?? "").replace(/\r\n/g, "\n");
  const rawNew = String(newStr ?? "").replace(/\r\n/g, "\n");
  const oldLines = rawOld ? rawOld.split("\n") : [];
  const newLines = rawNew ? rawNew.split("\n") : [];

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const trimmedOld = oldLines.slice(prefix, oldLines.length - suffix);
  const trimmedNew = newLines.slice(prefix, newLines.length - suffix);
  const removed = trimmedOld.length;
  const added = trimmedNew.length;

  const previewLines = [];
  if (Number.isFinite(Number(startLine)) && Number(startLine) > 0) {
    const hunkStart = Number(startLine) + prefix;
    previewLines.push(`@@ -${hunkStart},${Math.max(1, removed)} +${hunkStart},${Math.max(1, added)} @@`);
  }
  for (const l of oldLines.slice(Math.max(0, prefix - 2), prefix)) {
    previewLines.push(` ${l}`);
  }
  for (const l of trimmedOld.slice(0, 40)) previewLines.push(`-${l}`);
  if (trimmedOld.length > 40) previewLines.push(`... (-${trimmedOld.length - 40} lines)`);
  for (const l of trimmedNew.slice(0, 48)) previewLines.push(`+${l}`);
  if (trimmedNew.length > 48) previewLines.push(`... (+${trimmedNew.length - 48} lines)`);
  for (const l of newLines.slice(newLines.length - suffix, newLines.length - suffix + 2)) {
    previewLines.push(` ${l}`);
  }

  return {
    added,
    removed,
    preview: previewLines.join("\n").slice(0, DETAIL_TRUNCATE_LIMIT),
  };
}

export function extractExitCode(outputText, metaDetail = "") {
  const combined = `${metaDetail || ""}\n${outputText || ""}`;
  const m =
    combined.match(/\[exit code:\s*(-?\d+)\]/i) ||
    combined.match(/\bexit code:\s*(-?\d+)\b/i) ||
    combined.match(/Process exited with code\s+(-?\d+)/i) ||
    combined.match(/"exit_?code"\s*:\s*(-?\d+)/i);
  if (!m) return null;
  const code = Number(m[1]);
  return Number.isFinite(code) ? code : null;
}

export function unwrapStructuredToolOutput(rawOutput) {
  if (rawOutput === null || rawOutput === undefined) {
    return { text: "", exitCode: null, durationMs: 0, rawObj: null };
  }
  if (typeof rawOutput === "object" && !Array.isArray(rawOutput)) {
    const outText =
      typeof rawOutput.output === "string"
        ? rawOutput.output
        : typeof rawOutput.stdout === "string"
        ? [rawOutput.stdout, rawOutput.stderr].filter(Boolean).join("\n")
        : JSON.stringify(rawOutput);
    const meta = rawOutput.metadata || rawOutput;
    const rawCode = meta.exit_code ?? meta.exitCode;
    const exitCode = rawCode !== undefined && rawCode !== null && Number.isFinite(Number(rawCode)) ? Number(rawCode) : null;
    const durSec = Number(meta.duration_seconds ?? meta.durationSeconds);
    const durMs = Number(meta.duration_ms ?? meta.durationMs);
    const durationMs =
      Number.isFinite(durMs) && durMs > 0
        ? Math.round(durMs)
        : Number.isFinite(durSec) && durSec > 0
        ? Math.round(durSec * 1000)
        : 0;
    return { text: outText, exitCode, durationMs, rawObj: rawOutput };
  }

  const str = String(rawOutput);
  const trimmed = str.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        if ("output" in parsed || "stdout" in parsed || "metadata" in parsed) {
          return unwrapStructuredToolOutput(parsed);
        }
        return { text: str, exitCode: null, durationMs: 0, rawObj: parsed };
      }
    } catch {}
  }

  return { text: str, exitCode: null, durationMs: 0, rawObj: null };
}

export function cleanToolOutput(rawOutput, sanitize = defaultSanitize) {
  const unwrapped = unwrapStructuredToolOutput(rawOutput);
  let txt = String(unwrapped.text || "");
  if (!txt) return "";
  const contentMatch = txt.match(/<content>\n?([\s\S]*?)(?:\n?\(End of file[^\n]*\))?\s*<\/content>/i);
  if (contentMatch) txt = contentMatch[1];
  txt = sanitize(txt).trim();
  if (txt.length <= DETAIL_TRUNCATE_LIMIT) return txt;
  return `${txt.slice(0, 2600)}\n...\n${txt.slice(-1800)}`;
}

export function unwrapShellCommand(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  const bashMatch = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-(?:lc|c)\s+([\s\S]+)$/.exec(s);
  if (bashMatch) s = bashMatch[1].trim();
  const psMatch = /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-[^\s]+\s+)*-Command\s+([\s\S]+)$/i.exec(s);
  if (psMatch) s = psMatch[1].trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function summarizeShellFirstLine(cmdStr) {
  const clean = unwrapShellCommand(cmdStr);
  if (!clean) return "";
  const firstLine = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#"));
  const chosen = (firstLine || clean).replace(/\s+/g, " ").trim();
  return chosen.length > 120 ? `${chosen.slice(0, 117)}...` : chosen;
}

function summarizeInlineExecScript(code) {
  const text = String(code || "").trim();
  if (!text) return "";
  const mcpMatch = text.match(/tools\.([a-zA-Z0-9_.-]+)\s*\(/);
  if (mcpMatch) {
    const fnName = extractShortToolName(mcpMatch[1]);
    const cmdHint = text.match(/(?:script|command|cmd|action|target|to_agent)\s*:\s*['"]([^'"]{2,90})['"]/);
    if (cmdHint) return `${fnName}: ${cmdHint[1]}`;
    return `exec -> ${fnName}()`;
  }
  const firstMeaningful = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("//") && !l.startsWith("#"));
  return (firstMeaningful || text).replace(/\s+/g, " ").slice(0, 120);
}

function parseJsonValueSafe(rawVal, maxDepth = 2) {
  let cur = rawVal;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (typeof cur !== "string") return cur;
    const trimmed = cur.trim();
    if (!trimmed) return null;
    try {
      cur = JSON.parse(trimmed);
    } catch {
      return depth === 0 ? null : cur;
    }
  }
  return cur;
}

function normalizeAskOptionsList(rawOptions, sanitize = defaultSanitize) {
  const parsed = typeof rawOptions === "string" ? parseJsonValueSafe(rawOptions, 2) : rawOptions;
  if (!Array.isArray(parsed)) return [];
  const options = [];
  for (const opt of parsed) {
    if (typeof opt === "string") {
      const label = sanitize(opt.trim());
      if (label) options.push({ label, description: "" });
    } else if (opt && typeof opt === "object") {
      const label = sanitize(String(opt.label || opt.title || opt.name || opt.value || opt.text || "").trim());
      const description = sanitize(String(opt.description || opt.desc || opt.detail || "").trim());
      if (label || description) {
        options.push({
          label: label || description,
          description: label ? description : "",
        });
      }
    }
  }
  return options;
}

export function extractAskQuestionsPayload(rawArgs, { sanitize = defaultSanitize, fallbackPrompt = "" } = {}) {
  const { obj } = typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
    ? { obj: rawArgs }
    : parseArgsSafe(rawArgs);

  const srcObj =
    obj && typeof obj === "object" && !Array.isArray(obj)
      ? obj
      : Array.isArray(obj)
      ? { questions: obj }
      : null;

  const questions = [];
  const rawQuestions =
    typeof srcObj?.questions === "string"
      ? parseJsonValueSafe(srcObj.questions, 2)
      : srcObj?.questions;

  if (Array.isArray(rawQuestions) && rawQuestions.length > 0) {
    for (const q of rawQuestions) {
      if (!q || typeof q !== "object") continue;
      const header = sanitize(String(q.header || q.title || "").trim());
      const question = sanitize(String(q.question || q.prompt || q.text || "").trim());
      const options = normalizeAskOptionsList(q.options, sanitize);
      const multiSelect = Boolean(q.is_multi_select ?? q.multiSelect ?? q.multi_select);
      const allowFreeform = q.allow_freeform !== false;
      if (question || options.length > 0) {
        questions.push({
          header,
          question: question || header,
          multiSelect,
          allowFreeform,
          options,
        });
      }
    }
  } else if (srcObj && (srcObj.question || srcObj.prompt || srcObj.reason || srcObj.options)) {
    const header = sanitize(String(srcObj.header || "").trim());
    const question = sanitize(String(srcObj.question || srcObj.prompt || srcObj.reason || fallbackPrompt || "").trim());
    const options = normalizeAskOptionsList(srcObj.options, sanitize);
    const multiSelect = Boolean(srcObj.is_multi_select ?? srcObj.multiSelect ?? srcObj.multi_select);
    const allowFreeform = srcObj.allow_freeform !== false;
    if (question || options.length > 0) {
      questions.push({
        header,
        question: question || header,
        multiSelect,
        allowFreeform,
        options,
      });
    }
  } else if (fallbackPrompt) {
    const cleanPrompt = sanitize(String(fallbackPrompt).trim());
    if (cleanPrompt) {
      questions.push({
        header: "",
        question: cleanPrompt,
        multiSelect: false,
        allowFreeform: true,
        options: [],
      });
    }
  }

  if (questions.length === 0) return null;
  return { questions };
}

function formatAskStep(obj, rawText) {
  let summary = "";
  let suffix = "";
  let optionCount = 0;
  const lines = [];
  const parsed = extractAskQuestionsPayload(obj || rawText);

  if (parsed && parsed.questions.length > 0) {
    const first = parsed.questions[0];
    const header = first.header ? `[${first.header}] ` : "";
    const toolLabel = obj?.toolName && !first.header ? `${obj.toolName}: ` : "";
    summary = `${toolLabel}${header}${first.question}`.trim().slice(0, 130);
    if (parsed.questions.length > 1) {
      suffix = `${parsed.questions.length} Q`;
    } else if (first.options.length > 0) {
      optionCount = first.options.length;
      suffix = `${optionCount} opts`;
    }
    for (let i = 0; i < parsed.questions.length; i += 1) {
      const q = parsed.questions[i];
      const prefix = parsed.questions.length > 1 ? `${i + 1}. ` : "";
      const hdr = q.header ? `[${q.header}] ` : "";
      lines.push(`${prefix}${hdr}${q.question}`.trim());
      for (const opt of q.options) {
        lines.push(`  - ${opt.label}${opt.description ? `: ${opt.description}` : ""}`);
      }
    }
  } else if (rawText) {
    summary = rawText.replace(/\s+/g, " ").slice(0, 130);
  }

  return {
    summary,
    suffix,
    optionCount,
    inputPreview: lines.join("\n").slice(0, 2400),
  };
}

function formatTodoStep(obj) {
  const list = Array.isArray(obj?.todos)
    ? obj.todos.map((t) => ({ text: t?.content || t?.title || t?.step || "", status: t?.status || "pending" }))
    : Array.isArray(obj?.plan)
    ? obj.plan.map((t) => ({ text: t?.step || t?.content || t?.title || "", status: t?.status || "pending" }))
    : Array.isArray(obj?.steps)
    ? obj.steps.map((t) => ({ text: t?.title || t?.content || t?.step || "", status: t?.status || "pending" }))
    : [];

  if (!list.length) return null;
  const done = list.filter((t) => t.status === "completed" || t.status === "done").length;
  const active = list.find((t) => t.status === "in_progress");
  const summary = active?.text ? String(active.text).slice(0, 110) : `${done}/${list.length}`;
  const suffix = active?.text ? `${done}/${list.length}` : "";
  const inputPreview = list
    .map((t) => {
      const mark = t.status === "completed" || t.status === "done" ? "x" : t.status === "in_progress" ? "/" : " ";
      return `[${mark}] ${t.text}`;
    })
    .join("\n")
    .slice(0, 2400);
  return { summary, suffix, done, total: list.length, inputPreview };
}

function extractSearchHitStats(variant, outputText, rawObj) {
  const txt = String(outputText || "").trim();
  if (!txt && !rawObj) return null;
  if (variant === "search") {
    if (Array.isArray(rawObj?.results)) return { hits: rawObj.results.length };
    if (Array.isArray(rawObj?.matches)) return { hits: rawObj.matches.length };
    if (Array.isArray(rawObj?.files)) return { files: rawObj.files.length };
    const mHits = txt.match(/\b(\d+)\s+(?:matches?|results?|hits?|处命中|个结果)\b/i);
    if (mHits) return { hits: Number(mHits[1]) };
    const mFiles = txt.match(/\b(\d+)\s+(?:files?|个文件)\b/i);
    if (mFiles) return { files: Number(mFiles[1]) };
    const lines = txt.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("## "));
    if (lines.length > 0 && lines.length <= 200) {
      return { lines: lines.length };
    }
  }
  if (variant === "web") {
    if (Array.isArray(rawObj?.results)) return { hits: rawObj.results.length };
    const urls = txt.match(/https?:\/\/[^\s)>\]]+/g);
    if (urls && urls.length > 0) return { links: new Set(urls).size };
  }
  return null;
}

const MESH_CLI_BOOL_FLAGS = new Set([
  "no-as-user",
  "headless",
  "all",
  "no-mark-read",
  "full",
  "new-session",
  "create-project",
  "no-git",
  "git-init",
]);

const KNOWN_COLLAB_ENGINES = new Set([
  "antigravity",
  "ag",
  "codex",
  "claude",
  "dsh",
  "opencode",
  "gemini",
  "zcode",
  "cursor",
  "windsurf",
]);

function normalizeEnginePrefix(raw) {
  const e = String(raw || "").trim().toLowerCase();
  return e === "ag" ? "antigravity" : e;
}

function inferEngineFromRef(ref) {
  const s = String(ref || "").trim();
  const idx = s.indexOf(":");
  if (idx <= 0) return "";
  const prefix = s.slice(0, idx).toLowerCase();
  return KNOWN_COLLAB_ENGINES.has(prefix) ? normalizeEnginePrefix(prefix) : "";
}

function isShellToolKey(c) {
  return (
    c === "bash" ||
    c === "pwsh" ||
    c === "powershell" ||
    c === "cmd" ||
    c === "sh" ||
    c === "zsh" ||
    c === "shell" ||
    c === "shellcommand" ||
    c === "runshell" ||
    c === "runpowershell" ||
    c === "runcommand" ||
    c === "executebash" ||
    c === "exec" ||
    c === "execcommand" ||
    c === "executecommand" ||
    c === "localshellcall" ||
    c === "commandexecution" ||
    c === "bashtool" ||
    c === "runchecks" ||
    c === "fastrunchecks"
  );
}

function unwrapMatchedOuterQuotes(raw) {
  const s = String(raw || "").trim();
  if (s.length < 2) return s;
  const q = s[0];
  if ((q !== '"' && q !== "'") || s[s.length - 1] !== q) return s;
  for (let i = 1; i < s.length - 1; i += 1) {
    const ch = s[i];
    if (q === '"' && ch === "\\" && i + 1 < s.length - 1 && (s[i + 1] === '"' || s[i + 1] === "\\")) {
      i += 1;
      continue;
    }
    if (q === '"' && ch === "`" && i + 1 < s.length - 1 && (s[i + 1] === '"' || s[i + 1] === "`")) {
      i += 1;
      continue;
    }
    if (ch === q) {
      return s;
    }
  }
  return s.slice(1, -1).trim();
}

function unwrapMeshCommandString(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  for (let i = 0; i < 2; i += 1) {
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      try {
        const parsed = JSON.parse(s);
        if (typeof parsed === "string") {
          s = parsed.trim();
          continue;
        }
      } catch {}
    }
    break;
  }
  const bashMatch = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-(?:lc|c)\s+([\s\S]+)$/i.exec(s);
  if (bashMatch) s = unwrapMatchedOuterQuotes(bashMatch[1]);
  const psMatch = /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-[^\s]+\s+)*-Command\s+([\s\S]+)$/i.exec(s);
  if (psMatch) s = unwrapMatchedOuterQuotes(psMatch[1]);
  const cmdMatch = /^cmd(?:\.exe)?\s+\/c\s+([\s\S]+)$/i.exec(s);
  if (cmdMatch) s = unwrapMatchedOuterQuotes(cmdMatch[1]);

  if (!/(?:^|[\s=;])"/.test(s) && /\\"/.test(s)) {
    s = s.replace(/\\"/g, '"').replace(/`"/g, '"');
  }
  return s.trim();
}

function extractCommandStringForMesh(rawInput, rawFallback = "") {
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const rawCmd =
      rawInput.command ??
      rawInput.cmd ??
      rawInput.script ??
      rawInput.code ??
      rawInput.CommandLine ??
      rawInput.input ??
      (Array.isArray(rawInput.commands) ? rawInput.commands.map((item) => item?.command || item).join("\n") : "");
    if (Array.isArray(rawCmd)) {
      if (rawCmd.length >= 3 && /^(?:\/.*\/)?(?:bash|sh|zsh|pwsh|powershell)$/i.test(String(rawCmd[0])) && /^-(?:l?c|Command)$/i.test(String(rawCmd[1]))) {
        return rawCmd.slice(2).join(" ");
      }
      return rawCmd.join(" ");
    }
    if (rawCmd !== undefined && rawCmd !== null && String(rawCmd).trim()) {
      return String(rawCmd);
    }
  } else if (Array.isArray(rawInput)) {
    return rawInput.join(" ");
  } else if (typeof rawInput === "string" && rawInput.trim()) {
    return rawInput;
  }
  return String(rawFallback || "");
}

function splitShellSegments(cmdText) {
  const segments = [];
  let tokens = [];
  let cur = "";
  let hasToken = false;
  let quote = "";
  let segStart = 0;

  const pushToken = () => {
    if (hasToken) {
      tokens.push(cur);
      cur = "";
      hasToken = false;
    }
  };
  const pushSegment = (endIdx) => {
    pushToken();
    if (tokens.length > 0) {
      segments.push({ tokens, raw: cmdText.slice(segStart, endIdx).trim() });
      tokens = [];
    }
  };

  for (let i = 0; i < cmdText.length; i += 1) {
    const ch = cmdText[i];
    const next = cmdText[i + 1] || "";

    if (!quote) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        hasToken = true;
        continue;
      }
      if (ch === "\\" && (next === '"' || next === "'")) {
        cur += next;
        hasToken = true;
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) {
        if (ch === "\n" || (ch === "\r" && next === "\n")) {
          pushSegment(i);
          if (ch === "\r" && next === "\n") i += 1;
          segStart = i + 1;
        } else {
          pushToken();
        }
        continue;
      }
      if (ch === ";" || ch === "|") {
        pushSegment(i);
        if (ch === "|" && next === "|") i += 1;
        segStart = i + 1;
        continue;
      }
      if (ch === "&") {
        pushSegment(i);
        if (next === "&") i += 1;
        segStart = i + 1;
        continue;
      }
      cur += ch;
      hasToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && next === '"') {
        cur += '"';
        i += 1;
        continue;
      }
      if (ch === "`" && (next === '"' || next === "`")) {
        cur += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = "";
        continue;
      }
      cur += ch;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = "";
        continue;
      }
      cur += ch;
    }
  }
  pushSegment(cmdText.length);
  return segments;
}

function parseMeshCliSubcommandTokens(tokens, rawSegment) {
  const meshIdx = tokens.findIndex((t) => /(?:^|[\\/])mesh\.mjs$/i.test(String(t || "").trim()));
  if (meshIdx < 0) return null;
  const subcmd = String(tokens[meshIdx + 1] || "").trim().toLowerCase();
  if (!subcmd || !["send", "notify", "dispatch", "result", "inbox"].includes(subcmd)) return null;

  const rest = tokens.slice(meshIdx + 2);
  const positionals = [];
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const tok = String(rest[i] ?? "");
    if (tok === "--") {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      if (eq > 2) {
        flags[tok.slice(2, eq).toLowerCase()] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2).toLowerCase();
        if (MESH_CLI_BOOL_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < rest.length) {
          flags[key] = rest[++i];
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(tok);
    }
  }

  const [p1 = "", p2 = "", p3 = ""] = positionals;
  const namedTarget = String(flags.to || flags.target || "").trim();
  const namedMsg = String(flags.message || flags.prompt || flags.task || "").trim();
  const title = String(flags.title || "").trim().slice(0, 80);
  let actionKind = "notify";
  let direction = "outbound";
  let targetRef = "";
  let fromRef = "";
  let taskId = String(flags["task-id"] || flags.taskid || "").trim();
  let engine = normalizeEnginePrefix(flags.engine || "");
  let message = "";

  if (subcmd === "send" || subcmd === "notify") {
    actionKind = "notify";
    targetRef = namedTarget || (!namedTarget ? String(p1).trim() : "");
    message = namedMsg || String(namedTarget ? (p1 || p2) : p2 || "").trim();
    fromRef = String(flags.from || (subcmd === "notify" ? p3 : "") || flags["reply-to"] || flags.session || "").trim();
  } else if (subcmd === "dispatch") {
    actionKind = "dispatch";
    if (namedTarget) {
      targetRef = namedTarget;
      message = namedMsg || String(p1 || p2 || "").trim();
    } else if (p1 && p2) {
      targetRef = String(p1).trim();
      message = namedMsg || String(p2).trim();
    } else if (p1 && namedMsg) {
      targetRef = String(p1).trim();
      message = namedMsg;
    } else if (p1 && (flags.engine || flags.project || flags.cwd)) {
      targetRef = String(flags.engine || flags.project || "auto").trim();
      message = String(p1).trim();
    } else {
      targetRef = String(p1).trim();
      message = namedMsg;
    }
    fromRef = String(flags.from || flags["reply-to"] || flags.session || "").trim();
  } else if (subcmd === "result") {
    actionKind = "result";
    taskId = taskId || String(flags.task || p1 || "").trim();
    targetRef = namedTarget;
    fromRef = String(flags.from || flags.session || "").trim();
    message = namedMsg;
  } else if (subcmd === "inbox") {
    actionKind = "inbox";
    direction = "inbound";
    fromRef = String(flags.from || namedTarget || p1 || "").trim();
    targetRef = "";
    message = "";
  }

  if (!targetRef && !fromRef && !taskId && !message) return null;
  if (!engine && targetRef) engine = inferEngineFromRef(targetRef);
  if (!engine && direction === "inbound" && fromRef) engine = inferEngineFromRef(fromRef);

  const promptPreview = message.replace(/\s+/g, " ").trim().slice(0, 140);
  const cleanSeg = String(rawSegment || "").trim();
  const callInputPreview = message
    ? `${title ? `[${title}]\n` : ""}${message}${cleanSeg ? `\n\n$ ${cleanSeg}` : ""}`.slice(0, DETAIL_TRUNCATE_LIMIT)
    : cleanSeg
    ? `$ ${cleanSeg}`.slice(0, DETAIL_TRUNCATE_LIMIT)
    : "";

  return {
    subAction: subcmd,
    actionKind,
    direction,
    targetRef,
    fromRef,
    taskId,
    engine,
    title,
    message,
    promptPreview,
    rawCommand: cleanSeg,
    callInputPreview,
  };
}

export function extractMeshCliCollabCalls(rawInput, rawFallback = "", _depth = 0) {
  if (_depth > 2) return [];
  const cmdRaw = extractCommandStringForMesh(rawInput, rawFallback);
  const cmdText = unwrapMeshCommandString(cmdRaw);
  if (!cmdText || !/mesh\.mjs/i.test(cmdText)) return [];

  const out = [];
  const segments = splitShellSegments(cmdText);
  for (const seg of segments) {
    const firstTok = String(seg.tokens[0] || "").trim().toLowerCase();
    const baseTok = firstTok.split(/[\\/]/).pop();
    if ((baseTok === "bash" || baseTok === "sh" || baseTok === "zsh") && seg.tokens.length >= 3 && /^-(?:lc|c)$/i.test(seg.tokens[1])) {
      out.push(...extractMeshCliCollabCalls(seg.tokens.slice(2).join(" "), "", _depth + 1));
      continue;
    }
    if ((baseTok === "powershell" || baseTok === "powershell.exe" || baseTok === "pwsh" || baseTok === "pwsh.exe")) {
      const cmdIdx = seg.tokens.findIndex((t) => /^-command$/i.test(String(t || "")));
      if (cmdIdx >= 0 && cmdIdx + 1 < seg.tokens.length) {
        out.push(...extractMeshCliCollabCalls(seg.tokens.slice(cmdIdx + 1).join(" "), "", _depth + 1));
        continue;
      }
    }
    let segTokens = seg.tokens;
    let segRaw = seg.raw;
    if (!/(?:^|[\s=;])"/.test(segRaw) && /\\"/.test(segRaw)) {
      const normalizedRaw = segRaw.replace(/\\"/g, '"').replace(/`"/g, '"');
      const reSegs = splitShellSegments(normalizedRaw);
      if (reSegs.length === 1) {
        segTokens = reSegs[0].tokens;
        segRaw = reSegs[0].raw;
      }
    }
    const parsed = parseMeshCliSubcommandTokens(segTokens, segRaw);
    if (parsed) out.push(parsed);
  }
  return out;
}

function extractCollabToolMeta(shortName, obj, rawText) {
  const c = String(shortName || "").toLowerCase().replace(/[-_\s/]/g, "");
  let actionKind = "";
  let inlineTool = "";

  if (c === "exec" && !obj && rawText) {
    const m = rawText.match(/tools\.([a-zA-Z0-9_.-]+)\s*\(/);
    if (m) {
      inlineTool = extractShortToolName(m[1]).toLowerCase().replace(/[-_\s/]/g, "");
    }
  }
  const key = inlineTool || c;
  if (key === "agentdispatch" || key === "invokesubagent" || key === "task" || key === "agent" || key === "spawnteammate" || key === "spawnagent" || key === "subagent" || key === "subagentfork") {
    actionKind = "dispatch";
  } else if (key === "agentnotify" || key === "sendmessage" || key === "sendinput") {
    actionKind = obj?.action === "inbox" ? "inbox" : "notify";
  } else if (key === "agentresult" || key === "waitagent") {
    actionKind = "result";
  } else if (key === "subagentactivity" || key === "collabagenttoolcall") {
    actionKind = "subagent";
  } else if (key === "swarm" || key === "managesubagents") {
    actionKind = obj?.action === "add" ? "dispatch" : "subagent";
  } else if (isShellToolKey(c)) {
    const meshCalls = extractMeshCliCollabCalls(obj || rawText, rawText);
    if (meshCalls.length === 0) return null;
    const toMeta = (mc) => ({
      actionKind: mc.actionKind,
      direction: mc.direction,
      targetRef: mc.targetRef,
      fromRef: mc.fromRef,
      taskId: mc.taskId,
      sessionId: "",
      engine: mc.engine,
      title: mc.title,
      promptPreview: mc.promptPreview,
      subAction: mc.subAction,
      ...(mc.callInputPreview ? { callInputPreview: mc.callInputPreview } : {}),
    });
    const primary = toMeta(meshCalls[0]);
    if (meshCalls.length > 1) {
      primary.extraCalls = meshCalls.slice(1).map(toMeta);
    }
    return primary;
  } else {
    return null;
  }

  let targetRef = String(
    obj?.target ||
      obj?.targetSessionId ||
      obj?.target_session_id ||
      obj?.sessionId ||
      obj?.session_id ||
      obj?.to_agent ||
      obj?.Recipient ||
      obj?.recipient ||
      obj?.agent_id ||
      obj?.agentPath ||
      obj?.Role ||
      obj?.role ||
      obj?.subagent_type ||
      obj?.name ||
      ""
  ).trim();
  let fromRef = String(obj?.from_agent || obj?.from_session || obj?.reply_to || "").trim();
  let taskId = String(obj?.task_id || obj?.taskId || "").trim();
  let engine = String(obj?.engine || "").trim().toLowerCase();
  let title = String(obj?.title || obj?.description || obj?.Role || obj?.subagent_type || "").trim();
  let promptPreview = String(obj?.prompt || obj?.message || obj?.Message || obj?.Prompt || obj?.content || obj?.brief || "").trim();

  if (inlineTool && rawText) {
    if (!targetRef) {
      const m = rawText.match(/(?:target|to_agent|Recipient|recipient)\s*:\s*['"]([^'"]+)['"]/);
      if (m) targetRef = m[1].trim();
    }
    if (!taskId) {
      const m = rawText.match(/(?:task_id|taskId)\s*:\s*['"]([^'"]+)['"]/);
      if (m) taskId = m[1].trim();
    }
    if (!engine) {
      const m = rawText.match(/engine\s*:\s*['"]([^'"]+)['"]/);
      if (m) engine = m[1].trim().toLowerCase();
    }
    if (!promptPreview) {
      const m = rawText.match(/(?:prompt|message)\s*:\s*['"]([^'"]{1,160})['"]/);
      if (m) promptPreview = m[1].trim();
    }
  }

  const isSubagentDispatch =
    key === "invokesubagent" || key === "spawnagent" || key === "subagent" || key === "subagentfork";
  const direction = actionKind === "inbox" ? "inbound" : "outbound";
  return {
    actionKind,
    direction,
    targetRef,
    fromRef,
    taskId,
    sessionId: "",
    engine,
    title: title.slice(0, 80),
    promptPreview: promptPreview.replace(/\s+/g, " ").slice(0, 140),
    subAction: String(obj?.action || obj?.tool || "").trim().toLowerCase(),
    ...(isSubagentDispatch ? { isSubagentDispatch: true } : {}),
  };
}

const COLLAB_HINT_TOOL_RE = /\b(agent_dispatch|agent_notify|agent_result|send_message|invoke_subagent|spawn_agent|send_input|wait_agent|task)\b/i;

export function extractCollabHintsFromCall(toolName, rawArgs) {
  const shortName = extractShortToolName(toolName);
  if (!shortName) return [];
  const rawStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs || "");
  const isShell = isShellToolKey(shortName.toLowerCase().replace(/[-_\s/]/g, ""));
  if (!COLLAB_HINT_TOOL_RE.test(shortName) && !(isShell && (rawStr.includes("agent_") || /mesh\.mjs/i.test(rawStr)))) {
    return [];
  }
  const parsed = typeof rawArgs === "object" && rawArgs !== null ? { obj: rawArgs, rawText: rawStr } : parseArgsSafe(rawArgs);
  const meta = extractCollabToolMeta(shortName, parsed.obj, parsed.rawText || rawStr);
  if (!meta) return [];
  const calls = [meta, ...(Array.isArray(meta.extraCalls) ? meta.extraCalls : [])];
  const hints = [];
  const seen = new Set();
  for (const item of calls) {
    if (!item || item.direction === "inbound") continue;
    const targetRef = item.targetRef || item.sessionId || "";
    if (!targetRef || seen.has(targetRef)) continue;
    seen.add(targetRef);
    hints.push({
      targetRef,
      peerEngine: item.engine || "",
      ...(item.isSubagentDispatch ? { isSubagent: true } : {}),
    });
  }
  return hints;
}

export function extractCollabHintFromCall(toolName, rawArgs) {
  return extractCollabHintsFromCall(toolName, rawArgs)[0] || null;
}

function tryParseEmbeddedCollabJson(outputText) {
  if (typeof outputText !== "string") return null;
  const trimmed = outputText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {}
  }
  const cidMatch = trimmed.match(/"conversationId"\s*:\s*"([a-zA-Z0-9_-]{6,})"/);
  if (cidMatch) {
    return { conversationId: cidMatch[1] };
  }
  return null;
}

function mergeCollabFromOutput(collab, rawObj, outputText) {
  if (!collab) return null;
  const parsed = rawObj || tryParseEmbeddedCollabJson(outputText);
  if (!parsed || typeof parsed !== "object") return collab;

  const taskObj = parsed.task && typeof parsed.task === "object" ? parsed.task : parsed;
  const next = { ...collab };
  if (!next.taskId && taskObj.taskId) next.taskId = String(taskObj.taskId).trim();
  if (!next.sessionId && (taskObj.sessionId || parsed.sessionId)) {
    next.sessionId = String(taskObj.sessionId || parsed.sessionId).trim();
  }
  if (!next.sessionId && typeof parsed.conversationId === "string") {
    next.sessionId = parsed.conversationId.trim();
  }
  if (!next.engine && taskObj.engine) next.engine = String(taskObj.engine).trim().toLowerCase();
  if (!next.targetRef && (taskObj.targetAgent || parsed.toAgent)) {
    next.targetRef = String(taskObj.targetAgent || parsed.toAgent).trim();
  }
  if (!next.title && taskObj.title && !String(taskObj.title).startsWith("Task ")) {
    next.title = String(taskObj.title).trim().slice(0, 80);
  }
  if (taskObj.status) {
    next.remoteTaskStatus = String(taskObj.status).trim().toLowerCase();
  }
  if (parsed.action === "inbox" && Array.isArray(parsed.messages) && parsed.messages.length > 0) {
    const firstMsg = parsed.messages[0];
    if (firstMsg?.fromAgent && !next.fromRef) next.fromRef = String(firstMsg.fromAgent).trim();
    if (firstMsg?.taskId && !next.taskId) next.taskId = String(firstMsg.taskId).trim();
    if (firstMsg?.title && !next.title) next.title = String(firstMsg.title).trim().slice(0, 80);
    next.messageCount = parsed.messages.length;
  }
  return next;
}

/**
 * Parse injected cross-session delivery headers such as:
 * - [Task tsk_123 | from: codex:abc | reply_to: codex:abc]\nPrompt
 * - [from: antigravity:9dc | reply_to: ...] Message
 * - [FROM codex:abc] Message
 */
export function parseInboundCollabHeader(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;

  const taskMatch = text.match(/^\[Task\s+([^\s|\]]+)([^\]]*)\]\s*([\s\S]*)$/i);
  if (taskMatch) {
    const taskId = taskMatch[1].trim();
    const meta = taskMatch[2] || "";
    const fromMatch = meta.match(/\bfrom:\s*([^|\]]+)/i);
    const replyMatch = meta.match(/\breply_to:\s*([^|\]]+)/i);
    const bodyText = (taskMatch[3] || "").trim();
    return {
      taskId,
      fromRef: (fromMatch?.[1] || "").trim(),
      replyTo: (replyMatch?.[1] || "").trim(),
      bodyText: bodyText || text,
      isApprovalNotice: false,
    };
  }

  const fromBracketMatch = text.match(/^\[(?:from|FROM)\s*:?\s*([^|\]]+)(?:\|\s*reply_to:\s*([^|\]]+))?\]\s*([\s\S]*)$/);
  if (fromBracketMatch) {
    const bodyText = (fromBracketMatch[3] || "").trim();
    return {
      taskId: "",
      fromRef: fromBracketMatch[1].trim(),
      replyTo: (fromBracketMatch[2] || "").trim(),
      bodyText: bodyText || text,
      isApprovalNotice: false,
    };
  }

  const replyOnlyMatch = text.match(/^\[reply_to:\s*([^\]]+)\]\s*([\s\S]*)$/i);
  if (replyOnlyMatch) {
    const bodyText = (replyOnlyMatch[2] || "").trim();
    return {
      taskId: "",
      fromRef: replyOnlyMatch[1].trim(),
      replyTo: replyOnlyMatch[1].trim(),
      bodyText: bodyText || text,
      isApprovalNotice: false,
    };
  }

  const authMatch = text.match(/^\[LocalMCP\]\[等待授权\]\s*任务\s+([^\s]+)\s+\(([^)]+)\)/);
  if (authMatch) {
    return {
      taskId: authMatch[1].trim(),
      fromRef: `${authMatch[2].trim()}:${authMatch[1].trim()}`,
      replyTo: "",
      bodyText: text,
      isApprovalNotice: true,
    };
  }

  return null;
}

/**
 * Enrich an existing normalized step when its tool result / response arrives later.
 */
export function enrichToolStepWithOutput(step, rawOutput, { isError = false, exitCode = null, durationMs = 0, metaDetail = "", sanitize = defaultSanitize } = {}) {
  if (!step) return step;
  const unwrapped = unwrapStructuredToolOutput(rawOutput);
  const cleanedOut = cleanToolOutput(unwrapped.text, sanitize);
  if (cleanedOut) {
    step.outputPreview = cleanedOut;
  }

  const resolvedExitCode =
    exitCode !== undefined && exitCode !== null
      ? Number(exitCode)
      : unwrapped.exitCode !== null
      ? unwrapped.exitCode
      : extractExitCode(unwrapped.text, metaDetail);
  if (resolvedExitCode !== null && Number.isFinite(resolvedExitCode)) {
    step.exitCode = resolvedExitCode;
    step.stats = { ...(step.stats || {}), exitCode: resolvedExitCode };
  }

  if (Number.isFinite(durationMs) && durationMs > 0) {
    step.durationMs = Math.round(durationMs);
  } else if (unwrapped.durationMs > 0 && !step.durationMs) {
    step.durationMs = unwrapped.durationMs;
  }

  if (isError || (step.exitCode !== null && step.exitCode !== undefined && step.exitCode !== 0)) {
    step.status = "error";
  }

  const hitStats = extractSearchHitStats(step.variant, unwrapped.text, unwrapped.rawObj);
  if (hitStats) {
    step.stats = { ...(step.stats || {}), ...hitStats };
    if (!step.suffix) {
      if (hitStats.hits !== undefined) step.suffix = `${hitStats.hits} hits`;
      else if (hitStats.files !== undefined) step.suffix = `${hitStats.files} files`;
      else if (hitStats.links !== undefined) step.suffix = `${hitStats.links} links`;
    }
  }

  if (step.collab) {
    step.collab = mergeCollabFromOutput(step.collab, unwrapped.rawObj, unwrapped.text);
  }

  const payloadBytes =
    Buffer.byteLength(String(step.inputPreview || ""), "utf8") +
    Buffer.byteLength(String(step.outputPreview || ""), "utf8");
  step.payloadBytes = payloadBytes;
  step.hasDetail = Boolean(step.inputPreview || step.outputPreview);
  return step;
}

function formatFallbackArgsSummary(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "";
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === "") continue;
    if (typeof v === "string") {
      const clean = v.replace(/\s+/g, " ").trim();
      if (clean) parts.push(`${k}: ${clean.slice(0, 60)}`);
    } else if (typeof v === "number" || typeof v === "boolean") {
      parts.push(`${k}: ${String(v)}`);
    } else if (Array.isArray(v) && v.length > 0) {
      const first = typeof v[0] === "string" || typeof v[0] === "number" ? String(v[0]).slice(0, 32) : `${v.length} items`;
      parts.push(`${k}: ${first}${v.length > 1 && first !== `${v.length} items` ? ` (+${v.length - 1})` : ""}`);
    }
    if (parts.length >= 2) break;
  }
  return parts.join(" · ").slice(0, 120);
}

function coerceToolOutputString(rawOut) {
  if (rawOut === undefined || rawOut === null || rawOut === "") return "";
  if (typeof rawOut === "string") return rawOut;
  if (Array.isArray(rawOut)) {
    const texts = rawOut
      .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  if (typeof rawOut === "object" && typeof rawOut.text === "string") return rawOut.text;
  try {
    return JSON.stringify(rawOut, null, 2);
  } catch {
    return String(rawOut);
  }
}

export function normalizeToolStep(raw, cwd = "", { sanitize = defaultSanitize } = {}) {
  const safeRaw = raw && typeof raw === "object" ? raw : {};
  const fnObj = safeRaw.function && typeof safeRaw.function === "object" ? safeRaw.function : null;
  const callObj = safeRaw.call && typeof safeRaw.call === "object" ? safeRaw.call : null;
  const rawName = String(
    safeRaw.name ||
      safeRaw.toolName ||
      safeRaw.tool_name ||
      safeRaw.tool ||
      fnObj?.name ||
      callObj?.name ||
      safeRaw.type ||
      "tool"
  ).trim() || "tool";
  const shortName = extractShortToolName(rawName);
  const rawArgsInput =
    safeRaw.arguments ??
    safeRaw.args ??
    safeRaw.input ??
    safeRaw.parameters ??
    fnObj?.arguments ??
    fnObj?.parameters ??
    callObj?.arguments ??
    safeRaw.payload ??
    safeRaw.detail ??
    "";
  const { obj, rawText } = parseArgsSafe(rawArgsInput);
  const variant = classifyToolVariant(shortName, obj || rawText);
  const canonicalName = resolveCanonicalToolName(shortName, variant);
  const shortLower = shortName.toLowerCase();
  const compactKey = shortLower.replace(/[-_\s/]/g, "");

  let summary = "";
  let target = "";
  let suffix = "";
  let diffAdded = 0;
  let diffRemoved = 0;
  let inputPreview = "";
  let isDiff = false;
  let openFilePath = "";
  const stats = {};

  if (variant === "image") {
    const p = obj?.file_path || obj?.path || obj?.TargetFile || obj?.AbsolutePath || obj?.Path || obj?.input || obj?.file || "";
    const cleanName = getBaseName(p) || formatCompactPath(p, cwd);
    openFilePath = p ? resolveOpenFilePath(p, cwd) : "";
    if (openFilePath) stats.compactPath = formatCompactPath(openFilePath, cwd);
    target = cleanName || (canonicalName === "take_screenshot" ? "screenshot" : shortName);
    summary = target;
  } else if (variant === "read") {
    const p = obj?.file_path || obj?.path || obj?.AbsolutePath || obj?.DirectoryPath || obj?.Path || obj?.file || "";
    const isDir = isDirectoryToolShort(compactKey);
    const startRaw = obj?.offset ?? obj?.startLine ?? obj?.StartLine ?? obj?.start_line;
    const limitRaw = obj?.limit ?? obj?.maxLines;
    const endRaw = obj?.endLine ?? obj?.EndLine ?? obj?.end_line;
    const start = Number.isFinite(Number(startRaw)) && Number(startRaw) > 0 ? Number(startRaw) : null;
    const end =
      Number.isFinite(Number(endRaw)) && Number(endRaw) > 0
        ? Number(endRaw)
        : start && Number.isFinite(Number(limitRaw)) && Number(limitRaw) > 0
        ? start + Number(limitRaw) - 1
        : null;

    if (!isDir && p) {
      openFilePath = resolveOpenFilePath(p, cwd);
      const base = getBaseName(p) || formatCompactPath(p, cwd);
      stats.compactPath = formatCompactPath(p, cwd);
      if (start && end) {
        stats.lineStart = start;
        stats.lineEnd = end;
        target = `${base}:${start}-${end}`;
      } else if (start) {
        stats.lineStart = start;
        target = `${base}:${start}+`;
      } else {
        target = base;
      }
      if (obj?.NodePaths && Array.isArray(obj.NodePaths) && obj.NodePaths[0]) {
        suffix = String(obj.NodePaths[0]).slice(0, 60);
      }
    } else if (p) {
      target = formatCompactPath(p, cwd);
      stats.compactPath = target;
    } else if (Array.isArray(obj?.paths) && obj.paths.length > 0) {
      target = obj.paths.map((item) => getBaseName(item) || formatCompactPath(item, cwd)).slice(0, 2).join(", ");
      if (obj.paths.length > 2) suffix = `+${obj.paths.length - 2}`;
    } else if (Array.isArray(obj?.outlines) && obj.outlines.length > 0) {
      target = obj.outlines.map((item) => getBaseName(item)).slice(0, 2).join(", ");
    }
    summary = target;
  } else if (variant === "edit") {
    const patchStr = obj?.patch || (!obj && rawText.includes("*** Begin Patch") ? rawText : "");
    if (patchStr) {
      const pm = extractPatchMeta(patchStr, cwd);
      const baseNames = pm.files.map((f) => getBaseName(f) || f);
      target = baseNames.slice(0, 2).join(", ") + (baseNames.length > 2 ? ` +${baseNames.length - 2}` : "");
      summary = target;
      if (pm.files[0]) openFilePath = resolveOpenFilePath(pm.files[0], cwd);
      diffAdded = pm.added;
      diffRemoved = pm.removed;
      inputPreview = pm.preview;
      isDiff = true;
    } else if (Array.isArray(obj?.changes) && obj.changes.length > 0) {
      const files = obj.changes.map((ch) => formatCompactPath(ch?.path || "", cwd)).filter(Boolean);
      const baseNames = files.map((f) => getBaseName(f) || f);
      target = baseNames.slice(0, 2).join(", ") + (baseNames.length > 2 ? ` +${baseNames.length - 2}` : "");
      summary = target;
      if (obj.changes[0]?.path) openFilePath = resolveOpenFilePath(obj.changes[0].path, cwd);
      const combinedDiff = obj.changes
        .map((ch) => {
          const hdr = ch?.path ? `*** Update File: ${formatCompactPath(ch.path, cwd)}\n` : "";
          return `${hdr}${ch?.diff || ""}`;
        })
        .join("\n");
      if (combinedDiff.trim()) {
        const pm = extractPatchMeta(combinedDiff, cwd);
        diffAdded = pm.added;
        diffRemoved = pm.removed;
        inputPreview = pm.preview;
        isDiff = true;
      }
    } else if (Array.isArray(obj?.ReplacementChunks) && obj.ReplacementChunks.length > 0) {
      const p = obj?.TargetFile || obj?.file_path || obj?.path || "";
      if (p) openFilePath = resolveOpenFilePath(p, cwd);
      target = getBaseName(p) || formatCompactPath(p, cwd);
      summary = target;
      const chunks = [];
      for (const ch of obj.ReplacementChunks) {
        if (!ch) continue;
        const dm = buildEditDiffPreview(ch.TargetContent || "", ch.ReplacementContent || "", { startLine: ch.StartLine });
        diffAdded += dm.added;
        diffRemoved += dm.removed;
        if (dm.preview) chunks.push(dm.preview);
      }
      inputPreview = chunks.join("\n").slice(0, DETAIL_TRUNCATE_LIMIT);
      isDiff = Boolean(inputPreview);
    } else if (Array.isArray(obj?.edits) && obj.edits.length > 0) {
      const first = obj.edits[0];
      const p = obj?.file_path || obj?.path || obj?.TargetFile || obj?.Path || first?.path || "";
      if (p) openFilePath = resolveOpenFilePath(p, cwd);
      const fileLabels = [];
      const previews = [];
      for (const ed of obj.edits) {
        if (!ed) continue;
        const ep = ed.path || p;
        const bn = getBaseName(ep);
        if (bn && !fileLabels.includes(bn)) fileLabels.push(bn);
        if (Array.isArray(ed.hunks)) {
          for (const h of ed.hunks) {
            const dm = buildEditDiffPreview(h?.target || "", h?.replacement || "", { startLine: h?.startLine });
            diffAdded += dm.added;
            diffRemoved += dm.removed;
            if (dm.preview) previews.push(dm.preview);
          }
        } else if (typeof ed.create === "string") {
          const lines = ed.create.replace(/\r\n/g, "\n").split("\n");
          diffAdded += lines.length;
          previews.push(lines.slice(0, 40).map((l) => `+${l}`).join("\n"));
        } else {
          const dm = buildEditDiffPreview(
            ed.old_string ?? ed.oldText ?? ed.TargetContent ?? ed.Target ?? "",
            ed.new_string ?? ed.newText ?? ed.ReplacementContent ?? ed.Replacement ?? ""
          );
          diffAdded += dm.added;
          diffRemoved += dm.removed;
          if (dm.preview) previews.push(dm.preview);
        }
      }
      target = fileLabels.slice(0, 2).join(", ") + (fileLabels.length > 2 ? ` +${fileLabels.length - 2}` : "");
      summary = target;
      if (obj.edits.length > 1) suffix = `${obj.edits.length} edits`;
      inputPreview = previews.join("\n").slice(0, DETAIL_TRUNCATE_LIMIT);
      isDiff = Boolean(inputPreview);
    } else {
      const p = obj?.file_path || obj?.path || obj?.TargetFile || obj?.Path || "";
      if (p) openFilePath = resolveOpenFilePath(p, cwd);
      target = getBaseName(p) || formatCompactPath(p, cwd);
      summary = target;
      const oldS = obj?.old_string ?? obj?.oldText ?? obj?.TargetContent ?? obj?.Target ?? "";
      const newS = obj?.new_string ?? obj?.newText ?? obj?.ReplacementContent ?? obj?.Replacement ?? obj?.content ?? "";
      if (oldS || newS) {
        const dm = buildEditDiffPreview(oldS, newS, { startLine: obj?.StartLine ?? obj?.startLine });
        diffAdded = dm.added;
        diffRemoved = dm.removed;
        inputPreview = dm.preview;
        isDiff = true;
      }
    }
    if (diffAdded > 0) stats.added = diffAdded;
    if (diffRemoved > 0) stats.removed = diffRemoved;
  } else if (variant === "write") {
    const p = obj?.file_path || obj?.path || obj?.TargetFile || obj?.Path || "";
    if (p) openFilePath = resolveOpenFilePath(p, cwd);
    target = getBaseName(p) || formatCompactPath(p, cwd);
    summary = target;
    const body = obj?.CodeContent ?? obj?.content ?? obj?.Content;
    if (typeof body === "string") {
      const lines = body.replace(/\r\n/g, "\n").split("\n");
      diffAdded = lines.length;
      stats.added = diffAdded;
      inputPreview = lines.slice(0, 120).map((l) => `+${l}`).join("\n").slice(0, DETAIL_TRUNCATE_LIMIT);
      isDiff = true;
    }
  } else if (variant === "bash") {
    if (shortLower === "write_stdin" || shortLower === "send_command_input") {
      const chars = String(obj?.chars ?? obj?.Input ?? "").trim();
      target = chars ? `stdin: ${chars.replace(/\s+/g, " ").slice(0, 110)}` : `stdin #${obj?.session_id ?? ""}`.trim();
      summary = target;
      if (chars) inputPreview = chars.slice(0, DETAIL_TRUNCATE_LIMIT);
    } else if (shortLower === "exec" && !obj && rawText) {
      target = summarizeInlineExecScript(rawText);
      summary = target;
      inputPreview = rawText.slice(0, DETAIL_TRUNCATE_LIMIT);
    } else if (shortLower === "command_run" || shortLower === "slash_command") {
      const cmdName = String(obj?.name || "").trim();
      const cmdArgs = String(obj?.args || "").trim();
      const joined = `/${cmdName}${cmdArgs ? ` ${cmdArgs}` : ""}`.trim();
      target = joined.slice(0, 120);
      summary = target;
      inputPreview = joined;
    } else {
      const rawCmd =
        obj?.command ??
        obj?.cmd ??
        obj?.script ??
        obj?.code ??
        obj?.CommandLine ??
        obj?.input ??
        (Array.isArray(obj?.commands) ? obj.commands.map((c) => c?.command || c).join(" && ") : "") ??
        (!obj ? rawText : "");
      const cmdStr = Array.isArray(rawCmd) ? rawCmd.join(" ") : String(rawCmd || "").trim();
      const firstCmd = summarizeShellFirstLine(cmdStr);
      const desc = String(obj?.description || obj?.intent || obj?.toolSummary || "").trim();
      target = (firstCmd || desc).slice(0, 120);
      summary = target;
      if (cmdStr) inputPreview = `$ ${unwrapShellCommand(cmdStr).slice(0, DETAIL_TRUNCATE_LIMIT)}`;
    }
  } else if (variant === "search") {
    if (Array.isArray(obj?.queries) && obj.queries.length > 0) {
      const pats = obj.queries.map((q) => q?.pattern || q?.query || "").filter(Boolean);
      target = pats.slice(0, 2).join(" | ").slice(0, 120);
      if (pats.length > 2) suffix = `+${pats.length - 2}`;
    } else {
      const pat = obj?.pattern || obj?.query || obj?.Pattern || obj?.Query || obj?.QueryName || "";
      const searchTarget = formatCompactPath(obj?.path || obj?.SearchPath || obj?.SearchDirectory || "", cwd);
      target = String(pat || searchTarget || obj?.toolSummary || "").slice(0, 120);
      if (pat && searchTarget) suffix = searchTarget;
    }
    summary = target;
  } else if (variant === "web") {
    if (Array.isArray(obj?.queries) && obj.queries.length > 0) {
      target = obj.queries.join(", ").slice(0, 130);
    } else if (obj?.query || obj?.question) {
      target = String(obj.query || obj.question).slice(0, 130);
    } else if (obj?.url) {
      target = String(obj.url).replace(/^https?:\/\//i, "").slice(0, 120);
    }
    summary = target;
  } else if (variant === "todo") {
    const formatted = formatTodoStep(obj);
    if (formatted) {
      target = formatted.summary;
      summary = formatted.summary;
      suffix = formatted.suffix;
      stats.done = formatted.done;
      stats.total = formatted.total;
      inputPreview = formatted.inputPreview;
    }
  } else if (variant === "ask") {
    const formatted = formatAskStep(obj, rawText);
    target = formatted.summary;
    summary = formatted.summary;
    suffix = formatted.suffix;
    if (formatted.optionCount > 0) stats.optionCount = formatted.optionCount;
    inputPreview = formatted.inputPreview;
  } else if (variant === "agent" && compactKey === "sleep") {
    const ms = Number(obj?.durationMs ?? obj?.ms ?? 0);
    target = ms > 0 ? `wait ${Math.round(ms / 1000)}s` : "wait";
    summary = target;
  }

  const collab = extractCollabToolMeta(shortName, obj, rawText);
  if (collab) {
    if (!target) {
      target = collab.title || collab.targetRef || collab.fromRef || collab.taskId || collab.promptPreview || shortName;
      summary = target;
    }
  }

  if (!summary && obj) {
    for (const k of DETAIL_PRIORITY_KEYS) {
      const val = obj[k];
      if (typeof val === "string" && val.trim()) {
        summary = val.replace(/\s+/g, " ").trim().slice(0, 130);
        break;
      } else if (Array.isArray(val) && val.length > 0 && typeof val[0] === "string") {
        summary = val.join(", ").slice(0, 130);
        break;
      }
    }
    if (!summary) {
      summary = formatFallbackArgsSummary(obj);
    }
  }
  if (!summary) {
    summary = (!obj && rawText ? rawText.replace(/\s+/g, " ").slice(0, 120) : "") || shortName;
  }
  if (!target) target = summary;

  if (!inputPreview && rawText) {
    if (obj) {
      try {
        inputPreview = sanitize(JSON.stringify(obj, null, 2)).slice(0, DETAIL_TRUNCATE_LIMIT);
      } catch {
        inputPreview = sanitize(rawText).slice(0, DETAIL_TRUNCATE_LIMIT);
      }
    } else {
      inputPreview = sanitize(rawText).slice(0, DETAIL_TRUNCATE_LIMIT);
    }
  } else if (inputPreview) {
    inputPreview = sanitize(inputPreview);
  }

  const step = {
    stepKind: "tool",
    id: String(safeRaw.id || safeRaw.call_id || safeRaw.tool_use_id || ""),
    stepId: String(safeRaw.id || safeRaw.call_id || safeRaw.tool_use_id || ""),
    name: shortName,
    rawName,
    canonicalName,
    category: variant,
    variant,
    title: shortName,
    target: sanitize(target),
    summary: sanitize(summary),
    suffix: sanitize(suffix),
    stats,
    ...(openFilePath ? { openFilePath } : {}),
    diffAdded,
    diffRemoved,
    exitCode: null,
    durationMs: Number.isFinite(safeRaw.durationMs) && safeRaw.durationMs > 0 ? Math.round(safeRaw.durationMs) : 0,
    status: safeRaw.status || "ok",
    isDiff,
    inputPreview,
    outputPreview: "",
    hasDetail: Boolean(inputPreview),
    payloadBytes: Buffer.byteLength(inputPreview || "", "utf8"),
    ...(collab ? { collab } : {}),
    time: safeRaw.time || "",
  };

  enrichToolStepWithOutput(step, coerceToolOutputString(safeRaw.output ?? safeRaw.result ?? safeRaw.response ?? ""), {
    isError: Boolean(safeRaw.isError),
    exitCode: safeRaw.exitCode,
    durationMs: safeRaw.durationMs,
    metaDetail: safeRaw.metaDetail || "",
    sanitize,
  });

  return step;
}

function extractTextFromContentParts(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return "";
        if (typeof part === "string") return part;
        if (typeof part.text === "string") return part.text;
        if (typeof part.content === "string") return part.content;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content.text === "string") return content.text;
  return "";
}

export function convertCodexHistoryItems(rows, cwd = "", { sanitize = defaultSanitize, stripInjectedXml = (s) => s } = {}) {
  const rawItems = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    let item = null;
    try {
      item = typeof row.item_json === "string" ? JSON.parse(row.item_json) : row.item_json || row;
    } catch {
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || row.item_type || "");
    const tsMs = Number(row.created_at_ms || item.createdAtMs || 0);
    const time = tsMs > 0 ? new Date(tsMs).toISOString() : "";

    if (type === "userMessage") {
      const txt = stripInjectedXml(extractTextFromContentParts(item.content || item.text));
      if (txt) rawItems.push({ kind: "user", text: txt, time });
    } else if (type === "agentMessage") {
      const txt = stripInjectedXml(String(item.text || extractTextFromContentParts(item.content) || ""));
      if (txt) {
        rawItems.push({
          kind: "assistant",
          text: txt,
          isStageReply: item.phase === "commentary",
          time,
        });
      }
    } else if (type === "reasoning") {
      const parts = [];
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (typeof s === "string" && s.trim()) parts.push(s.trim());
          else if (typeof s?.text === "string" && s.text.trim()) parts.push(s.text.trim());
        }
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (typeof c === "string" && c.trim()) parts.push(c.trim());
          else if (typeof c?.text === "string" && c.text.trim()) parts.push(c.text.trim());
        }
      }
      if (parts.length > 0) {
        rawItems.push({ kind: "thinking", text: parts.join("\n"), time });
      }
    } else if (type === "commandExecution") {
      const exitCode = item.exitCode ?? item.exit_code ?? null;
      const durMs =
        Number(item.durationMs || 0) ||
        (Number(row.completed_at_ms) > Number(row.started_at_ms) ? Number(row.completed_at_ms) - Number(row.started_at_ms) : 0);
      const step = normalizeToolStep(
        {
          id: item.id || "",
          name: "command_execution",
          arguments: { command: item.command || item.cmd || "", cwd: item.cwd || cwd },
          output: item.aggregatedOutput || item.output || item.stdout || "",
          exitCode: exitCode !== null && exitCode !== undefined ? Number(exitCode) : null,
          durationMs: durMs,
          status: item.status === "failed" || item.status === "declined" ? "error" : "ok",
          time,
        },
        cwd,
        { sanitize }
      );
      rawItems.push({ kind: "tool", ...step });
    } else if (type === "fileChange") {
      const step = normalizeToolStep(
        {
          id: item.id || "",
          name: "file_change",
          arguments: { changes: Array.isArray(item.changes) ? item.changes : [] },
          status: item.status === "failed" ? "error" : "ok",
          time,
        },
        cwd,
        { sanitize }
      );
      rawItems.push({ kind: "tool", ...step });
    } else if (type === "mcpToolCall") {
      const toolLabel = item.tool || item.name || "mcp_tool";
      const out =
        typeof item.result === "string"
          ? item.result
          : item.result?.content
          ? extractTextFromContentParts(item.result.content)
          : item.error
          ? typeof item.error === "string"
            ? item.error
            : JSON.stringify(item.error)
          : "";
      const step = normalizeToolStep(
        {
          id: item.id || "",
          name: toolLabel,
          arguments: item.arguments || {},
          output: out,
          isError: item.status === "failed" || Boolean(item.error),
          time,
        },
        cwd,
        { sanitize }
      );
      rawItems.push({ kind: "tool", ...step });
    } else if (type === "webSearch") {
      const queries = Array.isArray(item.action?.queries) ? item.action.queries : item.query ? [item.query] : [];
      const step = normalizeToolStep(
        {
          id: item.id || "",
          name: "web_search",
          arguments: { queries, query: item.query || "" },
          time,
        },
        cwd,
        { sanitize }
      );
      rawItems.push({ kind: "tool", ...step });
    } else if (type === "imageView") {
      const step = normalizeToolStep(
        {
          id: item.id || "",
          name: "image_view",
          arguments: { path: item.path || "" },
          time,
        },
        cwd,
        { sanitize }
      );
      rawItems.push({ kind: "tool", ...step });
    } else if (type === "sleep") {
      const step = normalizeToolStep(
        {
          id: item.id || "",
          name: "sleep",
          arguments: { durationMs: item.durationMs || 0 },
          durationMs: Number(item.durationMs || 0),
          time,
        },
        cwd,
        { sanitize }
      );
      rawItems.push({ kind: "tool", ...step });
    } else if (type === "subAgentActivity" || type === "collabAgentToolCall") {
      const step = normalizeToolStep(
        {
          id: item.id || "",
          name: type,
          arguments: {
            tool: item.tool || item.kind || "",
            path: item.agentPath || "",
            prompt: item.prompt || "",
          },
          status: item.status === "failed" ? "error" : "ok",
          time,
        },
        cwd,
        { sanitize }
      );
      rawItems.push({ kind: "tool", ...step });
    } else if (
      type &&
      type !== "turnDuration" &&
      type !== "sessionMeta" &&
      type !== "tokenCount" &&
      (/(?:tool|call|action|exec|search|mcp|browser|computer|widget)/i.test(type) ||
        item.arguments !== undefined ||
        item.input !== undefined ||
        item.function !== undefined)
    ) {
      const step = normalizeToolStep(
        {
          id: item.id || item.call_id || "",
          name: item.tool || item.name || item.function?.name || type,
          arguments: item.arguments ?? item.args ?? item.input ?? item.function?.arguments ?? item.action ?? item,
          output: item.output ?? item.result ?? item.error ?? "",
          isError: item.status === "failed" || Boolean(item.error),
          time,
        },
        cwd,
        { sanitize }
      );
      rawItems.push({ kind: "tool", ...step });
    }
  }
  return rawItems;
}

export function convertDshExtraEvent(obj, { cwd = "", toolMap = null, sanitize = defaultSanitize } = {}) {
  if (!obj || typeof obj !== "object") return null;
  const t = obj.time ? new Date(obj.time).toISOString() : "";

  if (obj.type === "command/run" && obj.data) {
    const callId = String(obj.data.commandId || `cmd-${obj.seq || Date.now()}`);
    const step = normalizeToolStep(
      {
        id: callId,
        name: "command_run",
        arguments: { name: obj.data.name || "", args: obj.data.args || "" },
        time: t,
      },
      cwd,
      { sanitize }
    );
    if (toolMap) toolMap.set(callId, step);
    return { kind: "tool", ...step };
  }

  if (obj.type === "command/done" && obj.data && toolMap) {
    const callId = String(obj.data.commandId || "");
    const target = callId ? toolMap.get(callId) : null;
    if (target) {
      const out = obj.data.output || obj.data.message || obj.data.error || "";
      if (out) {
        enrichToolStepWithOutput(target, out, {
          isError: obj.data.ok === false || Boolean(obj.data.error),
          sanitize,
        });
      } else if (obj.data.ok === false || obj.data.error) {
        target.status = "error";
      }
    }
    return null;
  }

  if (obj.type === "approval/asked" && obj.data) {
    const callId = String(obj.data.id || obj.data.callId || `appr-${obj.seq || Date.now()}`);
    const step = normalizeToolStep(
      {
        id: callId,
        name: "approval_asked",
        arguments: {
          toolName: obj.data.toolName || "",
          reason: obj.data.reason || "Approval requested",
        },
        time: t,
      },
      cwd,
      { sanitize }
    );
    if (toolMap) toolMap.set(callId, step);
    return { kind: "tool", ...step };
  }

  if (obj.type === "approval/decided" && obj.data && toolMap) {
    const callId = String(obj.data.id || obj.data.callId || "");
    const target = callId ? toolMap.get(callId) : null;
    if (target) {
      const decision = String(obj.data.decision || obj.data.outcome || obj.data.approved || "").trim();
      if (decision) {
        enrichToolStepWithOutput(target, decision, {
          isError: /deny|reject|cancel|false/i.test(decision),
          sanitize,
        });
      } else if (/deny|reject|cancel|false/i.test(decision)) {
        target.status = "error";
      }
    }
    return null;
  }

  if (obj.type === "todo/write" && Array.isArray(obj.data?.todos)) {
    const step = normalizeToolStep(
      {
        id: `todo-${obj.seq || Date.now()}`,
        name: "todo_write",
        arguments: { todos: obj.data.todos },
        time: t,
      },
      cwd,
      { sanitize }
    );
    return { kind: "tool", ...step };
  }

  return null;
}

export function buildPathDisplayLabel(dirPath) {
  const clean = cleanToolPathString(dirPath);
  if (!clean) return "";
  return path.basename(clean) || clean;
}
