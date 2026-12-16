import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildAntigravityInteractionPayload,
  extractAntigravityLiveInteraction,
  normalizeAntigravityPresetFromEnum,
  resolveAntigravityPresetToEnum,
} from "../../src/agents/providers/antigravity-interactions.js";
import { createAntigravityAdapter } from "../../src/agents/providers/antigravity.js";

test("antigravity permission preset enum mapping round-trips", () => {
  assert.equal(normalizeAntigravityPresetFromEnum("AGENT_PERMISSION_PRESET_REQUEST_REVIEW"), "request_review");
  assert.equal(normalizeAntigravityPresetFromEnum("AGENT_PERMISSION_PRESET_DEFAULT"), "default");
  assert.equal(normalizeAntigravityPresetFromEnum("AGENT_PERMISSION_PRESET_AUTO"), "auto");
  assert.equal(normalizeAntigravityPresetFromEnum("AGENT_PERMISSION_PRESET_TURBO"), "turbo");
  assert.equal(resolveAntigravityPresetToEnum("request_review"), "AGENT_PERMISSION_PRESET_REQUEST_REVIEW");
  assert.equal(resolveAntigravityPresetToEnum("default"), "AGENT_PERMISSION_PRESET_DEFAULT");
  assert.equal(resolveAntigravityPresetToEnum("auto"), "AGENT_PERMISSION_PRESET_AUTO");
  assert.equal(resolveAntigravityPresetToEnum("turbo"), "AGENT_PERMISSION_PRESET_TURBO");
  assert.equal(resolveAntigravityPresetToEnum("unknown"), "");
});

test("extractAntigravityLiveInteraction parses live read_file permission waiting step", () => {
  const trajRes = {
    status: "CASCADE_RUN_STATUS_RUNNING",
    trajectory: {
      trajectoryId: "c0694bc7-ebe0-4b42-8904-f6250bfdd10a",
      steps: [
        { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE" },
        {
          type: "CORTEX_STEP_TYPE_GENERIC",
          status: "CORTEX_STEP_STATUS_WAITING",
          metadata: {
            createdAt: "2026-12-14T03:37:20.293910Z",
            toolCall: {
              id: "call_1",
              name: "read_file",
              argumentsJson: JSON.stringify({ Path: "/Users/tongli/Downloads/git/local-mcp/AGENTS.md" }),
            },
          },
          requestedInteraction: {
            permission: {
              resource: {
                action: "read_file",
                target: "/Users/tongli/Downloads/git/local-mcp/AGENTS.md",
              },
              actionDescription: "Analyzing AGENTS.md",
            },
          },
        },
      ],
    },
  };

  const live = extractAntigravityLiveInteraction(trajRes, "f0711dc1-6a0d-47f5-8ae5-2f2601e1db7e");
  assert.equal(live.waiting, true);
  assert.equal(live.stepIndex, 1);
  assert.equal(live.trajectoryId, "c0694bc7-ebe0-4b42-8904-f6250bfdd10a");
  assert.equal(live.pendingQuestion, null);
  assert.ok(live.pendingPermission);
  assert.equal(live.pendingPermission.engine, "antigravity");
  assert.equal(live.pendingPermission.interactionType, "permission");
  assert.equal(live.pendingPermission.title, "Allow read access to this path?");
  assert.deepEqual(live.pendingPermission.locations, ["/Users/tongli/Downloads/git/local-mcp/AGENTS.md"]);
  assert.equal(live.pendingPermission.allowDenyInstruction, true);
  assert.equal(live.pendingPermission.options.length, 4);
  assert.equal(live.pendingPermission.options[0].scope, "PERMISSION_SCOPE_ONCE");
  assert.equal(live.pendingPermission.options[1].scope, "PERMISSION_SCOPE_CONVERSATION");
  assert.equal(live.pendingPermission.options[2].scope, "PERMISSION_SCOPE_GLOBAL");
  assert.equal(live.pendingPermission.options[3].allow, false);
});

test("extractAntigravityLiveInteraction parses live askQuestion waiting step", () => {
  const trajRes = {
    status: "CASCADE_RUN_STATUS_RUNNING",
    trajectory: {
      trajectoryId: "traj-ask-1",
      steps: [
        {
          type: "CORTEX_STEP_TYPE_ASK_QUESTION",
          status: "CORTEX_STEP_STATUS_WAITING",
          metadata: { createdAt: "2026-12-14T04:00:00Z" },
          requestedInteraction: {
            askQuestion: {
              questions: [
                {
                  question: "Deploy to production now?",
                  isMultiSelect: false,
                  options: [
                    { id: "opt_yes", text: "Yes (Recommended)" },
                    { id: "opt_no", text: "No, stage only" },
                  ],
                },
              ],
            },
          },
        },
      ],
    },
  };

  const live = extractAntigravityLiveInteraction(trajRes, "f0711dc1-6a0d-47f5-8ae5-2f2601e1db7e");
  assert.equal(live.waiting, true);
  assert.equal(live.pendingPermission, null);
  assert.ok(live.pendingQuestion);
  assert.equal(live.pendingQuestion.engine, "antigravity");
  assert.equal(live.pendingQuestion.trajectoryId, "traj-ask-1");
  assert.equal(live.pendingQuestion.stepIndex, 0);
  assert.equal(live.pendingQuestion.questions.length, 1);
  assert.equal(live.pendingQuestion.questions[0].options[0].id, "opt_yes");
  assert.equal(live.pendingQuestion.questions[0].options[0].label, "Yes (Recommended)");
});

test("buildAntigravityInteractionPayload builds permission, deny instruction, and askQuestion payloads", () => {
  const allowConv = buildAntigravityInteractionPayload({
    trajectoryId: "traj-1",
    stepIndex: 11,
    interactionType: "permission",
    optionId: "allow_conversation",
  });
  assert.deepEqual(allowConv, {
    trajectoryId: "traj-1",
    stepIndex: 11,
    permission: {
      allow: true,
      scope: "PERMISSION_SCOPE_CONVERSATION",
    },
  });

  const denyWithReason = buildAntigravityInteractionPayload({
    trajectoryId: "traj-1",
    stepIndex: 11,
    interactionType: "permission",
    optionId: "deny",
    allow: false,
    userDenyInstruction: "Read README.md instead",
  });
  assert.deepEqual(denyWithReason, {
    trajectoryId: "traj-1",
    stepIndex: 11,
    permission: {
      allow: false,
      scope: "PERMISSION_SCOPE_ONCE",
      userDenyInstruction: "Read README.md instead",
    },
  });

  const askReply = buildAntigravityInteractionPayload({
    trajectoryId: "traj-ask-1",
    stepIndex: 3,
    interactionType: "ask_question",
    responses: [
      {
        question: "Deploy?",
        options: [{ id: "opt_yes", text: "Yes" }],
        isMultiSelect: false,
        selectedOptionIds: ["opt_yes"],
        writeInResponse: "",
        skipped: false,
      },
    ],
  });
  assert.deepEqual(askReply, {
    trajectoryId: "traj-ask-1",
    stepIndex: 3,
    askQuestion: {
      responses: [
        {
          question: "Deploy?",
          options: [{ id: "opt_yes", text: "Yes" }],
          isMultiSelect: false,
          selectedOptionIds: ["opt_yes"],
          writeInResponse: "",
          skipped: false,
        },
      ],
      cancelled: false,
    },
  });
});

test("createAntigravityAdapter responds to interactions and updates permission presets via ConnectRPC", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-perm-test-"));
  const daemonDir = path.join(tmpHome, ".gemini", "antigravity", "daemon");
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.writeFileSync(
    path.join(daemonDir, "hub_test.json"),
    JSON.stringify({ httpPort: 54321, csrfToken: "test-csrf", pid: process.pid })
  );

  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    calls.push({ url, body, headers: init?.headers || {} });
    if (url.endsWith("/GetPermissionSettings")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            globalPreset: "AGENT_PERMISSION_PRESET_AUTO",
            globalArtifactReviewMode: "ARTIFACT_REVIEW_MODE_ALWAYS",
          }),
      };
    }
    if (url.endsWith("/UpdatePermissionSettings") || url.endsWith("/HandleCascadeUserInteraction")) {
      return { ok: true, status: 200, text: async () => "{}" };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const adapter = createAntigravityAdapter({ homeDir: tmpHome, fetchImpl });
    const permRes = await adapter.getPermissionSettings();
    assert.equal(permRes.available, true);
    assert.equal(permRes.preset, "auto");

    const updRes = await adapter.updatePermissionSettings({ preset: "turbo" });
    assert.equal(updRes.ok, true);
    assert.equal(updRes.preset, "turbo");
    assert.equal(calls[1].body.preset, "AGENT_PERMISSION_PRESET_TURBO");

    const interRes = await adapter.respondToInteraction({
      sessionId: "f0711dc1-6a0d-47f5-8ae5-2f2601e1db7e",
      trajectoryId: "c0694bc7-ebe0-4b42-8904-f6250bfdd10a",
      stepIndex: 11,
      interactionType: "permission",
      optionId: "allow_once",
      allow: true,
      scope: "PERMISSION_SCOPE_ONCE",
    });
    assert.equal(interRes.ok, true);
    assert.equal(calls[2].body.cascadeId, "f0711dc1-6a0d-47f5-8ae5-2f2601e1db7e");
    assert.deepEqual(calls[2].body.interaction, {
      trajectoryId: "c0694bc7-ebe0-4b42-8904-f6250bfdd10a",
      stepIndex: 11,
      permission: { allow: true, scope: "PERMISSION_SCOPE_ONCE" },
    });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

import { parseSingleClaudeJsonl } from "../../src/ui/sessions/claude.js";

test("extractAntigravityLiveInteraction supports elicitation, deploy, and sendCommandInput", () => {
  for (const [reqKey, expectedType] of [
    ["elicitation", "elicitation"],
    ["deploy", "deploy"],
    ["sendCommandInput", "send_command_input"],
  ]) {
    const live = extractAntigravityLiveInteraction(
      {
        status: "CASCADE_RUN_STATUS_RUNNING",
        trajectory: {
          trajectoryId: "traj-ext-1",
          steps: [
            {
              type: "CORTEX_STEP_TYPE_GENERIC",
              status: "CORTEX_STEP_STATUS_WAITING",
              requestedInteraction: { [reqKey]: {} },
            },
          ],
        },
      },
      "f0711dc1-6a0d-47f5-8ae5-2f2601e1db7e"
    );
    assert.equal(live.waiting, true);
    assert.equal(live.pendingPermission?.interactionType, expectedType);
    const payload = buildAntigravityInteractionPayload({
      trajectoryId: "traj-ext-1",
      stepIndex: 0,
      interactionType: expectedType,
      allow: true,
    });
    assert.equal(payload[reqKey]?.confirm, true);
  }
});

test("parseSingleClaudeJsonl detects AskUserQuestion and ExitPlanMode and clears on tool_result", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-ask-test-"));
  const askFile = path.join(tmpDir, "sess-ask.jsonl");
  const planFile = path.join(tmpDir, "sess-plan.jsonl");
  try {
    fs.writeFileSync(
      askFile,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-14T06:00:00Z",
          message: { role: "user", content: "Help me pick a database" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-14T06:00:01Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_ask_1",
                name: "AskUserQuestion",
                input: {
                  questions: [
                    {
                      header: "DB",
                      question: "Which databases should we support?",
                      multiSelect: true,
                      options: [
                        { label: "PostgreSQL", description: "Relational" },
                        { label: "SQLite", description: "Embedded" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        }),
      ].join("\n") + "\n"
    );
    const statAsk = fs.statSync(askFile);
    const parsedAsk = parseSingleClaudeJsonl(
      { full: askFile, mtimeMs: statAsk.mtimeMs, size: statAsk.size },
      { sessionId: "sess-ask", needFull: true }
    );
    assert.equal(parsedAsk.status, "waiting");
    assert.equal(parsedAsk.pendingQuestion?.engine, "claude");
    assert.equal(parsedAsk.pendingQuestion?.questions?.length, 1);
    assert.equal(parsedAsk.pendingQuestion?.questions?.[0]?.multiSelect, true);

    const turnTimelineSrc = fs.readFileSync(
      path.join(process.cwd(), "src/ui/public/turn-timeline.js"),
      "utf8"
    );
    assert.match(turnTimelineSrc, /id="ask-custom-input"/);

    fs.appendFileSync(
      askFile,
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-14T06:00:05Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_ask_1", content: "PostgreSQL" }],
        },
      }) + "\n"
    );
    const statAsk2 = fs.statSync(askFile);
    const parsedAfter = parseSingleClaudeJsonl(
      { full: askFile, mtimeMs: statAsk2.mtimeMs + 1000, size: statAsk2.size },
      { sessionId: "sess-ask", needFull: true }
    );
    assert.equal(parsedAfter.pendingQuestion, undefined);

    fs.writeFileSync(
      planFile,
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-14T06:01:00Z",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_plan_1", name: "ExitPlanMode", input: {} }],
          },
        }),
      ].join("\n") + "\n"
    );
    const statPlan = fs.statSync(planFile);
    const parsedPlan = parseSingleClaudeJsonl(
      { full: planFile, mtimeMs: statPlan.mtimeMs, size: statPlan.size },
      { sessionId: "sess-plan", needFull: true }
    );
    assert.equal(parsedPlan.status, "waiting");
    assert.equal(parsedPlan.pendingPermission?.engine, "claude");
    assert.equal(parsedPlan.pendingPermission?.interactionType, "plan_approval");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
