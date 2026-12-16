import { sanitizeSensitiveText } from "../store.js";

export const ANTIGRAVITY_PERMISSION_PRESETS = Object.freeze([
  { id: "request_review", enumValue: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW" },
  { id: "default", enumValue: "AGENT_PERMISSION_PRESET_DEFAULT" },
  { id: "auto", enumValue: "AGENT_PERMISSION_PRESET_AUTO" },
  { id: "turbo", enumValue: "AGENT_PERMISSION_PRESET_TURBO" },
]);

const PRESET_BY_ID = new Map(ANTIGRAVITY_PERMISSION_PRESETS.map((p) => [p.id, p.enumValue]));
const PRESET_BY_ENUM = new Map(ANTIGRAVITY_PERMISSION_PRESETS.map((p) => [p.enumValue, p.id]));

export function normalizeAntigravityPresetFromEnum(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  if (PRESET_BY_ENUM.has(clean)) return PRESET_BY_ENUM.get(clean);
  const low = clean.toLowerCase();
  if (PRESET_BY_ID.has(low)) return low;
  if (low.includes("request_review")) return "request_review";
  if (low.includes("turbo")) return "turbo";
  if (low.includes("auto")) return "auto";
  if (low.includes("default") || low.includes("legacy")) return "default";
  return "";
}

export function resolveAntigravityPresetToEnum(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  if (PRESET_BY_ENUM.has(clean)) return clean;
  const low = clean.toLowerCase();
  return PRESET_BY_ID.get(low) || "";
}

function parseJsonSafe(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function buildPermissionOptions(persistScope = "PERMISSION_SCOPE_GLOBAL") {
  return [
    {
      optionId: "allow_once",
      kind: "allow_once",
      scope: "PERMISSION_SCOPE_ONCE",
      allow: true,
      labelKey: "agAllowOnce",
      name: "Yes, allow this time",
    },
    {
      optionId: "allow_conversation",
      kind: "allow_always",
      scope: "PERMISSION_SCOPE_CONVERSATION",
      allow: true,
      labelKey: "agAllowConversation",
      name: "Yes, and always allow in this conversation",
    },
    {
      optionId: "allow_always",
      kind: "allow_always",
      scope: persistScope,
      allow: true,
      labelKey: "agAllowAlways",
      name: "Yes, and always allow",
    },
    {
      optionId: "deny",
      kind: "reject_once",
      scope: "PERMISSION_SCOPE_ONCE",
      allow: false,
      labelKey: "agDeny",
      name: "No",
    },
  ];
}

function buildConfirmOptions() {
  return [
    {
      optionId: "allow_once",
      kind: "allow_once",
      allow: true,
      labelKey: "permissionAllowOnce",
      name: "Allow Once",
    },
    {
      optionId: "deny",
      kind: "reject_once",
      allow: false,
      labelKey: "permissionRejectOnce",
      name: "Reject",
    },
  ];
}

function formatPermissionTitle(action, actionDescription, target) {
  const cleanAction = String(action || "").trim().toLowerCase();
  if (cleanAction === "read_file" || cleanAction === "view_file") {
    return "Allow read access to this path?";
  }
  if (cleanAction === "write_file" || cleanAction === "edit_file" || cleanAction === "write_to_file") {
    return "Allow write access to this path?";
  }
  if (cleanAction === "run_command" || cleanAction === "execute_command") {
    return "Allow running this command?";
  }
  if (actionDescription) return actionDescription;
  if (cleanAction) return `Allow ${cleanAction}?`;
  return target ? "Allow this operation?" : "Permission Request";
}

export function extractAntigravityLiveInteraction(trajectoryRes, sessionId = "") {
  const runStatus = String(trajectoryRes?.status || "").trim();
  const trajectory = trajectoryRes?.trajectory && typeof trajectoryRes.trajectory === "object"
    ? trajectoryRes.trajectory
    : {};
  const trajectoryId = String(trajectory.trajectoryId || "").trim();
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps : [];

  let waitingStep = null;
  let waitingIndex = -1;
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    if (!st || typeof st !== "object") continue;
    const stStatus = String(st.status || "").trim().toUpperCase();
    if (stStatus === "CORTEX_STEP_STATUS_WAITING" && st.requestedInteraction && typeof st.requestedInteraction === "object") {
      waitingStep = st;
      waitingIndex = i;
      break;
    }
  }

  if (!waitingStep || waitingIndex < 0) {
    const isRunning = /RUNNING|IN_PROGRESS/i.test(runStatus);
    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: isRunning,
      waiting: false,
      stepIndex: -1,
      pendingPermission: null,
      pendingQuestion: null,
    };
  }

  const req = waitingStep.requestedInteraction;
  const meta = waitingStep.metadata && typeof waitingStep.metadata === "object" ? waitingStep.metadata : {};
  const toolCall = meta.toolCall && typeof meta.toolCall === "object" ? meta.toolCall : {};
  const toolArgs = parseJsonSafe(toolCall.argumentsJson);
  const requestId = `${trajectoryId || sessionId || "ag"}:${waitingIndex}`;
  const createdAt = String(meta.createdAt || "").trim();

  if (req.askQuestion && typeof req.askQuestion === "object") {
    const rawQs = Array.isArray(req.askQuestion.questions) ? req.askQuestion.questions : [];
    const questions = rawQs
      .map((q) => {
        if (!q || typeof q !== "object") return null;
        const qText = sanitizeSensitiveText(String(q.question || "").trim());
        const opts = (Array.isArray(q.options) ? q.options : [])
          .map((opt, idx) => {
            if (typeof opt === "string") {
              return { id: String(idx), label: sanitizeSensitiveText(opt.trim()) };
            }
            const label = sanitizeSensitiveText(String(opt?.text || opt?.label || "").trim());
            if (!label) return null;
            return {
              id: String(opt?.id || idx),
              label,
            };
          })
          .filter(Boolean);
        if (!qText && opts.length === 0) return null;
        return {
          question: qText,
          multiSelect: Boolean(q.isMultiSelect),
          options: opts,
        };
      })
      .filter(Boolean);

    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: false,
      waiting: true,
      stepIndex: waitingIndex,
      pendingPermission: null,
      pendingQuestion: {
        engine: "antigravity",
        requestId,
        trajectoryId,
        stepIndex: waitingIndex,
        stepId: String(waitingIndex),
        toolName: "ask_question",
        time: createdAt,
        questions,
      },
    };
  }

  if (req.permission && typeof req.permission === "object") {
    const spec = req.permission;
    const res = spec.resource && typeof spec.resource === "object" ? spec.resource : {};
    const action = sanitizeSensitiveText(String(res.action || toolCall.name || "permission").trim());
    const target = sanitizeSensitiveText(
      String(res.target || toolArgs.Path || toolArgs.TargetFile || toolArgs.CommandLine || toolArgs.command || "").trim()
    );
    const actionDescription = sanitizeSensitiveText(String(spec.actionDescription || "").trim());
    const reason = sanitizeSensitiveText(String(spec.reason || "").trim());
    const persistHint = String(spec.persistSuggestionType || "").toUpperCase();
    const persistScope = persistHint.includes("WORKSPACE")
      ? "PERMISSION_SCOPE_WORKSPACE"
      : persistHint.includes("PROJECT")
      ? "PERMISSION_SCOPE_PROJECT"
      : "PERMISSION_SCOPE_GLOBAL";
    const isCommand = /(?:command|shell|bash|exec|terminal)/i.test(action);
    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: false,
      waiting: true,
      stepIndex: waitingIndex,
      pendingQuestion: null,
      pendingPermission: {
        engine: "antigravity",
        requestId,
        trajectoryId,
        stepIndex: waitingIndex,
        interactionType: "permission",
        kind: action || "permission",
        title: formatPermissionTitle(action, actionDescription, target),
        actionDescription,
        reason,
        command: isCommand ? target : "",
        locations: !isCommand && target ? [target] : [],
        allowDenyInstruction: true,
        options: buildPermissionOptions(persistScope),
      },
    };
  }

  if (req.filePermission && typeof req.filePermission === "object") {
    const spec = req.filePermission;
    const uri = sanitizeSensitiveText(String(spec.absolutePathUri || toolArgs.Path || toolArgs.TargetFile || "").trim());
    const blockReason = sanitizeSensitiveText(String(spec.blockReason || "").trim());
    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: false,
      waiting: true,
      stepIndex: waitingIndex,
      pendingQuestion: null,
      pendingPermission: {
        engine: "antigravity",
        requestId,
        trajectoryId,
        stepIndex: waitingIndex,
        interactionType: "file_permission",
        kind: "file_permission",
        title: "Allow file access to this path?",
        reason: blockReason,
        absolutePathUri: uri,
        locations: uri ? [uri] : [],
        allowDenyInstruction: false,
        options: buildPermissionOptions("PERMISSION_SCOPE_GLOBAL"),
      },
    };
  }

  if (req.runCommand && typeof req.runCommand === "object") {
    const cmd = sanitizeSensitiveText(
      String(req.runCommand.proposedCommandLine || toolArgs.CommandLine || toolArgs.command || "").trim()
    );
    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: false,
      waiting: true,
      stepIndex: waitingIndex,
      pendingQuestion: null,
      pendingPermission: {
        engine: "antigravity",
        requestId,
        trajectoryId,
        stepIndex: waitingIndex,
        interactionType: "run_command",
        kind: "run_command",
        title: "Allow running this command?",
        proposedCommandLine: cmd,
        command: cmd,
        locations: [],
        allowDenyInstruction: false,
        options: buildConfirmOptions(),
      },
    };
  }

  const confirmTypeMap = [
    ["approvalInteraction", "approval_interaction", "Approval Request"],
    ["mcp", "mcp", "Allow MCP tool call?"],
    ["openBrowserUrl", "open_browser_url", "Allow opening browser URL?"],
    ["readUrlContent", "read_url_content", "Allow reading URL content?"],
    ["browserAction", "browser_action", "Allow browser action?"],
    ["executeBrowserJavascript", "execute_browser_javascript", "Allow browser script execution?"],
    ["captureBrowserScreenshot", "capture_browser_screenshot", "Allow browser screenshot?"],
    ["clickBrowserPixel", "click_browser_pixel", "Allow browser click?"],
    ["runExtensionCode", "run_extension_code", "Allow running extension code?"],
    ["openBrowserSetup", "open_browser_setup", "Allow opening browser setup?"],
    ["confirmBrowserSetup", "confirm_browser_setup", "Confirm browser setup?"],
    ["sendCommandInput", "send_command_input", "Allow sending terminal input?"],
    ["deploy", "deploy", "Allow deployment?"],
    ["elicitation", "elicitation", "Input Confirmation"],
  ];

  for (const [reqKey, interactionType, fallbackTitle] of confirmTypeMap) {
    if (req[reqKey] && typeof req[reqKey] === "object") {
      const target = sanitizeSensitiveText(
        String(toolArgs.Url || toolArgs.url || toolArgs.Path || toolCall.name || "").trim()
      );
      return {
        sessionId: String(sessionId || "").trim(),
        trajectoryId,
        runStatus,
        running: false,
        waiting: true,
        stepIndex: waitingIndex,
        pendingQuestion: null,
        pendingPermission: {
          engine: "antigravity",
          requestId,
          trajectoryId,
          stepIndex: waitingIndex,
          interactionType,
          kind: toolCall.name || interactionType,
          title: fallbackTitle,
          command: "",
          locations: target ? [target] : [],
          allowDenyInstruction: false,
          options: buildConfirmOptions(),
        },
      };
    }
  }

  return {
    sessionId: String(sessionId || "").trim(),
    trajectoryId,
    runStatus,
    running: false,
    waiting: true,
    stepIndex: waitingIndex,
    pendingQuestion: null,
    pendingPermission: {
      engine: "antigravity",
      requestId,
      trajectoryId,
      stepIndex: waitingIndex,
      interactionType: "approval_interaction",
      kind: toolCall.name || "approval",
      title: "Waiting for confirmation",
      command: "",
      locations: [],
      allowDenyInstruction: false,
      options: buildConfirmOptions(),
    },
  };
}

export function buildAntigravityInteractionPayload({
  trajectoryId,
  stepIndex,
  interactionType = "permission",
  optionId = "",
  allow,
  scope = "",
  cancelled = false,
  userDenyInstruction = "",
  absolutePathUri = "",
  proposedCommandLine = "",
  responses = null,
} = {}) {
  const cleanTraj = String(trajectoryId || "").trim();
  const idx = Number(stepIndex);
  if (!cleanTraj || !Number.isInteger(idx) || idx < 0) {
    throw new Error("Missing valid Antigravity trajectoryId or stepIndex.");
  }

  const base = {
    trajectoryId: cleanTraj,
    stepIndex: idx,
  };

  const type = String(interactionType || "permission").trim().toLowerCase();

  if (type === "ask_question") {
    if (cancelled) {
      return {
        ...base,
        askQuestion: { cancelled: true },
      };
    }
    const entries = (Array.isArray(responses) ? responses : []).map((entry) => ({
      question: String(entry?.question || ""),
      options: (Array.isArray(entry?.options) ? entry.options : []).map((opt, oIdx) => ({
        id: String(opt?.id ?? oIdx),
        text: String(opt?.text ?? opt?.label ?? ""),
      })),
      isMultiSelect: Boolean(entry?.isMultiSelect || entry?.multiSelect),
      selectedOptionIds: (Array.isArray(entry?.selectedOptionIds) ? entry.selectedOptionIds : [])
        .map((id) => String(id))
        .filter(Boolean),
      writeInResponse: String(entry?.writeInResponse || ""),
      skipped: Boolean(entry?.skipped),
    }));
    return {
      ...base,
      askQuestion: {
        responses: entries,
        cancelled: false,
      },
    };
  }

  const cleanOpt = String(optionId || "").trim().toLowerCase();
  const isAllow = cancelled
    ? false
    : typeof allow === "boolean"
    ? allow
    : cleanOpt !== "deny" && !cleanOpt.startsWith("reject");

  const resolvedScope =
    String(scope || "").trim() ||
    (cleanOpt === "allow_conversation"
      ? "PERMISSION_SCOPE_CONVERSATION"
      : cleanOpt === "allow_always"
      ? "PERMISSION_SCOPE_GLOBAL"
      : "PERMISSION_SCOPE_ONCE");

  if (type === "permission") {
    const denyText = String(userDenyInstruction || "").trim();
    return {
      ...base,
      permission: {
        allow: isAllow,
        scope: isAllow ? resolvedScope : "PERMISSION_SCOPE_ONCE",
        ...(!isAllow && denyText ? { userDenyInstruction: denyText } : {}),
      },
    };
  }

  if (type === "file_permission") {
    return {
      ...base,
      filePermission: {
        allow: isAllow,
        scope: isAllow ? resolvedScope : "PERMISSION_SCOPE_ONCE",
        ...(absolutePathUri ? { absolutePathUri: String(absolutePathUri) } : {}),
      },
    };
  }

  if (type === "run_command") {
    const cmd = String(proposedCommandLine || "");
    return {
      ...base,
      runCommand: {
        confirm: isAllow,
        ...(cmd ? { proposedCommandLine: cmd, submittedCommandLine: cmd } : {}),
      },
    };
  }

  const camelFieldMap = {
    approval_interaction: "approvalInteraction",
    mcp: "mcp",
    open_browser_url: "openBrowserUrl",
    read_url_content: "readUrlContent",
    browser_action: "browserAction",
    execute_browser_javascript: "executeBrowserJavascript",
    capture_browser_screenshot: "captureBrowserScreenshot",
    click_browser_pixel: "clickBrowserPixel",
    run_extension_code: "runExtensionCode",
    open_browser_setup: "openBrowserSetup",
    confirm_browser_setup: "confirmBrowserSetup",
    send_command_input: "sendCommandInput",
    deploy: "deploy",
    elicitation: "elicitation",
  };
  const fieldName = camelFieldMap[type] || "approvalInteraction";
  return {
    ...base,
    [fieldName]: { confirm: isAllow },
  };
}
