import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createRuntimeConfig } from "../../src/core/config.js";
import { getUiCopy } from "../../src/ui/copy.js";
import { resolveWorkspaceOrSessionMediaPath } from "../../src/ui/media-preview.js";
import { buildSessionCollaborationContext, mergeCollabStepsInTurn } from "../../src/ui/collab-nodes.js";
import { createSessionController } from "../../src/ui/sessions.js";
import { parseAntigravityEntries } from "../../src/ui/sessions/antigravity.js";
import {
  classifyUserAttachmentKind,
  extractAttachmentsFromContentBlocks,
  extractAttachmentsFromTextMetadata,
  extractQuotesFromTextMetadata,
  foldTimelineItems,
  mergeNormalizedAttachments,
  normalizeUserAttachment,
} from "../../src/ui/sessions/io-cache.js";
import { normalizeToolStep } from "../../src/ui/tool-normalizer.js";

async function loadTurnTimelineModuleForNodeTest() {
  const mdUrl = pathToFileURL(path.resolve("src/ui/public/markdown.js")).href;
  const src = readFileSync(path.resolve("src/ui/public/turn-timeline.js"), "utf8").replace(
    '"/assets/markdown.js"',
    JSON.stringify(mdUrl)
  );
  return import(`data:text/javascript;base64,${Buffer.from(src, "utf8").toString("base64")}`);
}

test("user attachment normalization covers all file categories and Antigravity USER_INPUT media/metadata", () => {
  assert.equal(classifyUserAttachmentKind("image/png", "shot.png"), "image");
  assert.equal(classifyUserAttachmentKind("application/pdf", "spec.pdf"), "pdf");
  assert.equal(classifyUserAttachmentKind("video/mp4", "demo.mp4"), "video");
  assert.equal(classifyUserAttachmentKind("audio/mpeg", "voice.mp3"), "audio");
  assert.equal(classifyUserAttachmentKind("", "archive.tar.gz"), "archive");
  assert.equal(classifyUserAttachmentKind("", "deck.pptx"), "presentation");
  assert.equal(classifyUserAttachmentKind("", "keynote.key"), "presentation");
  assert.equal(classifyUserAttachmentKind("", "sheet.xlsx"), "spreadsheet");
  assert.equal(classifyUserAttachmentKind("", "export.csv"), "spreadsheet");
  assert.equal(classifyUserAttachmentKind("", "report.docx"), "document");
  assert.equal(classifyUserAttachmentKind("", "server.js"), "code");
  assert.equal(classifyUserAttachmentKind("application/octet-stream", "blob.bin"), "file");

  const winUri = normalizeUserAttachment({ uri: "file:///C:/Users/demo/screen%201.png", mime_type: "image/png" });
  assert.equal(winUri.kind, "image");
  assert.equal(winUri.name, "screen 1.png");
  assert.equal(winUri.path, "C:/Users/demo/screen 1.png");

  const metaTxt = [
    "<ADDITIONAL_METADATA>",
    "The user has uploaded 2 file(s):",
    "- C:/Users/demo/.gemini/antigravity/brain/11111111-1111-4111-8111-111111111111/.user_uploaded/spec.pdf",
    "- C:/Users/demo/.gemini/antigravity/brain/11111111-1111-4111-8111-111111111111/.user_uploaded/shot.jpg",
    "</ADDITIONAL_METADATA>",
    "<USER_SETTINGS_CHANGE>",
    "The user changed setting Model Selection.",
    "</USER_SETTINGS_CHANGE>",
  ].join("\n");

  const metaAtts = extractAttachmentsFromTextMetadata(metaTxt);
  assert.equal(metaAtts.length, 2);
  assert.equal(metaAtts[0].kind, "pdf");
  assert.equal(metaAtts[1].kind, "image");

  const contentBlocksAtts = extractAttachmentsFromContentBlocks([
    { type: "input_image", image_url: "file:///tmp/diagram.webp" },
    { type: "input_file", path: "/tmp/trace.log", mime_type: "text/plain", name: "trace.log" },
  ]);
  assert.equal(contentBlocksAtts.length, 2);
  assert.equal(contentBlocksAtts[0].kind, "image");
  assert.equal(contentBlocksAtts[1].kind, "code");

  const deduped = mergeNormalizedAttachments(
    [{ path: "C:/repo/shot.png", mimeType: "image/png" }],
    [{ path: "C:\\repo\\shot.png", mimeType: "image/png" }]
  );
  assert.equal(deduped.length, 1);

  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      media: [
        {
          mime_type: "image/png",
          uri: "C:/Users/demo/.gemini/antigravity/brain/11111111-1111-4111-8111-111111111111/.user_uploaded/shot.png",
        },
      ],
      content: metaTxt,
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "Checked the screenshot and PDF.",
    }),
  ];

  const parsed = parseAntigravityEntries((onLine) => lines.forEach(onLine), {
    id: "11111111-1111-4111-8111-111111111111",
    logFile: "/fake/transcript.jsonl",
    mtimeMs: Date.now() - 120_000,
    size: 1024,
    needFull: true,
  });
  assert.ok(Array.isArray(parsed.timeline));
  const userTurn = parsed.timeline.find((t) => t.kind === "user");
  assert.ok(userTurn, "attachment-only user turn must still be preserved when XML wrappers are stripped");
  assert.equal(userTurn.text, "");
  assert.equal(userTurn.attachments?.length, 3);
  assert.deepEqual(
    userTurn.attachments.map((a) => a.kind),
    ["image", "pdf", "image"]
  );

  const rawFolded = foldTimelineItems([
    {
      kind: "user",
      text: "",
      attachments: [{ kind: "video", name: "clip.mp4", path: "/repo/clip.mp4", mimeType: "video/mp4" }],
      time: "2026-12-15T10:00:00.000Z",
    },
  ]);
  assert.equal(rawFolded.length, 1);
  assert.equal(rawFolded[0].attachments?.[0]?.kind, "video");
});

test("resolveWorkspaceOrSessionMediaPath allows trusted session .user_uploaded only and blocks secrets", async (t) => {
  const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lmcp-att-sec-")));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const homeDir = path.join(tmpRoot, "home");
  const wsDir = path.join(tmpRoot, "workspace");
  const uuid = "22222222-2222-4222-8222-222222222222";
  const uploadedDir = path.join(homeDir, ".gemini", "antigravity", "brain", uuid, ".user_uploaded");
  const sysLogsDir = path.join(homeDir, ".gemini", "antigravity", "brain", uuid, ".system_generated", "logs");
  const sysLogsMediaDir = path.join(sysLogsDir, "media");
  const sshDir = path.join(homeDir, ".ssh");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(uploadedDir, { recursive: true });
  mkdirSync(sysLogsMediaDir, { recursive: true });
  mkdirSync(sshDir, { recursive: true });

  const uploadedImg = path.join(uploadedDir, "preview.png");
  const stepMediaImg = path.join(sysLogsMediaDir, "step_924_media_0.jpg");
  const secretEnv = path.join(uploadedDir, ".env");
  const transcriptFile = path.join(sysLogsDir, "transcript.jsonl");
  const sshKey = path.join(sshDir, "id_rsa");
  writeFileSync(uploadedImg, "png-bytes");
  writeFileSync(stepMediaImg, "jpg-bytes");
  writeFileSync(secretEnv, "SECRET=1");
  writeFileSync(transcriptFile, "{}");
  writeFileSync(sshKey, "PRIVATE KEY");

  const config = createRuntimeConfig({
    cwd: wsDir,
    env: { LOCAL_CONTROL_ROOTS: wsDir },
  });

  const resolved = await resolveWorkspaceOrSessionMediaPath(config, uploadedImg, { homeDir });
  assert.equal(resolved, realpathSync.native(uploadedImg));
  const resolvedStepMedia = await resolveWorkspaceOrSessionMediaPath(config, stepMediaImg, { homeDir });
  assert.equal(resolvedStepMedia, realpathSync.native(stepMediaImg));

  await assert.rejects(() => resolveWorkspaceOrSessionMediaPath(config, secretEnv, { homeDir }));
  await assert.rejects(() => resolveWorkspaceOrSessionMediaPath(config, transcriptFile, { homeDir }));
  await assert.rejects(() => resolveWorkspaceOrSessionMediaPath(config, sshKey, { homeDir }));
});

test("invoke_subagent mixed-JSON conversationId extraction, live status binding, sidebar nesting, and running-only badge", async (t) => {
  const { renderSessionCollabBadge } = await loadTurnTimelineModuleForNodeTest();
  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-subagent-")));
  let ctl = null;
  t.after(async () => {
    try { await ctl?.close?.(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  const parentUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const childRunningUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const childDoneUuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const now = Date.now();

  const makeAgTranscript = (sid, entries) => {
    const dir = path.join(tmpRoot, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "transcript.jsonl");
    writeFileSync(file, entries.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    return file;
  };

  makeAgTranscript(childRunningUuid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T10:00:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Inspect live Hyprland logs\n</SYSTEM_MESSAGE>`,
      created_at: new Date(now - 5000).toISOString(),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "RUNNING",
      content: "Checking container status...",
      tool_calls: [{ id: "tc_run", name: "run_command", args: { CommandLine: "docker ps" }, status: "RUNNING" }],
      created_at: new Date(now - 3000).toISOString(),
    },
  ]);

  const childDonePath = makeAgTranscript(childDoneUuid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T09:50:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Audit schema constraints\n</SYSTEM_MESSAGE>`,
      created_at: new Date(now - 120_000).toISOString(),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "TASK_COMPLETE",
      status: "DONE",
      content: "Audit passed.",
      created_at: new Date(now - 100_000).toISOString(),
    },
  ]);
  const oldSec = (now - 150_000) / 1000;
  utimesSync(childDonePath, oldSec, oldSec);

  makeAgTranscript(parentUuid, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "Main Coordinator Task",
      created_at: new Date(now - 150_000).toISOString(),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Spawning two subagents.",
      tool_calls: [
        {
          id: "tc_sub_1",
          name: "invoke_subagent",
          args: { Role: "Hyprland Verifier", TypeName: "self", Prompt: "Inspect live Hyprland logs" },
          status: "DONE",
        },
        {
          id: "tc_sub_2",
          name: "invoke_subagent",
          args: { Role: "Schema Auditor", TypeName: "self", Prompt: "Audit schema constraints" },
          status: "DONE",
        },
      ],
      created_at: new Date(now - 6000).toISOString(),
    },
    {
      step_index: 2,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_sub_1",
      name: "invoke_subagent",
      content: `Created the following subagent:\n{\n  "conversationId": "${childRunningUuid}"\n}`,
      created_at: new Date(now - 5500).toISOString(),
    },
    {
      step_index: 3,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_sub_2",
      name: "invoke_subagent",
      content: `Created the following subagent:\n{\n  "conversationId": "${childDoneUuid}"\n}`,
      created_at: new Date(now - 115_000).toISOString(),
    },
  ]);

  const mixedStep = normalizeToolStep({
    id: "tc_sub_1",
    name: "invoke_subagent",
    arguments: { Role: "Hyprland Verifier", Prompt: "Inspect live Hyprland logs" },
    output: `Created the following subagent:\n{\n  "conversationId": "${childRunningUuid}"\n}`,
    status: "ok",
  });
  assert.equal(mixedStep.collab?.sessionId, childRunningUuid);

  const ctxDirect = buildSessionCollaborationContext({
    sessions: [
      { id: `antigravity:${parentUuid}`, sessionId: parentUuid, engine: "antigravity", title: "Main Coordinator Task", status: "ready" },
      { id: `antigravity:${childRunningUuid}`, sessionId: childRunningUuid, engine: "antigravity", title: "Inspect live Hyprland logs", status: "running" },
      { id: `antigravity:${childDoneUuid}`, sessionId: childDoneUuid, engine: "antigravity", title: "Audit schema constraints", status: "ready" },
    ],
  });
  const mergedSteps = mergeCollabStepsInTurn([{ kind: "tool", ...mixedStep }], ctxDirect, {
    currentSessionId: `antigravity:${parentUuid}`,
  });
  assert.equal(mergedSteps[0].collab.peerId, `antigravity:${childRunningUuid}`);
  assert.equal(mergedSteps[0].collab.canNavigate, true);
  assert.equal(mergedSteps[0].collab.status, "running");

  const config = createRuntimeConfig({ cwd: tmpRoot, env: { ALLOW_AGENTS: "1", LOCAL_CONTROL_ROOTS: tmpRoot } });
  const fakeHub = {
    events: { on() {}, off() {} },
    probeEngines: () => [{ engine: "antigravity", installed: true, available: true }],
    store: { baseDir: path.join(tmpRoot, "hub"), listTasks: () => [], listRegistered: () => [], getTask: () => null },
  };
  ctl = createSessionController({
    config,
    agentHub: fakeHub,
    homeDir: tmpRoot,
    dbPath: path.join(tmpRoot, ".local-mcp", "ui-cache.sqlite"),
  });

  const defaultListing = ctl.listSessions({ force: true });
  const visibleIds = defaultListing.sessions.map((s) => s.id);
  assert.ok(visibleIds.includes(`antigravity:${parentUuid}`), "parent must appear in default sidebar");
  assert.ok(!visibleIds.includes(`antigravity:${childRunningUuid}`), "running child subagent must be nested, not top-level");
  assert.ok(!visibleIds.includes(`antigravity:${childDoneUuid}`), "completed child subagent must be nested, not top-level");

  const searchByIdListing = ctl.listSessions({ q: childDoneUuid.slice(0, 8) });
  assert.ok(
    searchByIdListing.sessions.some((s) => s.id === `antigravity:${childDoneUuid}`),
    "searching by short UUID must still locate child subagent"
  );
  const searchByKeywordListing = ctl.listSessions({ q: "Audit schema" });
  assert.ok(
    searchByKeywordListing.sessions.some((s) => s.id === `antigravity:${childDoneUuid}`),
    "searching by keyword must still locate child subagent"
  );

  const parentSummary = defaultListing.sessions.find((s) => s.id === `antigravity:${parentUuid}`);
  assert.equal(parentSummary.collabSummary?.subagentCount, 2);
  assert.equal(parentSummary.collabSummary?.runningSubagentCount, 1);

  const uiCopyEn = getUiCopy("en");
  const runningBadge = renderSessionCollabBadge(parentSummary, { UI_COPY: uiCopyEn });
  assert.ok(runningBadge.includes("is-running") && runningBadge.includes("1 running"));

  const settledBadge = renderSessionCollabBadge(
    {
      ...parentSummary,
      collabSummary: { ...parentSummary.collabSummary, runningSubagentCount: 0, runningCount: 0 },
    },
    { UI_COPY: uiCopyEn }
  );
  assert.equal(settledBadge, "", "completed subagents must not show any sidebar collab badge");

  const childDetail = ctl.getSessionDetail(`antigravity:${childRunningUuid}`, { limit: 15 });
  assert.equal(childDetail.session?.isSubagent, true);
  assert.equal(childDetail.session?.parentSessionId, `antigravity:${parentUuid}`);
  assert.equal(childDetail.session?.parentTitle, "Main Coordinator Task");
  assert.ok(
    childDetail.session?.timeline?.some((t) => t.kind === "user" && t.text.includes("Inspect live Hyprland logs")),
    "child subagent initial [Message] prompt must appear in timeline"
  );
});

test("trilingual copy and frontend attachment + subagent drawer UI contracts hold", () => {
  for (const lang of ["zh", "en", "ja"]) {
    const wb = getUiCopy(lang).workbench;
    assert.ok(wb.tabSubagents);
    assert.ok(wb.subagentsBtn);
    assert.ok(wb.subagentOpenMain);
    assert.ok(wb.subagentBackParent);
    assert.ok(wb.attachmentKindPdf);
    assert.ok(wb.attachmentKindVideo);
  }
  const appJs = readFileSync(path.resolve("src/ui/public/app.js"), "utf8");
  assert.ok(appJs.includes("renderUserTurnAttachmentsMarkup"));
  assert.ok(appJs.includes("formatTruncatedAttachmentName"));
  assert.ok(appJs.includes("renderUserTurnQuotesMarkup"));
  assert.ok(appJs.includes("openSubagentInDrawer"));
  assert.ok(appJs.includes("detail-hierarchy-bar"));
  assert.ok(appJs.includes("promote-subagent-main"));
  assert.ok(appJs.includes("subagentAbort"));

  assert.ok(appJs.includes('data-action="preview-user-image" data-path="${esc(img.path || "")}"'));
  assert.ok(appJs.includes("if (!isDrawerRightViewport() && imgPath)"));

  const css = readFileSync(path.resolve("src/ui/public/styles.css"), "utf8");
  assert.ok(css.includes(".turn-user-att-gallery"));
  assert.ok(css.includes(".turn-user-att-chip"));
  assert.ok(css.includes("object-fit: contain;"));
  assert.ok(css.includes("aspect-ratio: 1 / 1;"));
  assert.ok(css.includes(".turn-user-quote-card"));
  assert.ok(css.includes(".subagent-drawer-wrap"));
  assert.ok(css.includes(".detail-header:has(.detail-hierarchy-bar)"));
  assert.match(css, /\.detail-header:has\(\.detail-hierarchy-bar\)\s*\{[^}]*height:\s*auto;/s);
  assert.ok(css.includes(".modal-card.lightbox-modal-card"));
  assert.ok(css.includes("width: fit-content;"));
});

test("resolveAttachmentUrls extracts valid string URLs from buildMarkdownLocalImageUrl and never produces [object Object]", () => {
  const appJs = readFileSync(path.resolve("src/ui/public/app.js"), "utf8");
  const absMatch = appJs.match(/function isAbsoluteFsPath\(filePath\) \{[\s\S]*?\n\}/);
  const buildMatch = appJs.match(/function buildMarkdownLocalImageUrl\(filePath, baseDir = ""\) \{[\s\S]*?\n\}/);
  const resolveMatch = appJs.match(/function resolveAttachmentUrls\(att, cwd = ""\) \{[\s\S]*?\n\}/);
  assert.ok(absMatch && buildMatch && resolveMatch, "attachment URL helpers must exist in app.js");

  for (const deferMode of [false, true]) {
    const resolveFn = new Function(
      "isMobileContainerEnv",
      "liveP2p",
      "resolveApiUrl",
      `${absMatch[0]}\n${buildMatch[0]}\n${resolveMatch[0]}\nreturn resolveAttachmentUrls;`
    )(
      () => deferMode,
      { isActive: () => deferMode },
      (p) => (p.startsWith("/") ? `https://demo.example${p}` : p)
    );

    const relRes = resolveFn({ path: "shots/demo.png", kind: "image" }, "C:/repo");
    assert.equal(typeof relRes.thumbSrc, "string");
    assert.equal(typeof relRes.rawSrc, "string");
    assert.ok(relRes.thumbSrc.includes("/api/ui/workspace/file-raw?"));
    assert.ok(relRes.thumbSrc.includes("mode=preview"));
    assert.ok(relRes.rawSrc.includes("/api/ui/workspace/file-raw?"));
    assert.ok(relRes.rawSrc.includes("mode=raw"));
    assert.ok(!relRes.thumbSrc.includes("[object Object]"));
    assert.ok(!relRes.rawSrc.includes("[object Object]"));

    const absRes = resolveFn({ path: "C:/Users/demo/.user_uploaded/shot.png", kind: "image" }, "C:/repo");
    assert.equal(typeof absRes.thumbSrc, "string");
    assert.ok(absRes.thumbSrc.includes("/api/ui/workspace/file-raw?"));
    assert.ok(!absRes.thumbSrc.includes("[object Object]"));
  }
});

test("Antigravity @[Quote] in ADDITIONAL_METADATA is extracted cleanly without leaking bare @[Quote]", () => {
  const rawContent = [
    "<USER_REQUEST>",
    "@[Quote] 输入太长时候 自动展开",
    "</USER_REQUEST>",
    "<ADDITIONAL_METADATA>",
    "@[Quote] is a [Text Block]:",
    "输入框当前只有 3 行高度，",
    "粘贴长提示词时看不到完整内容。",
    "</ADDITIONAL_METADATA>",
  ].join("\n");

  const extracted = extractQuotesFromTextMetadata(rawContent);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].token, "@[Quote]");
  assert.equal(extracted[0].text, "输入框当前只有 3 行高度，\n粘贴长提示词时看不到完整内容。");

  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: rawContent,
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "收到，已优化自动展开高度。",
    }),
  ];

  const parsed = parseAntigravityEntries((onLine) => lines.forEach(onLine), {
    id: "33333333-3333-4333-8333-333333333333",
    logFile: "/fake/quote-transcript.jsonl",
    mtimeMs: Date.now() - 120_000,
    size: 512,
    needFull: true,
  });

  const userTurn = parsed.timeline.find((t) => t.kind === "user");
  assert.ok(userTurn);
  assert.equal(userTurn.text, "输入太长时候 自动展开");
  assert.ok(!userTurn.text.includes("@[Quote]"), "bare @[Quote] must not leak into user bubble text");
  assert.equal(userTurn.quotes?.length, 1);
  assert.equal(userTurn.quotes[0].text, "输入框当前只有 3 行高度，\n粘贴长提示词时看不到完整内容。");
  assert.ok(!String(parsed.title || "").includes("@[Quote]"), "bare @[Quote] must not leak into session title");
});
