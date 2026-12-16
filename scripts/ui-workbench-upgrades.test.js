import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "/assets/markdown.js") {
      return {
        shortCircuit: true,
        url: new URL("../src/ui/public/markdown.js", import.meta.url).href,
      };
    }
    return nextResolve(specifier, context);
  },
});

import { createAgentHub } from "../src/agents/hub.js";
import {
  combineAntigravityModelAndEffort,
  fetchAgyHubModelConfigsCached,
  getEngineModelCatalog,
  getEngineModelCatalogSync,
  mapAntigravityEnumToSlug,
  mapAntigravitySlugToEnum,
} from "../src/agents/model-catalog.js";
import { spawnAsyncCli } from "../src/agents/providers/cli-runner.js";
import { AgentStore } from "../src/agents/store.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createAuthService } from "../src/core/auth.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createUiRouter } from "../src/ui/api.js";
import {
  getUiCopy,
  localizeCommandOrSkillMeta,
  localizePermDescription,
  localizePlanType,
  localizeQuotaBucketLabel,
  localizeQuotaGroupName,
  localizeQuotaWindowLabel,
  localizeRuntimeStatusText,
  localizeToolMeta,
  normalizeToolLookupId,
  resolveAgentAvailabilityHint,
  resolveTimelineEmptyHint,
  TOOL_I18N_CATALOG,
} from "../src/ui/copy.js";
import { parseAntigravityEntries } from "../src/ui/sessions/antigravity.js";
import { summarizeTitle, toPreviewText } from "../src/ui/sessions/io-cache.js";
import { computeSessionDeltaSignature } from "../src/ui/session-stream.js";
import { stripTimelineStepPayloads } from "../src/ui/step-details.js";
import { normalizeToolStep } from "../src/ui/tool-normalizer.js";
import { foldTimelineItems } from "../src/ui/turn-folding.js";
import {
  enqueueToastItem,
  markToastLeaving,
  MAX_TOAST_COUNT,
  removeToastItem,
  resolveToastDuration,
} from "../src/ui/public/toast-queue.js";

const {
  formatAskReplyText,
  isProcessGroupOpen,
  renderPendingAskCardMarkup,
  renderProcessGroupMarkup,
  renderTimelineRunningBarMarkup,
  renderToolStepMarkup,
  resolveRunningPhaseInfo,
} = await import("../src/ui/public/turn-timeline.js");

test("turn-folding and isProcessGroupOpen stay open while running or before final reply settles, and preserve manual toggles", () => {
  const runningItems = [
    { kind: "user", text: "Check logs", time: "2026-12-11T10:00:00Z" },
    { kind: "thinking", text: "Checking...", time: "2026-12-11T10:00:01Z" },
    { kind: "tool", name: "read_file", arguments: { path: "src/server.js" }, output: "ok", time: "2026-12-11T10:00:02Z" },
    { kind: "assistant", text: "Partial streaming final reply...", isStageReply: false, time: "2026-12-11T10:00:03Z" },
  ];

  // 1. Running with no final reply -> active & open
  const runningNoReply = foldTimelineItems(runningItems.slice(0, 3), { sessionStatus: "running" });
  const pgRunning = runningNoReply[1];
  assert.equal(pgRunning.active, true);
  assert.equal(pgRunning.settled, false);
  assert.equal(isProcessGroupOpen("s1:pg:s2", pgRunning, new Map()), true);

  // 2. Running even after streaming final reply begins -> MUST still stay open!
  const runningStreaming = foldTimelineItems(runningItems, { sessionStatus: "running" });
  const pgStreaming = runningStreaming[1];
  assert.equal(pgStreaming.active, true);
  assert.equal(pgStreaming.hasFinalOutput, true);
  assert.equal(pgStreaming.settled, false);
  assert.equal(isProcessGroupOpen("s1:pg:s2", pgStreaming, new Map()), true);

  // 3. Ready/idle without final reply and no next user turn -> stays open!
  const readyNoReply = foldTimelineItems(runningItems.slice(0, 3), { sessionStatus: "ready" });
  assert.equal(readyNoReply[1].settled, false);
  assert.equal(isProcessGroupOpen("s1:pg:s2", readyNoReply[1], new Map()), true);

  // 4. Settled after final reply landed and not running -> auto-collapses!
  const settledFinal = foldTimelineItems(runningItems, { sessionStatus: "ready" });
  const pgSettled = settledFinal[1];
  assert.equal(pgSettled.active, false);
  assert.equal(pgSettled.settled, true);
  assert.equal(isProcessGroupOpen("s1:pg:s2", pgSettled, new Map()), false);

  // 5. Earlier turn without final reply settles once next user turn starts -> auto-collapses!
  const twoTurns = [
    ...runningItems.slice(0, 3),
    { kind: "user", text: "Next question", time: "2026-12-11T10:01:00Z" },
    { kind: "thinking", text: "Next think", time: "2026-12-11T10:01:01Z" },
  ];
  const foldedTwo = foldTimelineItems(twoTurns, { sessionStatus: "running" });
  assert.equal(foldedTwo[1].settled, true);
  assert.equal(isProcessGroupOpen("s1:pg:s2", foldedTwo[1], new Map()), false);
  assert.equal(foldedTwo[3].settled, false);
  assert.equal(isProcessGroupOpen("s1:pg:s4", foldedTwo[3], new Map()), true);

  // 6. Manual user toggle persists across running -> settled & SSE refreshes
  const toggles = new Map();
  toggles.set("s1:pg:s2", { open: false, updatedAt: Date.now() });
  assert.equal(isProcessGroupOpen("s1:pg:s2", pgRunning, toggles), false);
  toggles.set("s1:pg:s2", { open: true, updatedAt: Date.now() });
  assert.equal(isProcessGroupOpen("s1:pg:s2", pgSettled, toggles), true);
});

test("antigravity parser preserves SYSTEM_MESSAGE sender=system follow-ups, hides Created At tool leaks, and cleans tool path quotes", () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-11T03:17:54Z",
      content: "<USER_REQUEST>\n**Check** bol-workbench issue\n</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-11T03:17:55Z",
      content: "### 1. Investigation\n\n* First point\n* Second point\n" + "Detail line\n".repeat(30),
      tool_calls: [
        {
          id: "tc_read_1",
          name: "read_file",
          args: {
            Path: "\"c:\\\\Users\\\\quietphoenix\\\\Documents\\\\KeywordPoolCard.vue\"",
            StartLine: 420,
            EndLine: 514,
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      created_at: "2026-12-11T03:18:06Z",
      content: "Created At: 2026-12-11T11:18:06+08:00\nCompleted At: 2026-12-11T11:18:07+08:00\nShowing lines...",
    }),
    JSON.stringify({
      step_index: 3,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-11T03:18:20Z",
      content:
        "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T03:18:20Z sender=c6ce/task-21 priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({
      step_index: 4,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-11T03:29:03Z",
      content:
        "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T03:29:03Z sender=system priority=MESSAGE_PRIORITY_HIGH content=设置里引入代理选择\n</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-11T03:29:10Z",
      content: "Done configuring proxy.",
    }),
  ];

  const parsed = parseAntigravityEntries(
    (onLine) => {
      for (const l of lines) onLine(l);
      return { mtimeMs: Date.now() - 120_000, size: 1000 };
    },
    {
      id: "c6ce21e0-4891-4892-8499-49d9a39073da",
      logFile: "/tmp/transcript.jsonl",
      mtimeMs: Date.now() - 120_000,
      size: 1000,
      needFull: true,
    }
  );

  assert.ok(!parsed.title.includes("**"), "Title must strip markdown bold asterisks");
  assert.ok(!parsed.preview.includes("Created At:"), "Preview must not leak GENERIC tool Created At metadata");

  const userMessages = parsed.timeline.filter((item) => item.kind === "user");
  assert.equal(userMessages.length, 2, "Both initial USER_INPUT and SYSTEM_MESSAGE(sender=system) follow-up must appear");
  assert.equal(userMessages[1].text, "设置里引入代理选择");

  const pg = parsed.timeline.find((item) => item.kind === "process_group");
  assert.ok(pg);
  const readStep = pg.steps.find((s) => s.stepKind === "tool");
  assert.equal(readStep.target, "KeywordPoolCard.vue:420-514");
  assert.equal(readStep.openFilePath, "c:\\Users\\quietphoenix\\Documents\\KeywordPoolCard.vue");

  // Stage commentary preview preserves newlines for markdown rendering instead of flattening ### / *
  const { timeline: slim } = stripTimelineStepPayloads(parsed.timeline);
  const slimPg = slim.find((item) => item.kind === "process_group");
  const commentary = slimPg.steps.find((s) => s.stepKind === "commentary");
  assert.ok(commentary.preview.includes("\n"), "Commentary preview must preserve newlines for real Markdown rendering");

  // Direct tool-normalizer quote stripping check
  const quotedStep = normalizeToolStep({
    name: "view_file",
    arguments: { AbsolutePath: "\"C:\\\\repo\\\\src\\\\SettingsView.vue\"", StartLine: 220, EndLine: 450 },
  });
  assert.equal(quotedStep.target, "SettingsView.vue:220-450");
  assert.equal(quotedStep.openFilePath, "C:\\repo\\src\\SettingsView.vue");

  assert.equal(summarizeTitle("### **Heading** title"), "Heading title");
  assert.equal(toPreviewText("**Bold** `code` line"), "Bold code line");
});

test("toast-queue caps at 3 items, evicts oldest, supports leaving/remove, and enforces 2.8s/4.5s durations", () => {
  assert.equal(MAX_TOAST_COUNT, 3);
  assert.equal(resolveToastDuration(false), 2800);
  assert.equal(resolveToastDuration(true), 4500);

  let q = [];
  let evicted = [];
  for (let i = 1; i <= 5; i += 1) {
    const res = enqueueToastItem(q, { id: `t${i}`, message: `msg ${i}`, isError: i === 5, leaving: false });
    q = res.queue;
    evicted.push(...res.evictedIds);
  }
  assert.deepEqual(
    q.map((x) => x.id),
    ["t3", "t4", "t5"]
  );
  assert.deepEqual(evicted, ["t1", "t2"]);

  const left = markToastLeaving(q, "t4");
  assert.equal(left.changed, true);
  assert.equal(left.queue.find((x) => x.id === "t4").leaving, true);
  const removed = removeToastItem(left.queue, "t4");
  assert.deepEqual(
    removed.map((x) => x.id),
    ["t3", "t5"]
  );
});

test("SSE /api/ui/stream?sessionId=... emits deduplicated session_delta on file append and forwards CLI stdout chunks", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-stream-test-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const sid = "019f3333-4444-7555-8666-777777777777";
  const sessionKey = `codex:${sid}`;
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "11");
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const rolloutPath = path.join(codexDir, `rollout-2026-12-11T10-00-00-${sid}.jsonl`);
  writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: repo } }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-11T10:00:00.000Z",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Stream test" }] },
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Verify cli-runner real-time stdout chunk forwarding to AgentStore
  const chunkStore = new AgentStore(path.join(tmpRoot, "chunk-store"));
  const observedChunks = [];
  chunkStore.onOutputChunk((ev) => observedChunks.push(ev));
  const task = chunkStore.createTask({ engine: "codex", sessionId: "cli-stream-1", prompt: "hi", cwd: repo });
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: [
        "-e",
        "console.log(JSON.stringify({text:'First'})); setTimeout(() => { console.log(JSON.stringify({text:'First Second'})); }, 40);",
      ],
      cwd: repo,
      taskId: task.taskId,
      store: chunkStore,
      parseLine: (line, st) => {
        try {
          const obj = JSON.parse(line);
          if (obj.text) st.finalMessage = obj.text;
        } catch {}
      },
      onDone: resolve,
    });
  });
  assert.ok(observedChunks.length >= 2, "Expected real-time intermediate stdout chunks before process close");
  assert.equal(chunkStore.readTaskOutput(task.taskId).text, "First Second");

  // Verify /api/ui/stream?sessionId=... session_delta & dedup
  const config = createRuntimeConfig({
    cwd: repo,
    env: { SECRET_KEY: "stream-secret-123", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: repo },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map(),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));

  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`${origin}/api/ui/stream?sessionId=${encodeURIComponent(sessionKey)}`, {
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);

  const events = [];
  const reader = sseRes.body.getReader();
  const pump = (async () => {
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split("\n\n");
        buf = parts.pop() || "";
        for (const block of parts) {
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (line) {
            try {
              events.push(JSON.parse(line.slice(6)));
            } catch {}
          }
        }
      }
    } catch {}
  })();

  // Wait for connected event
  for (let i = 0; i < 30 && !events.some((e) => e.type === "connected"); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(events.some((e) => e.type === "connected" && e.sessionId === sessionKey));

  // Append assistant message to rollout jsonl and expect low-latency session_delta
  appendFileSync(
    rolloutPath,
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-11T10:00:02.000Z",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Streaming delta hello" }] },
    }) + "\n",
    "utf8"
  );

  let deltaEv = null;
  for (let i = 0; i < 40; i += 1) {
    deltaEv = events.find((e) => e.type === "session_delta" && e.tailItems?.some((it) => /Streaming delta hello/.test(it.text || "")));
    if (deltaEv) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(deltaEv, "Should receive session_delta promptly after JSONL file append");

  // Wait another 400ms with no changes -> verify NO duplicate session_delta is sent
  const deltaCountBefore = events.filter((e) => e.type === "session_delta").length;
  await new Promise((r) => setTimeout(r, 450));
  const deltaCountAfter = events.filter((e) => e.type === "session_delta").length;
  assert.equal(deltaCountAfter, deltaCountBefore, "Identical state must be deduplicated");

  // Signature helper check
  const sig1 = computeSessionDeltaSignature({ id: sessionKey, status: "running", version: "1", timeline: deltaEv.tailItems });
  const sig2 = computeSessionDeltaSignature({ id: sessionKey, status: "running", version: "1", timeline: deltaEv.tailItems });
  assert.equal(sig1, sig2);

  sseAbort.abort();
  await pump;
});

test("trilingual runtime waiting/empty-state localization prevents English leaks in zh/ja UI", () => {
  for (const loc of ["zh", "en", "ja"]) {
    const copy = getUiCopy(loc);
    assert.ok(copy.session.waitingNewTurn.includes("{engine}"));
    assert.ok(copy.session.waitingUserInput);
    assert.ok(copy.session.emptyTimelineHint);
    assert.ok(copy.session.activeTasksHint.includes("{count}"));
  }

  assert.equal(
    localizeRuntimeStatusText("Waiting for Antigravity session to start new turn", {
      locale: "zh",
      engine: "antigravity",
    }),
    "正在等待 Antigravity 开启新轮次…"
  );
  assert.equal(
    localizeRuntimeStatusText("Waiting for Antigravity session to start new turn", {
      locale: "en",
      engine: "antigravity",
    }),
    "Waiting for Antigravity to start new turn…"
  );
  assert.equal(
    localizeRuntimeStatusText("Waiting for Antigravity session to start new turn", {
      locale: "ja",
      engine: "antigravity",
    }),
    "Antigravity の新しいターンの開始を待機中…"
  );

  assert.equal(
    localizeRuntimeStatusText("Waiting for user input via ask_question.", { locale: "zh" }),
    "正在等待输入或确认…"
  );
  assert.equal(
    localizeRuntimeStatusText("DSH waiting for approval or user answer", { locale: "zh", engine: "dsh" }),
    "正在等待 DSH 审批或输入…"
  );
  assert.equal(
    localizeRuntimeStatusText("Codex CLI task started", { locale: "zh", engine: "codex" }),
    "Codex 任务已启动…"
  );
  assert.equal(
    localizeRuntimeStatusText("Antigravity agy CLI is running", { locale: "ja", engine: "antigravity" }),
    "Antigravity を実行中…"
  );
  assert.equal(
    localizeRuntimeStatusText("Queued message to Codex thread", { locale: "zh", engine: "codex" }),
    "已排队发送给 Codex…"
  );
  assert.equal(
    localizeRuntimeStatusText("Delivered to active OpenCode server session", { locale: "zh", engine: "opencode" }),
    "已投递至 OpenCode 会话"
  );
  assert.equal(
    localizeRuntimeStatusText("ACP session active (protocol v1)", { locale: "zh" }),
    "ACP 会话已连接"
  );
  // Real user/assistant preview text passes through unmodified
  assert.equal(
    localizeRuntimeStatusText("Please refactor the topbar layout", { locale: "zh", engine: "codex" }),
    "Please refactor the topbar layout"
  );

  assert.equal(
    resolveTimelineEmptyHint(
      { engine: "antigravity", status: "running", preview: "Waiting for Antigravity session to start new turn" },
      { locale: "zh" }
    ),
    "正在等待 Antigravity 开启新轮次…"
  );
  assert.equal(
    resolveTimelineEmptyHint({ engine: "codex", status: "running", preview: "" }, { locale: "zh" }),
    "正在等待 Codex 开启新轮次…"
  );
  assert.equal(
    resolveTimelineEmptyHint({ engine: "dsh", status: "waiting", preview: "" }, { locale: "zh" }),
    "正在等待输入或确认…"
  );
  assert.equal(
    resolveTimelineEmptyHint({ engine: "codex", status: "ready", preview: "" }, { locale: "zh" }),
    "已就绪"
  );
});

test("frontend Remote Chat URL helpers include deviceId, keep topbar clean, and parse legacy/canonical routes", () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "app.js"), "utf8");
  const cssSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "styles.css"), "utf8");

  assert.equal(appSrc.includes("device-id-badge"), false);
  assert.equal(appSrc.includes("copy-device-id"), false);
  assert.equal(cssSrc.includes(".device-id-badge"), false);
  assert.match(appSrc, /resolveTimelineEmptyHint\(/);
  assert.match(appSrc, /localizeRuntimeStatusText\(/);

  // Extract pure routing helpers from app.js to execute real parse/build assertions
  const fnMatch = appSrc.match(/function buildChatBasePath\(\)[\s\S]*?function syncSessionUrl/);
  assert.ok(fnMatch, "Expected routing helpers in app.js");
  const helperCode = fnMatch[0].replace(/function syncSessionUrl$/, "");
  const loadHelpers = new Function(
    "state",
    "window",
    `${helperCode}; return { buildChatBasePath, canonicalizeChatBaseUrl, parseRouteFromPathname, buildSessionUrl };`
  );
  const replaced = [];
  const mockWin = {
    location: { pathname: "/remote/chat", search: "?foo=1" },
    history: {
      state: null,
      replaceState(st, title, url) {
        replaced.push({ st, title, url });
        mockWin.location.pathname = String(url).split("?")[0];
      },
    },
  };
  const h = loadHelpers({ deviceId: "win_e3a6qc3wfdi3" }, mockWin);
  assert.equal(h.buildChatBasePath(), "/remote/chat/win_e3a6qc3wfdi3");
  assert.equal(
    h.buildSessionUrl({ id: "antigravity:2cc38b4a", engine: "antigravity", sessionId: "2cc38b4a" }),
    "/remote/chat/win_e3a6qc3wfdi3/antigravity/session/2cc38b4a"
  );
  assert.deepEqual(h.parseRouteFromPathname("/remote/chat/win_e3a6qc3wfdi3"), null);
  assert.deepEqual(h.parseRouteFromPathname("/remote/chat/win_e3a6qc3wfdi3/antigravity/session/2cc38b4a"), {
    deviceId: "win_e3a6qc3wfdi3",
    engine: "antigravity",
    sessionId: "2cc38b4a",
  });
  assert.deepEqual(h.parseRouteFromPathname("/remote/chat/antigravity/session/2cc38b4a"), {
    engine: "antigravity",
    sessionId: "2cc38b4a",
  });
  assert.equal(h.parseRouteFromPathname("/ui/codex/session/abc-1"), null);
  assert.deepEqual(h.parseRouteFromPathname("/remote/chat/codex/sessionabc-1"), {
    engine: "codex",
    sessionId: "abc-1",
  });

  h.canonicalizeChatBaseUrl();
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].url, "/remote/chat/win_e3a6qc3wfdi3?foo=1");
});

test("resolveRunningPhaseInfo infers accurate DSH-style phase labels across tool, thinking, generating, and waiting states", () => {
  const zhCopy = getUiCopy("zh");
  const enCopy = getUiCopy("en");
  const jaCopy = getUiCopy("ja");

  for (const c of [zhCopy, enCopy, jaCopy]) {
    assert.ok(c.session.runningWaiting);
    assert.ok(c.session.runningThinking);
    assert.ok(c.session.runningGenerating);
    assert.ok(c.session.runningCommand);
    assert.ok(c.session.runningRead);
    assert.ok(c.session.runningEdit);
    assert.ok(c.session.runningSearch);
    assert.ok(c.session.runningTool);
    assert.ok(c.session.runningSteerHint);
    assert.ok(c.session.runningQueueHint);
  }

  // Non-running returns null
  assert.equal(resolveRunningPhaseInfo({ status: "ready", timeline: [] }, { UI_COPY: zhCopy }), null);

  // Empty timeline or trailing user message -> waiting
  assert.equal(
    resolveRunningPhaseInfo({ status: "running", timeline: [] }, { UI_COPY: zhCopy })?.phase,
    "waiting"
  );
  assert.equal(
    resolveRunningPhaseInfo({ status: "running", timeline: [] }, { UI_COPY: zhCopy })?.label,
    "等待响应中…"
  );
  assert.equal(
    resolveRunningPhaseInfo(
      { status: "running", timeline: [{ kind: "user", text: "hi" }] },
      { UI_COPY: zhCopy }
    )?.label,
    "等待响应中…"
  );

  // Assistant formal reply -> generating
  assert.equal(
    resolveRunningPhaseInfo(
      { status: "running", timeline: [{ kind: "assistant", text: "Working on it", isStageReply: false }] },
      { UI_COPY: zhCopy }
    )?.label,
    "生成中…"
  );

  // Thinking step -> thinking
  assert.equal(
    resolveRunningPhaseInfo(
      {
        status: "running",
        timeline: [{ kind: "process_group", steps: [{ stepKind: "thinking", text: "hmm" }] }],
      },
      { UI_COPY: zhCopy }
    )?.label,
    "思考中…"
  );

  // Command / Read / Edit / Search / Other tools
  const makeToolDetail = (step) => ({
    status: "running",
    timeline: [{ kind: "process_group", steps: [{ stepKind: "tool", ...step }] }],
  });

  const cmdInfo = resolveRunningPhaseInfo(
    makeToolDetail({ variant: "bash", name: "run_command" }),
    { UI_COPY: zhCopy }
  );
  assert.equal(cmdInfo.phase, "command");
  assert.equal(cmdInfo.label, "执行命令中…");
  assert.equal(cmdInfo.toolName, "run_command");

  const readInfo = resolveRunningPhaseInfo(
    makeToolDetail({ variant: "read", name: "read_file" }),
    { UI_COPY: zhCopy }
  );
  assert.equal(readInfo.phase, "read");
  assert.equal(readInfo.label, "读取文件中…");

  const editInfo = resolveRunningPhaseInfo(
    makeToolDetail({ variant: "edit", name: "apply_patch" }),
    { UI_COPY: zhCopy }
  );
  assert.equal(editInfo.phase, "edit");
  assert.equal(editInfo.label, "编辑文件中…");

  const searchInfo = resolveRunningPhaseInfo(
    makeToolDetail({ variant: "search", name: "grep_search" }),
    { UI_COPY: zhCopy }
  );
  assert.equal(searchInfo.phase, "search");
  assert.equal(searchInfo.label, "搜索代码中…");

  const otherInfo = resolveRunningPhaseInfo(
    makeToolDetail({ variant: "web", name: "web_search" }),
    { UI_COPY: zhCopy }
  );
  assert.equal(otherInfo.phase, "tool");
  assert.equal(otherInfo.label, "调用工具中…");
  assert.equal(otherInfo.toolName, "web_search");

  // Markup rendering includes .timeline-running-bar and breathing dot
  const barHtml = renderTimelineRunningBarMarkup(
    makeToolDetail({ variant: "bash", name: "powershell" }),
    { UI_COPY: zhCopy }
  );
  assert.match(barHtml, /class="timeline-running-bar"/);
  assert.match(barHtml, /timeline-running-dot/);
  assert.match(barHtml, /执行命令中…/);
  assert.match(barHtml, /powershell/);
  assert.equal(renderTimelineRunningBarMarkup({ status: "ready", timeline: [] }, { UI_COPY: zhCopy }), "");
});

test("UI contract: single-slot mutually-exclusive stop/send button switches on draft/attachments", () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "app.js"), "utf8");
  const cssSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "styles.css"), "utf8");

  assert.equal(
    appSrc.includes("if (isStoppable && detail?.canStop && !hasPayload)"),
    true,
    "Single-slot stop button must activate when running/waiting, stoppable, and composer has no payload"
  );
  assert.match(cssSrc, /\.timeline-running-bar\s*\{/);
  assert.match(cssSrc, /\.composer-send-btn\.is-stop\s*\{/);
  assert.match(cssSrc, /\.composer-mode-hint\s*\{/);

  const fnMatch = appSrc.match(
    /function resolveComposerPlaceholder\(detail\)[\s\S]*?function patchComposerSendButton/
  );
  assert.ok(fnMatch, "Expected composer action helpers in app.js");
  const helperCode = fnMatch[0].replace(/function patchComposerSendButton$/, "");
  const loadComposerHelpers = new Function(
    "state",
    "UI_COPY",
    "ICONS",
    "esc",
    "hasComposerPayload",
    `${helperCode}; return { resolveComposerPlaceholder, renderQueueBannerMarkup, renderComposerModeHintMarkup, renderComposerStopButtonMarkup, renderComposerSendButtonMarkup, renderComposerActionButtonsMarkup };`
  );

  const zhCopy = getUiCopy("zh");
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const state = {
    stopping: false,
    sending: false,
    draftBySession: new Map(),
    attachmentsBySession: new Map(),
    pastedSnippetsBySession: new Map(),
    selectedSkillsBySession: new Map(),
    selectedCapabilitiesBySession: new Map(),
  };
  const hasComposerPayload = (sid) => {
    if (!sid) return false;
    const draft = String(state.draftBySession.get(sid) || "").trim();
    const atts = state.attachmentsBySession.get(sid) || [];
    const snips = state.pastedSnippetsBySession.get(sid) || [];
    const skills = state.selectedSkillsBySession.get(sid) || [];
    const caps = state.selectedCapabilitiesBySession.get(sid) || [];
    return Boolean(draft || atts.length > 0 || snips.length > 0 || skills.length > 0 || caps.length > 0);
  };
  const h = loadComposerHelpers(
    state,
    zhCopy,
    { stop: "<svg>stop</svg>", loader: "<svg>load</svg>", arrowUp: "<svg>up</svg>" },
    esc,
    hasComposerPayload
  );

  // 1. Running session with empty composer shows ONLY red stop button in single slot
  const agDetail = { id: "antigravity:1", engine: "antigravity", status: "running", canStop: true, canReply: true };
  const agEmptyActions = h.renderComposerActionButtonsMarkup(agDetail);
  assert.match(agEmptyActions, /data-action="stop-session"/);
  assert.match(agEmptyActions, /class="btn btn-icon composer-send-btn is-stop"/);
  assert.doesNotMatch(agEmptyActions, /type="submit"/);
  assert.match(h.renderComposerModeHintMarkup(agDetail), /运行中 · 发送将实时追加引导/);

  // 2. Typing draft switches single slot back to send button
  state.draftBySession.set("antigravity:1", "Please check this");
  const agWithDraft = h.renderComposerActionButtonsMarkup(agDetail);
  assert.match(agWithDraft, /type="submit"[^>]*composer-send-btn/);
  assert.doesNotMatch(agWithDraft, /data-action="stop-session"/);

  // 3. Running CLI session (e.g. codex/dsh): empty -> red stop; with attachment -> gold queue send
  const codexDetail = {
    id: "codex:1",
    engine: "codex",
    status: "running",
    canStop: true,
    canReply: true,
    queuedItems: [{ prompt: "First queued prompt" }, { prompt: "Second queued prompt" }],
  };
  const codexEmpty = h.renderComposerActionButtonsMarkup(codexDetail);
  assert.match(codexEmpty, /data-action="stop-session"/);
  assert.doesNotMatch(codexEmpty, /type="submit"/);

  state.attachmentsBySession.set("codex:1", [{ localId: "a1", name: "spec.md" }]);
  const codexWithAtt = h.renderComposerActionButtonsMarkup(codexDetail);
  assert.match(codexWithAtt, /composer-send-btn is-queue/);
  assert.doesNotMatch(codexWithAtt, /data-action="stop-session"/);
  assert.match(h.renderComposerModeHintMarkup(codexDetail), /运行中 · 发送将排队等待本轮结束/);
  const queueHtml = h.renderQueueBannerMarkup(codexDetail);
  assert.match(queueHtml, /已排队 · 2/);
  assert.match(queueHtml, /First queued prompt/);
  assert.match(queueHtml, /data-action="clear-queue"/);

  // 4. Ready session hides emergency stop button and mode hint, shows send button
  const readyDetail = { id: "codex:1", engine: "codex", status: "ready", canStop: false, canReply: true };
  assert.match(h.renderComposerActionButtonsMarkup(readyDetail), /type="submit"/);

  // 5. Waiting Antigravity session with canStop=true shows stop when empty and send when drafted
  const waitingDetail = { id: "antigravity:wait1", engine: "antigravity", status: "waiting", canStop: true, canReply: true };
  assert.match(h.renderComposerActionButtonsMarkup(waitingDetail), /data-action="stop-session"/);
  state.draftBySession.set("antigravity:wait1", "Confirmed option A");
  assert.match(h.renderComposerActionButtonsMarkup(waitingDetail), /type="submit"[^>]*composer-send-btn/);
  assert.equal(h.renderComposerStopButtonMarkup(readyDetail), "");
  assert.equal(h.renderComposerModeHintMarkup(readyDetail), "");
  assert.match(h.renderComposerActionButtonsMarkup(readyDetail), /type="submit"[^>]*composer-send-btn/);
});

test("UI contract: ring popover quota mapping and loading/unavailable hints avoid bare dash", () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "app.js"), "utf8");
  const fracMatch = appSrc.match(/function resolveQuotaBucketFraction\(b\)[\s\S]*?\r?\n\}\r?\n/);
  const quotaMatch = appSrc.match(/function findSurfacedQuotaProvider\(item\)[\s\S]*?function renderComposerRingWrapMarkup/);
  assert.ok(fracMatch && quotaMatch, "Expected quota summary and ring popover helpers in app.js");
  const quotaCode = `${fracMatch[0]}\n${quotaMatch[0].replace(/function renderComposerRingWrapMarkup$/, "")}`;
  const zhCopy = getUiCopy("zh");
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const state = { quotaData: null, quotaLoading: true, ringPopoverOpen: true };
  const loadQuotaHelpers = new Function(
    "state",
    "UI_COPY",
    "wbCopy",
    "esc",
    "formatTokensCompact",
    "formatQuotaResetDisplay",
    "engineLabel",
    "localizeQuotaBucketLabel",
    `${quotaCode}; return { resolveQuotaBucketFraction, resolveEngineQuotaSummary, renderRingPopoverMarkup };`
  );
  const h = loadQuotaHelpers(
    state,
    zhCopy,
    () => zhCopy.workbench || {},
    esc,
    (n) => `${n}`,
    (r) => (r ? "2h" : ""),
    (eng) => eng === "antigravity" ? "Antigravity" : eng,
    localizeQuotaBucketLabel
  );

  // 1. Loading before quotaData arrives shows loading text, never bare "-"
  const agDetail = { id: "antigravity:1", engine: "antigravity", status: "ready" };
  const loadingPop = h.renderRingPopoverMarkup(agDetail);
  assert.match(loadingPop, /加载中/);
  assert.doesNotMatch(loadingPop, /<div class="ring-pop-status">—<\/div>/);

  // 2. Unavailable / empty groups shows concise actionable hint, never bare "-"
  state.quotaLoading = false;
  state.quotaData = { engines: [{ engine: "antigravity", quotaStatus: "unavailable", groups: [] }] };
  const unavailPop = h.renderRingPopoverMarkup(agDetail);
  assert.match(unavailPop, /暂无可用额度数据/);
  assert.doesNotMatch(unavailPop, /<div class="ring-pop-status">—<\/div>/);

  // 3. Populated Antigravity groups render localized group + window + remaining percent + reset display
  state.quotaData = {
    engines: [
      {
        engine: "antigravity",
        quotaStatus: "ok",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingPercent: 32.2, resetAt: "2026-12-14T01:22:04Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingPercent: 98.7, resetAt: "2026-12-11T10:21:13Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 }],
          },
        ],
      },
    ],
  };
  const okPop = h.renderRingPopoverMarkup(agDetail);
  assert.match(okPop, /Gemini · 每周/);
  assert.match(okPop, /32% 剩余/);
  assert.match(okPop, /Gemini · 5小时/);
  assert.match(okPop, /99% 剩余/);
  assert.match(okPop, /Claude \/ GPT · 每周/);
  assert.match(okPop, /100% 剩余/);
});

test("Antigravity M535 default model mapping, tier ordering, and dropdown default label display", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ag-model-test-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const agDir = path.join(tmpRoot, ".gemini", "antigravity");
  mkdirSync(agDir, { recursive: true });
  writeFileSync(path.join(agDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M535\n", "utf8");

  // Cold sync catalog maps M535 -> gemini-4-neon-xhigh (effort xhigh), not empty or low tier
  const syncCat = getEngineModelCatalogSync({
    homeDir: tmpRoot,
    probes: [{ engine: "antigravity", hasAgyCli: true, acpSupported: true }],
  });
  assert.equal(syncCat.antigravity.defaultModel, "gemini-4-neon-xhigh");
  assert.equal(syncCat.antigravity.defaultEffort, "xhigh");
  assert.equal(syncCat.antigravity.models[0]?.label, "Gemini 4 Neon (XHigh)");

  const fakeAgy = path.join(tmpRoot, "agy-fake");
  const asyncCat = await getEngineModelCatalog({
    homeDir: tmpRoot,
    probes: [{ engine: "antigravity", hasAgyCli: true, acpSupported: true }],
    findAgyBin: () => fakeAgy,
    execFileFn: async () => ({
      stdout: [
        "gemini-4-neon-low\tGemini 4 Neon (Low)",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
      ].join("\n"),
      stderr: "",
    }),
    force: true,
  });
  assert.equal(asyncCat.antigravity.defaultModel, "gemini-4-neon-xhigh");
  assert.equal(asyncCat.antigravity.defaultEffort, "xhigh");
  assert.deepEqual(
    asyncCat.antigravity.models.map((m) => m.id),
    ["gemini-4-neon-xhigh", "gemini-4-neon-high", "gemini-4-neon-low"]
  );

  // Frontend dropdown renders "默认模型 · <real model>" and marks default badge on matching option
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "app.js"), "utf8");
  const modelMatch = appSrc.match(/function resolveEngineCatalog\([\s\S]*?function getEngineQuickCapabilities/);
  const comboMatch = appSrc.match(/function renderComboListMarkup\(kind\)[\s\S]*?if \(kind === "create-effort"\)/);
  assert.ok(modelMatch && comboMatch, "Expected model helpers and combo renderer in app.js");
  const zhCopy = getUiCopy("zh");
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const state = {
    comboQuery: "",
    modelByEngine: {},
    effortByEngine: {},
    modelsByEngine: { antigravity: asyncCat.antigravity },
    activeDetail: { id: "antigravity:1", engine: "antigravity" },
    createEngine: "antigravity",
    createModel: "",
  };
  const combinedCode = `
    ${modelMatch[0].replace(/function getEngineQuickCapabilities$/, "")}
    ${comboMatch[0].replace(/if \(kind === "create-effort"\)$/, "return ''; }")}
  `;
  const loadModelUi = new Function(
    "state",
    "UI_COPY",
    "ICONS",
    "wbCopy",
    "esc",
    "writeJsonStorage",
    "MODEL_PREFS_KEY",
    "EFFORT_PREFS_KEY",
    "getSavedModelPref",
    "getSavedEffortPref",
    "getEngineFilterItems",
    "isAllEnginesSelected",
    "isAllProjectsSelected",
    "shortPath",
    "getCreateProjectOptions",
    `${combinedCode}; return { prettifyModelId, modelDisplayLabel, resolveComposerModelState, renderComboListMarkup };`
  );
  const mUi = loadModelUi(
    state,
    zhCopy,
    { check: "V" },
    () => zhCopy.workbench || {},
    esc,
    () => {},
    "m",
    "e",
    (eng) => state.modelByEngine[eng] || "",
    (eng) => state.effortByEngine[eng] || "",
    () => [],
    () => true,
    () => true,
    (p) => p,
    () => []
  );

  assert.equal(mUi.prettifyModelId("MODEL_PLACEHOLDER_M535"), "Gemini 4 Neon (XHigh)");
  const ms = mUi.resolveComposerModelState(state.activeDetail);
  assert.equal(ms.activeModelLabel, "Gemini 4 Neon (XHigh)");
  assert.equal(ms.effectiveEffort, "xhigh");
  assert.equal(ms.triggerText, "Gemini 4 Neon (XHigh)");

  const comboHtml = mUi.renderComboListMarkup("composer-model");
  assert.match(comboHtml, /默认模型 · Gemini 4 Neon \(XHigh\)/);
  assert.match(comboHtml, /<span class="combo-item-badge">默认<\/span>/);
});

test("Antigravity per-family effort filtering excludes unsupported none/max across cold sync, full catalog, tiered transcript IDs, and orchestrator", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ag-efforts-test-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const agDir = path.join(tmpRoot, ".gemini", "antigravity");
  mkdirSync(agDir, { recursive: true });
  writeFileSync(path.join(agDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M535\n", "utf8");

  // 1. Cold sync fallback for M535 attaches real family efforts and omits none/max
  const coldNeon = getEngineModelCatalogSync({
    homeDir: tmpRoot,
    probes: [{ engine: "antigravity", hasAgyCli: true, acpSupported: true }],
  });
  assert.equal(coldNeon.antigravity.modelsIncomplete, true);
  assert.deepEqual(coldNeon.antigravity.models[0]?.efforts, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(coldNeon.antigravity.efforts, ["low", "medium", "high", "xhigh"]);

  // Cold sync for Carbon (M427) -> 3 tiers only; Orchestrator (M537) -> 0 tiers
  writeFileSync(path.join(agDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M427\n", "utf8");
  const coldCarbon = getEngineModelCatalogSync({
    homeDir: tmpRoot,
    probes: [{ engine: "antigravity", hasAgyCli: true, acpSupported: true }],
  });
  assert.deepEqual(coldCarbon.antigravity.models[0]?.efforts, ["low", "medium", "high"]);
  assert.deepEqual(coldCarbon.antigravity.efforts, ["low", "medium", "high"]);

  writeFileSync(path.join(agDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M537\n", "utf8");
  const coldOrch = getEngineModelCatalogSync({
    homeDir: tmpRoot,
    probes: [{ engine: "antigravity", hasAgyCli: true, acpSupported: true }],
  });
  assert.deepEqual(coldOrch.antigravity.models[0]?.efforts, []);
  assert.deepEqual(coldOrch.antigravity.efforts, []);

  // 2. Full agy models catalog populates per-family efforts and excludes none/max at engine level
  writeFileSync(path.join(agDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M535\n", "utf8");
  const fakeAgy = path.join(tmpRoot, "agy-fake-full");
  const fullCat = await getEngineModelCatalog({
    homeDir: tmpRoot,
    probes: [{ engine: "antigravity", hasAgyCli: true, acpSupported: true }],
    findAgyBin: () => fakeAgy,
    execFileFn: async () => ({
      stdout: [
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
        "gemini-4-neon-low\tGemini 4 Neon (Low)",
        "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
        "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
        "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
        "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
        "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
        "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
        "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
        "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      ].join("\n"),
      stderr: "",
    }),
    force: true,
  });

  const agFull = fullCat.antigravity;
  assert.equal(agFull.modelsIncomplete, false);
  assert.deepEqual(agFull.efforts, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(agFull.models.find((m) => m.id === "gemini-4-neon-xhigh")?.efforts, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(agFull.models.find((m) => m.id === "gemini-4-carbon-high")?.efforts, ["low", "medium", "high"]);
  assert.deepEqual(agFull.models.find((m) => m.id === "claude-opus-5-5-high")?.efforts, ["low", "medium", "high"]);
  assert.deepEqual(agFull.models.find((m) => m.id === "gemini-pro-orchestrator-neon")?.efforts, []);

  // 3. Frontend effort resolver + segmented renderer
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "app.js"), "utf8");
  assert.match(appSrc, /Boolean\(agCat\.modelsIncomplete\)/, "Bootstrap auto-refresh must detect incomplete cold sync catalog");

  const modelMatch = appSrc.match(/function resolveEngineCatalog\([\s\S]*?function getEngineQuickCapabilities/);
  const segMatch = appSrc.match(/function renderComposerEffortSegmentedMarkup\(detail\)[\s\S]*?function renderComposerModelPopoverMarkup/);
  assert.ok(modelMatch && segMatch, "Expected model catalog and effort segmented helpers in app.js");

  const zhCopy = getUiCopy("zh");
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const state = {
    modelByEngine: {},
    effortByEngine: {},
    modelsByEngine: { antigravity: agFull },
  };
  const code = `
    ${modelMatch[0].replace(/function getEngineQuickCapabilities$/, "")}
    ${segMatch[0].replace(/function renderComposerModelPopoverMarkup$/, "")}
  `;
  const loadHelpers = new Function(
    "state",
    "UI_COPY",
    "esc",
    "getSavedModelPref",
    "getSavedEffortPref",
    `${code}; return { resolveEffortOptionsForEngine, resolveComposerModelState, renderComposerEffortSegmentedMarkup };`
  );
  const h = loadHelpers(
    state,
    zhCopy,
    esc,
    (eng) => state.modelByEngine[eng] || "",
    (eng) => state.effortByEngine[eng] || ""
  );

  // Neon XHigh -> 4 efforts + Default button = 5 buttons (never none/max)
  assert.deepEqual(h.resolveEffortOptionsForEngine("antigravity", "gemini-4-neon-xhigh"), ["low", "medium", "high", "xhigh"]);
  const neonHtml = h.renderComposerEffortSegmentedMarkup({ id: "antigravity:1", engine: "antigravity" });
  const neonBtns = [...neonHtml.matchAll(/data-effort="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(neonBtns, ["", "low", "medium", "high", "xhigh"]);
  assert.doesNotMatch(neonHtml, />无<\/button>/);
  assert.doesNotMatch(neonHtml, />极高<\/button>/);

  // Observed session transcript model with -tiered- suffix -> matches hydrogen family (4 tiers)
  const tieredDetail = { id: "antigravity:2", engine: "antigravity", usage: { model: "gemini-4-hydrogen-tiered-xhigh" } };
  assert.deepEqual(h.resolveEffortOptionsForEngine("antigravity", "gemini-4-hydrogen-tiered-xhigh"), [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  const tieredHtml = h.renderComposerEffortSegmentedMarkup(tieredDetail);
  const tieredBtns = [...tieredHtml.matchAll(/data-effort="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(tieredBtns, ["", "low", "medium", "high", "xhigh"]);

  // Carbon model -> 3 efforts + Default = 4 buttons
  state.modelByEngine.antigravity = "gemini-4-carbon-high";
  const carbonBtns = [
    ...h.renderComposerEffortSegmentedMarkup({ id: "antigravity:1", engine: "antigravity" }).matchAll(/data-effort="([^"]*)"/g),
  ].map((m) => m[1]);
  assert.deepEqual(carbonBtns, ["", "low", "medium", "high"]);

  // Orchestrator -> 0 efforts, section omitted
  state.modelByEngine.antigravity = "gemini-pro-orchestrator-neon";
  assert.deepEqual(h.resolveEffortOptionsForEngine("antigravity", "gemini-pro-orchestrator-neon"), []);
  assert.equal(h.renderComposerEffortSegmentedMarkup({ id: "antigravity:1", engine: "antigravity" }), "");

  // Placeholder ID fallback even if models list has no efforts metadata
  state.modelsByEngine.antigravity = { ...agFull, models: [{ id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" }] };
  assert.deepEqual(h.resolveEffortOptionsForEngine("antigravity", "MODEL_PLACEHOLDER_M535"), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(h.resolveEffortOptionsForEngine("antigravity", "MODEL_PLACEHOLDER_M427"), ["low", "medium", "high"]);
});

test("Antigravity live Hub catalog populates all available models, skips hanging agy CLI, supports GetUserStatus fallback and unknown future models", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ag-hub-models-test-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const agDir = path.join(tmpRoot, ".gemini", "antigravity");
  mkdirSync(agDir, { recursive: true });
  writeFileSync(path.join(agDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M535\n", "utf8");

  const mockHubPayload = {
    defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
    clientModelConfigs: [
      { label: "Gemini 4 Neon (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" }, modelId: "gemini-4-neon-high" },
      { label: "Gemini 4 Neon (XHigh)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M535" }, modelId: "gemini-4-neon-xhigh" },
      { label: "Gemini 4 Carbon (Medium)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M437" }, modelId: "gemini-4-carbon-medium" },
      { label: "Gemini 4 Carbon (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M427" }, modelId: "gemini-4-carbon-high" },
      { label: "Orchestrator (Neon)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M537" }, modelId: "gemini-pro-orchestrator-neon" },
      { label: "Claude Opus 5.5 (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M402" }, modelId: "claude-opus-5-5-high" },
      { label: "Claude Sonnet 5.5 (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M405" }, modelId: "claude-sonnet-5-5-high" },
      { label: "Gemini 5 Nova (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M999" }, modelId: "gemini-5-nova-high" },
      { label: "Gemini 5 Nova (Low)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M998" }, modelId: "gemini-5-nova-low" },
      { label: "Disabled Model", modelOrAlias: { model: "MODEL_PLACEHOLDER_M900" }, modelId: "disabled-model", disabled: true },
    ],
    groupedModels: {
      "gemini-4-neon": {
        displayName: "Gemini 4 Neon",
        supportedThinkingLevels: [
          { thinkingSuffix: "low" },
          { thinkingSuffix: "medium" },
          { thinkingSuffix: "high" },
          { thinkingSuffix: "xhigh" },
        ],
      },
      "gemini-4-carbon": {
        displayName: "Gemini 4 Carbon",
        supportedThinkingLevels: [{ thinkingSuffix: "low" }, { thinkingSuffix: "medium" }, { thinkingSuffix: "high" }],
      },
      "gemini-5-nova": {
        displayName: "Gemini 5 Nova",
        supportedThinkingLevels: [{ thinkingSuffix: "low" }, { thinkingSuffix: "high" }],
      },
    },
    clientModelSorts: [
      {
        name: "Recommended",
        groups: [
          {
            modelLabels: [
              "Gemini 4 Neon (High)",
              "Gemini 4 Neon (XHigh)",
              "Gemini 4 Carbon (Medium)",
              "Gemini 4 Carbon (High)",
              "Orchestrator (Neon)",
              "Claude Opus 5.5 (High)",
              "Claude Sonnet 5.5 (High)",
              "Gemini 5 Nova (High)",
              "Gemini 5 Nova (Low)",
            ],
          },
        ],
      },
    ],
  };

  let agyCliInvoked = 0;
  const rpcCalls = [];
  const fakeHub = { pid: process.pid, httpPort: 64999, csrfToken: "csrf-hub-test" };
  const fakeFetch = async (url) => {
    rpcCalls.push(String(url));
    if (String(url).endsWith("/GetCascadeModelConfigData")) {
      return { ok: true, json: async () => mockHubPayload };
    }
    return { ok: false, status: 404, json: async () => null };
  };

  const cat = await getEngineModelCatalog({
    homeDir: tmpRoot,
    probes: [{ engine: "antigravity", transport: "agentapi", available: true, installed: true, hasAgyCli: true }],
    findAgyBin: () => path.join(tmpRoot, "hanging-agy"),
    execFileFn: async () => {
      agyCliInvoked += 1;
      throw new Error("should not run hanging agy models when hub already returned models");
    },
    hub: fakeHub,
    fetchImpl: fakeFetch,
    force: true,
  });

  assert.equal(agyCliInvoked, 0, "Must skip spawning agy CLI when Antigravity Hub already returned live models");
  assert.equal(cat.antigravity.modelsIncomplete, false);
  assert.equal(cat.antigravity.defaultModel, "gemini-4-neon-xhigh");
  assert.equal(cat.antigravity.defaultEffort, "xhigh");
  assert.equal(cat.antigravity.models.length, 9, "Must expose all 9 enabled models and exclude disabled entry");
  assert.ok(!cat.antigravity.models.some((m) => m.id === "disabled-model"));
  assert.deepEqual(
    cat.antigravity.models.find((m) => m.id === "gemini-5-nova-high")?.efforts,
    ["low", "high"]
  );
  assert.deepEqual(
    cat.antigravity.models.find((m) => m.id === "gemini-pro-orchestrator-neon")?.efforts,
    []
  );

  // Subsequent sync read immediately gets the full cached hub catalog
  const syncAfter = getEngineModelCatalogSync({
    homeDir: tmpRoot,
    probes: [{ engine: "antigravity", transport: "agentapi", available: true, installed: true, hasAgyCli: false }],
  });
  assert.equal(syncAfter.antigravity.modelsIncomplete, false);
  assert.equal(syncAfter.antigravity.models.length, 9);

  // Unknown future model enum <-> slug & effort combining work dynamically via Hub catalog
  const hubData = await fetchAgyHubModelConfigsCached(tmpRoot, { hub: fakeHub, fetchImpl: fakeFetch });
  assert.equal(mapAntigravityEnumToSlug("MODEL_PLACEHOLDER_M999", { hubConfigs: hubData }), "gemini-5-nova-high");
  assert.equal(mapAntigravitySlugToEnum("gemini-5-nova-high", { hubConfigs: hubData }), "MODEL_PLACEHOLDER_M999");
  assert.equal(
    combineAntigravityModelAndEffort("gemini-5-nova-high", "low", { hubConfigs: hubData }),
    "gemini-5-nova-low"
  );

  // Fallback to GetUserStatus when GetCascadeModelConfigData fails
  const tmpFallback = mkdtempSync(path.join(os.tmpdir(), "lmcp-ag-hub-fallback-"));
  t.after(() => rmSync(tmpFallback, { recursive: true, force: true }));
  const fallbackUrls = [];
  const fallbackCat = await getEngineModelCatalog({
    homeDir: tmpFallback,
    probes: [{ engine: "antigravity", transport: "agentapi", available: true, installed: true, hasAgyCli: false }],
    hub: fakeHub,
    fetchImpl: async (url) => {
      fallbackUrls.push(String(url));
      if (String(url).endsWith("/GetCascadeModelConfigData")) {
        return { ok: false, status: 501, json: async () => null };
      }
      if (String(url).endsWith("/GetUserStatus")) {
        return { ok: true, json: async () => ({ userStatus: { cascadeModelConfigData: mockHubPayload } }) };
      }
      return { ok: false, status: 404, json: async () => null };
    },
    force: true,
  });
  assert.ok(fallbackUrls.some((u) => u.endsWith("/GetCascadeModelConfigData")));
  assert.ok(fallbackUrls.some((u) => u.endsWith("/GetUserStatus")));
  assert.equal(fallbackCat.antigravity.modelsIncomplete, false);
  assert.equal(fallbackCat.antigravity.models.length, 9);

  // Headless failure cooldown: failed agy CLI does not re-hang on non-forced retries
  const tmpHeadless = mkdtempSync(path.join(os.tmpdir(), "lmcp-ag-headless-cooldown-"));
  t.after(() => rmSync(tmpHeadless, { recursive: true, force: true }));
  let failCalls = 0;
  const badAgy = path.join(tmpHeadless, "bad-agy");
  await getEngineModelCatalog({
    homeDir: tmpHeadless,
    probes: [{ engine: "antigravity", hasAgyCli: true }],
    findAgyBin: () => badAgy,
    execFileFn: async () => {
      failCalls += 1;
      throw new Error("ETIMEDOUT");
    },
    force: false,
  });
  await getEngineModelCatalog({
    homeDir: tmpHeadless,
    probes: [{ engine: "antigravity", hasAgyCli: true }],
    findAgyBin: () => badAgy,
    execFileFn: async () => {
      failCalls += 1;
      throw new Error("ETIMEDOUT");
    },
    force: false,
  });
  assert.equal(failCalls, 1, "Failed agy models call must obey failure cooldown when force=false");
  await getEngineModelCatalog({
    homeDir: tmpHeadless,
    probes: [{ engine: "antigravity", hasAgyCli: true }],
    findAgyBin: () => badAgy,
    execFileFn: async () => {
      failCalls += 1;
      throw new Error("ETIMEDOUT");
    },
    force: true,
  });
  assert.equal(failCalls, 2, "Manual refresh (force=true) must bypass failure cooldown");

  // Frontend create-model dropdown renders all distinct families from Hub catalog
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "app.js"), "utf8");
  const modelMatch = appSrc.match(/function resolveEngineCatalog\([\s\S]*?function getEngineQuickCapabilities/);
  const comboMatch = appSrc.match(/function renderComboListMarkup\(kind\)[\s\S]*?if \(kind === "create-effort"\)/);
  assert.ok(modelMatch && comboMatch);
  const zhCopy = getUiCopy("zh");
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const uiState = {
    comboQuery: "",
    modelByEngine: {},
    effortByEngine: {},
    modelsByEngine: { antigravity: cat.antigravity },
    activeDetail: null,
    createEngine: "antigravity",
    createModel: "",
  };
  const combinedCode = `
    ${modelMatch[0].replace(/function getEngineQuickCapabilities$/, "")}
    ${comboMatch[0].replace(/if \(kind === "create-effort"\)$/, "return ''; }")}
  `;
  const loadModelUi = new Function(
    "state",
    "UI_COPY",
    "ICONS",
    "wbCopy",
    "esc",
    "writeJsonStorage",
    "MODEL_PREFS_KEY",
    "EFFORT_PREFS_KEY",
    "getSavedModelPref",
    "getSavedEffortPref",
    "getEngineFilterItems",
    "isAllEnginesSelected",
    "isAllProjectsSelected",
    "shortPath",
    "getCreateProjectOptions",
    `${combinedCode}; return { renderComboListMarkup };`
  );
  const mUi = loadModelUi(
    uiState,
    zhCopy,
    { check: "V" },
    () => zhCopy.workbench || {},
    esc,
    () => {},
    "m",
    "e",
    () => "",
    () => "",
    () => [],
    () => true,
    () => true,
    (p) => p,
    () => []
  );
  const createHtml = mUi.renderComboListMarkup("create-model");
  assert.match(createHtml, /Gemini 4 Neon/);
  assert.match(createHtml, /Gemini 4 Carbon/);
  assert.match(createHtml, /Orchestrator \(Neon\)/);
  assert.match(createHtml, /Claude Opus 5\.5/);
  assert.match(createHtml, /Claude Sonnet 5\.5/);
  assert.match(createHtml, /Gemini 5 Nova/);
  assert.doesNotMatch(createHtml, /Disabled Model/);
});

test("UI contract: composer-model popover right-aligns and clamps within detail-pane across 3/2/1-pane, narrow, and mobile layouts; sync-gitee forces tag updates", () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "app.js"), "utf8");
  const layoutMatch = appSrc.match(/function resolveComposerPopoverLayout\([\s\S]*?function positionComposerPopovers/);
  assert.ok(layoutMatch, "Expected resolveComposerPopoverLayout helper in app.js");
  const helperCode = layoutMatch[0].replace(/function positionComposerPopovers$/, "");
  const loadLayout = new Function(`${helperCode}; return { resolveComposerPopoverLayout };`);
  const { resolveComposerPopoverLayout } = loadLayout();

  // 1. Desktop 3-pane (1440x900, left + center + right workspace open): right-aligns to trigger, never enters right pane
  const threePane = resolveComposerPopoverLayout({
    vw: 1440,
    paneRect: { left: 313, right: 1015, top: 48, width: 702 },
    cardRect: { left: 333, right: 995, top: 760 },
    triggerRect: { left: 730, right: 945 },
    kind: "composer-model",
    alignRight: true,
  });
  assert.equal(threePane.mode, "desktop");
  assert.equal(threePane.width, 368);
  assert.equal(threePane.viewportRight, 945);
  assert.equal(threePane.viewportLeft, 577);
  assert.ok(threePane.viewportLeft >= threePane.boundLeft && threePane.viewportRight <= threePane.boundRight);

  // 2. Desktop 3-pane with trigger close to detail-pane right edge -> clamped inside detail-pane right bound
  const narrowThreePane = resolveComposerPopoverLayout({
    vw: 1280,
    paneRect: { left: 305, right: 785, top: 48, width: 480 },
    cardRect: { left: 325, right: 765, top: 680 },
    triggerRect: { left: 560, right: 780 },
    kind: "composer-model",
    alignRight: true,
  });
  assert.equal(narrowThreePane.viewportRight, 777);
  assert.ok(narrowThreePane.viewportLeft >= 313);

  // 3. Extreme narrow detail-pane (320px wide) -> shrinks width to availW=304 and clamps to [308, 612]
  const ultraNarrow = resolveComposerPopoverLayout({
    vw: 1280,
    paneRect: { left: 300, right: 620, top: 48, width: 320 },
    cardRect: { left: 320, right: 600, top: 680 },
    triggerRect: { left: 450, right: 590 },
    kind: "composer-model",
    alignRight: true,
  });
  assert.equal(ultraNarrow.width, 304);
  assert.equal(ultraNarrow.maxWidth, 304);
  assert.equal(ultraNarrow.viewportLeft, 308);
  assert.equal(ultraNarrow.viewportRight, 612);

  // 4. Desktop 2-pane (left-only and right-only) & 1-pane ultrawide (2560x1080)
  const leftOnly = resolveComposerPopoverLayout({
    vw: 1440,
    paneRect: { left: 313, right: 1440, top: 48, width: 1127 },
    cardRect: { left: 466, right: 1286, top: 760 },
    triggerRect: { left: 1020, right: 1236 },
    kind: "composer-model",
    alignRight: true,
  });
  assert.equal(leftOnly.viewportRight, 1236);
  assert.ok(leftOnly.viewportLeft >= 321 && leftOnly.viewportRight <= 1432);

  const rightOnly = resolveComposerPopoverLayout({
    vw: 1440,
    paneRect: { left: 0, right: 1015, top: 48, width: 1015 },
    cardRect: { left: 97, right: 917, top: 760 },
    triggerRect: { left: 660, right: 868 },
    kind: "composer-model",
    alignRight: true,
  });
  assert.equal(rightOnly.viewportRight, 868);
  assert.ok(rightOnly.viewportLeft >= 8 && rightOnly.viewportRight <= 1007);

  const singleUltrawide = resolveComposerPopoverLayout({
    vw: 2560,
    paneRect: { left: 0, right: 2560, top: 48, width: 2560 },
    cardRect: { left: 820, right: 1740, top: 920 },
    triggerRect: { left: 1480, right: 1690 },
    kind: "composer-model",
    alignRight: true,
  });
  assert.equal(singleUltrawide.viewportRight, 1690);
  assert.equal(singleUltrawide.viewportLeft, 1322);

  // Left-aligned skills popover in narrow pane shrinks cleanly instead of overflowing right edge
  const leftSkills = resolveComposerPopoverLayout({
    vw: 1280,
    paneRect: { left: 313, right: 690, top: 48, width: 377 },
    cardRect: { left: 333, right: 670, top: 680 },
    triggerRect: { left: 343, right: 375 },
    kind: "skills",
    alignRight: false,
  });
  assert.equal(leftSkills.width, 361);
  assert.equal(leftSkills.viewportLeft, 321);
  assert.equal(leftSkills.viewportRight, 682);

  // 5. Mobile (<= 639px) uses full card width bounded inside safe viewport margins
  const mobile = resolveComposerPopoverLayout({
    vw: 375,
    paneRect: { left: 0, right: 375, top: 48, width: 375 },
    cardRect: { left: 10, right: 365, top: 690 },
    triggerRect: { left: 140, right: 310 },
    kind: "composer-model",
    alignRight: true,
  });
  assert.equal(mobile.mode, "mobile");
  assert.equal(mobile.left, 0);
  assert.equal(mobile.right, 0);
  assert.equal(mobile.maxWidth, 359);

  // 6. Gitee workflow force-updates tags while keeping main push non-force
  const giteeWf = readFileSync(path.join(repoRoot, ".github", "workflows", "sync-gitee.yml"), "utf8");
  assert.match(giteeWf, /git fetch origin --tags --force/);
  assert.match(giteeWf, /push --force "\$GITEE_URL" --tags/);
  assert.match(giteeWf, /push --force "\$GITEE_URL" "refs\/tags\/\$\{GITHUB_REF_NAME\}:refs\/tags\/\$\{GITHUB_REF_NAME\}"/);
  assert.match(giteeWf, /push "\$GITEE_URL" refs\/remotes\/origin\/main:refs\/heads\/main/);
});

test("POST /api/ui/sessions/send immediately pushes running session_delta to SSE subscriber", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-send-sse-test-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "12345678-1111-4222-8333-444444444444";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Initial task" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Completed initial turn", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );

  const agProvider = {
    probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
    pushMessage: async () => ({
      delivered: true,
      transport: "agentapi",
      foregroundVisible: true,
      baseline: { baselineMtimeMs: Date.now() + 1000, dispatchedAtMs: Date.now() },
    }),
  };

  const config = createRuntimeConfig({
    cwd: repo,
    env: { SECRET_KEY: "send-sse-secret", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: repo },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([["antigravity", agProvider]]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));

  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const sessionKey = `antigravity:${agSid}`;
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`${origin}/api/ui/stream?sessionId=${encodeURIComponent(sessionKey)}`, {
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);

  const events = [];
  const reader = sseRes.body.getReader();
  const pump = (async () => {
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split("\n\n");
        buf = parts.pop() || "";
        for (const block of parts) {
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (line) {
            try {
              events.push(JSON.parse(line.slice(6)));
            } catch {}
          }
        }
      }
    } catch {}
  })();

  for (let i = 0; i < 30 && !events.some((e) => e.type === "connected"); i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(events.some((e) => e.type === "connected" && e.sessionId === sessionKey));

  const sendRes = await fetch(`${origin}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: sessionKey, prompt: "Follow-up task" }),
  });
  assert.equal(sendRes.status, 200);

  let runningDelta = null;
  for (let i = 0; i < 20; i += 1) {
    runningDelta = events.find((e) => e.type === "session_delta" && e.status === "running");
    if (runningDelta) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(runningDelta, "Expected immediate running session_delta after /api/ui/sessions/send");
  assert.equal(runningDelta.canStop, true);

  sseAbort.abort();
  await pump;
});

test("renderPendingAskCardMarkup, formatAskReplyText, tri-lingual copy, and waiting stop API work end-to-end", async (t) => {
  const sampleQuestions = [
    {
      header: "架构方案",
      question: "请选择桌面端架构：",
      multiSelect: false,
      options: [
        { label: "(Recommended) 自绘同构 UI", description: "100% 样式一致" },
        { label: "复用官方界面", description: "受限于原生 DOM" },
      ],
    },
    {
      header: "附加能力",
      question: "需要启用的插件？",
      multiSelect: true,
      options: [
        { label: "日志分析", description: "" },
        { label: "文件对比", description: "" },
      ],
    },
  ];

  // 1. Tri-lingual copy & card rendering (only when status === waiting)
  for (const locale of ["zh", "en", "ja"]) {
    const copy = getUiCopy(locale);
    assert.ok(copy.session.askCardTitle);
    assert.ok(copy.session.askSendReply);
    assert.ok(copy.session.askFillInput);

    const idleHtml = renderPendingAskCardMarkup(
      { id: "antigravity:ag1", status: "ready", pendingQuestion: { questions: sampleQuestions } },
      { UI_COPY: copy, ICONS: { stop: "<svg/>" }, canReply: true, canStop: false }
    );
    assert.equal(idleHtml, "");

    const sel = new Map([
      [0, new Set([0])],
      [1, new Set([0, 1])],
    ]);
    const waitHtml = renderPendingAskCardMarkup(
      { id: "antigravity:ag1", status: "waiting", canReply: true, canStop: true, pendingQuestion: { questions: sampleQuestions } },
      { UI_COPY: copy, ICONS: { stop: "<svg/>" }, selectedAskOptions: sel, canReply: true, canStop: true }
    );
    assert.match(waitHtml, /class="ask-question-card"/);
    assert.ok(waitHtml.includes(copy.session.askCardTitle));
    assert.ok(waitHtml.includes("请选择桌面端架构："));
    assert.ok(waitHtml.includes("自绘同构 UI"));
    assert.ok(waitHtml.includes(copy.session.askRecommended));
    assert.ok(waitHtml.includes('data-action="stop-session"'));
    assert.ok(waitHtml.includes('data-action="send-ask-reply"'));
    assert.ok(waitHtml.includes('data-action="fill-ask-reply"'));
    assert.equal(waitHtml.includes('disabled'), false, "Selected option must enable Send/Fill buttons");
  }

  // 2. Reply text formatting for single-select, multi-select, and multi-question
  assert.equal(
    formatAskReplyText([sampleQuestions[0]], new Map([[0, new Set([0])]])),
    "自绘同构 UI"
  );
  assert.equal(
    formatAskReplyText([sampleQuestions[1]], new Map([[1 - 1, new Set([0, 1])]])),
    "- 日志分析\n- 文件对比"
  );
  assert.equal(
    formatAskReplyText(sampleQuestions, new Map([[0, new Set([1])], [1, new Set([0, 1])]])),
    "1. 架构方案: 复用官方界面\n2. 附加能力: 日志分析, 文件对比"
  );

  // 3. computeSessionDeltaSignature changes when pendingQuestion changes
  const sigA = computeSessionDeltaSignature({ id: "antigravity:1", status: "waiting", canStop: true, pendingQuestion: { stepId: "s1", questions: [sampleQuestions[0]] } });
  const sigB = computeSessionDeltaSignature({ id: "antigravity:1", status: "waiting", canStop: true, pendingQuestion: { stepId: "s2", questions: sampleQuestions } });
  assert.notEqual(sigA, sigB);

  // 4. Live HTTP /api/ui/sessions/:id + /api/ui/sessions/stop on a waiting Antigravity session
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ag-ask-http-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "cccccccc-1111-4222-8333-dddddddddddd";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Ask user" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
        tool_calls: [
          {
            id: "tc_wait_1",
            name: "ask_question",
            args: { questions: JSON.stringify([{ question: "是否继续发布？", is_multi_select: false, options: ["继续", "暂停"] }]) },
          },
        ],
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  let cancelCount = 0;
  const agProvider = {
    probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
    cancel: async () => {
      cancelCount += 1;
      return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
    },
  };
  const config = createRuntimeConfig({
    cwd: repo,
    env: { SECRET_KEY: "ask-http-secret", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: repo },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([["antigravity", agProvider]]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const sessionKey = `antigravity:${agSid}`;
  const detailRes = await fetch(`${origin}/api/ui/sessions?detail=${encodeURIComponent(sessionKey)}`);
  assert.equal(detailRes.status, 200);
  const detailJson = await detailRes.json();
  assert.equal(detailJson.session.status, "waiting");
  assert.equal(detailJson.session.canStop, true);
  assert.equal(detailJson.session.pendingQuestion?.questions?.[0]?.question, "是否继续发布？");
  assert.deepEqual(
    detailJson.session.pendingQuestion?.questions?.[0]?.options?.map((o) => o.label),
    ["继续", "暂停"]
  );

  const stopRes = await fetch(`${origin}/api/ui/sessions/stop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: sessionKey }),
  });
  assert.equal(stopRes.status, 200);
  const stopJson = await stopRes.json();
  assert.equal(stopJson.stopped, true);
  assert.equal(cancelCount, 1);
});

test("renderProcessGroupMarkup permanently shows .process-collab-strip when settled and avoids duplicating collab nodes when expanded", () => {
  const copy = getUiCopy("zh");
  const baseState = {
    UI_COPY: copy,
    ICONS: { layers: "<svg/>", chevronRight: "<svg/>", agent: "<svg/>", think: "<svg/>", tool: "<svg/>" },
    toolVariantIcon: () => "<svg/>",
    toolVerbLabel: (v) => v || "tool",
    formatDurationMs: (ms) => (ms ? `${Math.round(ms / 1000)}s` : ""),
    engineLabel: (e) => e,
    userToggledGroups: new Map(),
    expandedStepDetails: new Set(),
    stepDetailCache: new Map(),
    expandedCodeBlocks: new Set(),
    renderAnsiHtml: (s) => s,
  };

  const collabStep = {
    stepKind: "collab",
    stepId: "g0_collab_1",
    name: "agent_collab",
    variant: "agent",
    status: "ok",
    hasDetail: true,
    durationMs: 1000,
    collab: {
      direction: "outbound",
      peerId: "antigravity:cc312a09-c129-4608-9a95-7f6c0e55a42c",
      peerEngine: "antigravity",
      peerTitle: "Skill Tags Billing",
      promptPreview: "仅执行本地中文 commit，不要推 main",
      status: "ok",
      canNavigate: true,
      callCount: 1,
    },
  };
  const toolStep = {
    stepKind: "tool",
    stepId: "g0_step_2",
    name: "read_file",
    variant: "read",
    target: "AGENTS.md",
    summary: "AGENTS.md",
    status: "ok",
  };
  const group = {
    seq: 2,
    count: 2,
    collabCount: 1,
    categories: [{ category: "agent", count: 1 }, { category: "read", count: 1 }],
    durationMs: 1000,
    active: false,
    settled: true,
    hasFinalOutput: true,
    steps: [collabStep, toolStep],
  };

  // 1. Settled (collapsed): .process-collab-strip renders under .process-header, .process-steps is omitted
  const collapsedHtml = renderProcessGroupMarkup("antigravity:d4d7", group, 0, baseState);
  assert.match(collapsedHtml, /class="process-collab-strip"/);
  assert.ok(collapsedHtml.includes("Skill Tags Billing"));
  assert.ok(collapsedHtml.includes("仅执行本地中文 commit，不要推 main"));
  assert.ok(collapsedHtml.includes('data-action="jump-session"'));
  assert.ok(!collapsedHtml.includes('class="process-steps"'));

  // 2. Expanded group: .process-collab-strip remains, .process-steps only renders non-collab steps (no duplicate collab card)
  const toggled = new Map([["antigravity:d4d7:pg:s2", { open: true, updatedAt: Date.now() }]]);
  const expandedHtml = renderProcessGroupMarkup("antigravity:d4d7", group, 0, { ...baseState, userToggledGroups: toggled });
  assert.equal((expandedHtml.match(/class="collab-node-wrap/g) || []).length, 1);
  assert.match(expandedHtml, /class="process-steps"/);
  assert.ok(expandedHtml.includes("AGENTS.md"));

  // 3. Expanding a collab card inside .process-collab-strip renders detail drawer
  const expandedSteps = new Set(["antigravity:d4d7:pg:s2:s:g0_collab_1"]);
  const detailCache = new Map([
    [
      "antigravity:d4d7::g0_collab_1",
      {
        data: {
          events: [{ name: "run_command", summary: "锁通知", status: "ok", inputPreview: "[锁通知]\n完整协作消息内容", outputPreview: "OK" }],
        },
      },
    ],
  ]);
  const openCollabHtml = renderProcessGroupMarkup("antigravity:d4d7", group, 0, {
    ...baseState,
    expandedStepDetails: expandedSteps,
    stepDetailCache: detailCache,
  });
  assert.ok(openCollabHtml.includes("完整协作消息内容"));
  assert.match(openCollabHtml, /class="collab-node-wrap is-open"/);
});

test("trilingual engines, availability hints, quota labels, reset countdowns, B-unit formatting, and synthetic filter work consistently", async (t) => {
  const { formatResetCompact, formatTokensCompact, mapEngineQuotaToRingModel } = await import(
    "../desktop/renderer-src/lib/quota-rings.js"
  );
  const { parseSingleClaudeJsonl } = await import("../src/ui/sessions/claude.js");

  // 1. All compatible software names exist across zh / en / ja
  for (const loc of ["zh", "en", "ja"]) {
    const c = getUiCopy(loc);
    for (const key of [
      "antigravity",
      "codex",
      "claude",
      "dsh",
      "opencode",
      "gemini",
      "workbuddy",
      "zcode",
      "cursor",
      "windsurf",
      "kimi",
      "qwen-code",
      "auggie",
      "cline",
      "github-copilot-cli",
      "qoder",
      "kiro",
    ]) {
      assert.ok(c.engines[key], `${loc}.engines.${key} must exist`);
    }
  }

  // 2. Availability hover hints localize cleanly per language without leaking Chinese in en/ja
  const notLoggedInRow = {
    engine: "dsh",
    agentIssue: "not_logged_in",
    agentNextStep: "DSH CLI 尚未配置模型凭据，请先打开 DeepSeek Harness 桌面端完成登录。",
  };
  assert.match(resolveAgentAvailabilityHint(notLoggedInRow, "zh"), /DeepSeek Harness/);
  assert.match(resolveAgentAvailabilityHint(notLoggedInRow, "en"), /DSH credentials are missing/);
  assert.doesNotMatch(resolveAgentAvailabilityHint(notLoggedInRow, "en"), /[\u4e00-\u9fff]/);
  assert.match(resolveAgentAvailabilityHint(notLoggedInRow, "ja"), /DSH の認証情報が未設定/);

  const notRunningRow = { engine: "cursor", agentIssue: "not_running", agentActivationMode: "needs_desktop_open" };
  assert.match(resolveAgentAvailabilityHint(notRunningRow, "en"), /Cursor app is installed/);
  assert.match(resolveAgentAvailabilityHint(notRunningRow, "ja"), /Cursor は導入済み/);

  // 3. Antigravity group + bucket localization, MCP remaining semantics, LIVE badge, and planType
  const agItem = {
    engine: "antigravity",
    quotaSupported: true,
    quotaStatus: "ok",
    planType: "free",
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          { id: "gw", name: "Weekly Limit Remaining", window: "weekly", remainingPercent: 24 },
          { id: "g5", name: "Five Hour Limit Remaining", window: "5h", remainingPercent: 96 },
        ],
      },
      {
        name: "Claude and GPT models",
        buckets: [
          { id: "cw", name: "Weekly Limit Remaining", window: "weekly", remainingPercent: 100 },
          { id: "c5", name: "Five Hour Limit Remaining", window: "5h", remainingPercent: 100 },
        ],
      },
    ],
    usageSummary: { sessionCount: 2, latestModel: "<synthetic>", totalTokensObserved: 24_888_000_000 },
  };

  const zhModel = mapEngineQuotaToRingModel(agItem, {
    sessionCopy: getUiCopy("zh").session,
    libCopy: getUiCopy("zh").desktop.library,
    engineNames: getUiCopy("zh").engines,
    uiLocale: "zh",
  });
  assert.equal(zhModel.badgeText, "实时");
  assert.equal(zhModel.planType, "免费版");
  assert.equal(zhModel.centerSecondary, "每周");
  assert.deepEqual(zhModel.allTiers.map((x) => x.label), [
    "Gemini · 每周",
    "Gemini · 5小时",
    "Claude / GPT · 每周",
    "Claude / GPT · 5小时",
  ]);
  assert.equal(zhModel.usage.latestModel, "");

  const enModel = mapEngineQuotaToRingModel(agItem, {
    sessionCopy: getUiCopy("en").session,
    libCopy: getUiCopy("en").desktop.library,
    engineNames: getUiCopy("en").engines,
    uiLocale: "en",
  });
  assert.equal(enModel.badgeText, "LIVE");
  assert.equal(enModel.planType, "Free");
  assert.deepEqual(enModel.allTiers.map((x) => x.label), [
    "Gemini · Weekly",
    "Gemini · 5h",
    "Claude & GPT · Weekly",
    "Claude & GPT · 5h",
  ]);

  const jaModel = mapEngineQuotaToRingModel(agItem, {
    sessionCopy: getUiCopy("ja").session,
    libCopy: getUiCopy("ja").desktop.library,
    engineNames: getUiCopy("ja").engines,
    uiLocale: "ja",
  });
  assert.equal(jaModel.badgeText, "リアルタイム");
  assert.equal(jaModel.planType, "無料");
  assert.equal(jaModel.centerSecondary, "週次");
  assert.deepEqual(jaModel.allTiers.map((x) => x.label), [
    "Gemini · 週次",
    "Gemini · 5時間",
    "Claude / GPT · 週次",
    "Claude / GPT · 5時間",
  ]);

  assert.equal(localizeQuotaGroupName("Claude and GPT models", "en"), "Claude & GPT");
  assert.equal(localizeQuotaWindowLabel("30d", "zh"), "30天");
  assert.equal(localizeQuotaWindowLabel("1w", "zh"), "1周");
  assert.equal(localizeQuotaWindowLabel("30d", "ja"), "30日");
  assert.equal(localizeQuotaWindowLabel("1w", "ja"), "1週");
  assert.equal(localizePlanType("team", "zh"), "团队版");
  assert.equal(localizePlanType("enterprise", "ja"), "法人");
  assert.equal(localizePlanType("GLM Coding Lite", "zh"), "GLM Coding Lite");

  const mcpBucket = { id: "bm-mcp", label: "MCP", window: "MCP (93/100)", limit: 100, used: 7, remaining: 93, remainingPercent: 93 };
  assert.equal(localizeQuotaBucketLabel(mcpBucket, "zh"), "MCP 剩余 93/100");
  assert.equal(localizeQuotaBucketLabel(mcpBucket, "en"), "MCP 93/100 left");
  assert.equal(localizeQuotaBucketLabel(mcpBucket, "ja"), "MCP 残り 93/100");

  // 4. Countdown localization & B-unit token compact formatting
  const future1d22h = new Date(Date.now() + (46 * 60 + 2) * 60_000).toISOString();
  const future1h7m = new Date(Date.now() + 67 * 60_000).toISOString();
  const future45m = new Date(Date.now() + 45 * 60_000).toISOString();
  assert.match(formatResetCompact(future1d22h, "zh"), /^1天22小时$/);
  assert.match(formatResetCompact(future1h7m, "zh"), /^1小时7分$/);
  assert.match(formatResetCompact(future45m, "zh"), /^45分$/);
  assert.match(formatResetCompact(future1d22h, "ja"), /^1日22時間$/);
  assert.match(formatResetCompact(future1h7m, "ja"), /^1時間7分$/);
  assert.match(formatResetCompact(future1d22h, "en"), /^1d 22h$/);

  assert.equal(formatTokensCompact(24_888_000_000), "24.9B");
  assert.equal(formatTokensCompact(1_250_000_000), "1.3B");

  // 5. Claude parser filters <synthetic> placeholder model
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-claude-synth-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const jsonlPath = path.join(tmpDir, "synth.jsonl");
  writeFileSync(
    jsonlPath,
    [
      JSON.stringify({ type: "user", message: { content: "hi" }, cwd: tmpDir }),
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-4-6", content: [{ type: "text", text: "ok" }] } }),
      JSON.stringify({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "err" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const parsedClaude = parseSingleClaudeJsonl({ full: jsonlPath, mtimeMs: Date.now(), size: 512 }, { sessionId: "synth" });
  assert.equal(parsedClaude.usage?.model, "claude-opus-4-6");
});

test("Workflow presets (/handoff, /advisor, /committee), trilingual 67+ outer-shell engine names, and composer integration contracts", async (t) => {
  const { buildWorkflowPresetInstruction, parseSlashPresetCommand } = await import("../src/agents/workflow-presets.js");

  const pAdv = parseSlashPresetCommand('/advisor --profile "UI Work" /unslop inspect styles');
  assert.equal(pAdv.matched, true);
  assert.equal(pAdv.presetId, "advisor");
  assert.equal(pAdv.profileArg, "UI Work");
  assert.deepEqual(pAdv.forwardedSkills, ["unslop"]);
  assert.equal(pAdv.remainingPrompt, "inspect styles");

  const advInst = buildWorkflowPresetInstruction({
    presets: [pAdv.presetId],
    profileArg: pAdv.profileArg,
    forwardedSkills: pAdv.forwardedSkills,
  });
  assert.match(advInst, /\[WORKFLOW PRESET: \/advisor\]/);
  assert.match(advInst, /Do NOT edit, create, or delete any files/);
  assert.match(advInst, /Invoke the `unslop` skill/);

  // 1. Trilingual copy coverage for Paseo ACP catalog engines + workflow presets
  for (const loc of ["zh", "en", "ja"]) {
    const c = getUiCopy(loc);
    for (const eng of ["pi", "omp", "vtcode", "traecli", "factory-droid", "mistral-vibe", "devin", "junie"]) {
      assert.ok(c.engines[eng], `Missing ${loc}.engines.${eng}`);
    }
    assert.ok(c.workbench.presetsTitle);
    assert.match(c.workbench.presetHandoff, /\/handoff/);
    assert.match(c.workbench.presetAdvisor, /\/advisor/);
    assert.match(c.workbench.presetCommittee, /\/committee/);
  }
  assert.match(
    resolveAgentAvailabilityHint({ engine: "omp", agentIssue: "not_installed" }, "en"),
    /@oh-my-pi\/pi-coding-agent/
  );
  assert.match(
    resolveAgentAvailabilityHint({ engine: "vtcode", agentIssue: "not_installed" }, "ja"),
    /VT Code/
  );

  // 2. Hub parallel committee fan-out across contrasting providers
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-presets-test-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const dispatchedCalls = [];
  const makeMockProv = (name) => ({
    name,
    supportsPush: true,
    probe: () => ({ engine: name, available: true, installed: true, supportsPush: true, transport: `${name}_cli`, issue: null }),
    dispatch: async ({ prompt, title }) => {
      dispatchedCalls.push({ name, prompt, title });
      return { sessionId: `${name}_ses_${dispatchedCalls.length}`, status: "working", transport: `${name}_cli` };
    },
    cancel: async () => ({ processKilled: false, remoteStopSupported: true }),
    close: async () => {},
  });
  const hub = createAgentHub({
    baseDir: path.join(tmpDir, "hub"),
    defaultCwd: tmpDir,
    homeDir: tmpDir,
    providers: new Map([
      ["codex", makeMockProv("codex")],
      ["claude", makeMockProv("claude")],
    ]),
  });
  t.after(async () => {
    await hub.close();
  });

  const committeeRes = await hub.dispatchTask({
    engine: "codex",
    preset: "committee",
    prompt: "Compare caching tradeoffs",
    cwd: tmpDir,
  });
  assert.equal(committeeRes.ok, true);
  assert.equal(committeeRes.preset, "committee");
  assert.equal(committeeRes.committeeTasks?.length, 2, "Expected 2 parallel committee members on contrasting engines");
  assert.equal(dispatchedCalls.length, 2);
  assert.notEqual(dispatchedCalls[0].name, dispatchedCalls[1].name);
  assert.match(dispatchedCalls[0].prompt, /\[WORKFLOW PRESET: \/committee\]/);
  assert.match(dispatchedCalls[1].prompt, /Do NOT edit, create, or delete any files/);

  const handoffRes = await hub.dispatchTask({
    engine: "codex",
    prompt: "/handoff Fix auth race",
    cwd: tmpDir,
  });
  assert.equal(handoffRes.preset, "handoff");
  assert.match(dispatchedCalls[2].prompt, /\[WORKFLOW PRESET: \/handoff\]/);
  assert.match(dispatchedCalls[2].title, /^\[Handoff\]/);

  // 3. /api/ui/sessions/create forwards `presets` cleanly into buildEnhancedPrompt -> dispatchTask
  const cfg = createRuntimeConfig({
    cwd: tmpDir,
    env: { SECRET_KEY: "preset-http-secret", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: tmpDir },
  });
  const auth = createAuthService({ config: cfg });
  const audit = createAuditLogger({ auditDir: cfg.state.auditDir });
  const router = createUiRouter({ config: cfg, auth, audit, agentHub: hub, homeDir: tmpDir, dbPath: "" });
  const httpSrv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  await new Promise((r) => httpSrv.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${httpSrv.address().port}`;
  t.after(async () => {
    router.close();
    httpSrv.closeAllConnections?.();
    await new Promise((r) => httpSrv.close(r));
  });

  const beforeUiCount = dispatchedCalls.length;
  const uiCreateRes = await fetch(`${origin}/api/ui/sessions/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ engine: "codex", cwd: tmpDir, prompt: "Audit router", presets: ["advisor", "handoff"] }),
  });
  assert.equal(uiCreateRes.status, 200);
  const createdJson = await uiCreateRes.json();
  assert.equal(createdJson.ok, true);
  assert.equal(dispatchedCalls.length, beforeUiCount + 1);
  const lastPrompt = dispatchedCalls[dispatchedCalls.length - 1].prompt;
  assert.match(lastPrompt, /\[WORKFLOW PRESET: \/advisor\]/);
  assert.match(lastPrompt, /\[WORKFLOW PRESET: \/handoff\]/);
  assert.match(lastPrompt, /Audit router$/);

  // 4. Web workbench composer UI exposes preset hooks without bypassing existing primitives
  const appJs = readFileSync(path.resolve("src/ui/public/app.js"), "utf8");
  assert.match(appJs, /selectedPresetsBySession/);
  assert.match(appJs, /toggle-preset-item/);
  assert.match(appJs, /remove-preset-chip/);
  assert.match(appJs, /getWorkflowPresets/);
});

test("tri-lingual tool, command, skill, and permission i18n catalog switches cleanly across zh/en/ja", () => {
  const requiredTools = [
    "computer_status",
    "localmcp_info",
    "code_diagnostics",
    "list_roots",
    "list_directory",
    "read_file",
    "write_file",
    "edit_file",
    "apply_patch",
    "transfer_file",
    "search_files",
    "run_shell",
    "run_command",
    "take_screenshot",
    "open_target",
    "expose_port",
    "run_applescript",
    "run_powershell",
    "get_cursor_position",
    "move_mouse",
    "mouse_click",
    "press_keys",
    "type_text",
    "desktop_inspect",
    "desktop_act",
    "agent_list",
    "agent_project",
    "agent_register",
    "agent_dispatch",
    "agent_result",
    "agent_notify",
  ];

  for (const loc of ["zh", "en", "ja"]) {
    const copy = getUiCopy(loc);
    assert.ok(copy.workbench.presetHandoffDesc, `${loc} presetHandoffDesc missing`);
    assert.ok(copy.workbench.presetAdvisorDesc, `${loc} presetAdvisorDesc missing`);
    assert.ok(copy.workbench.presetCommitteeDesc, `${loc} presetCommitteeDesc missing`);
    assert.ok(copy.workbench.capWebSearchDesc, `${loc} capWebSearchDesc missing`);
    assert.ok(copy.workbench.capBrowserTaskDesc, `${loc} capBrowserTaskDesc missing`);

    for (const toolId of requiredTools) {
      assert.ok(TOOL_I18N_CATALOG[toolId], `Missing TOOL_I18N_CATALOG entry for ${toolId}`);
      const meta = localizeToolMeta(toolId, copy);
      assert.equal(meta.known, true, `${loc} ${toolId} should be known`);
      assert.ok(meta.name && meta.description, `${loc} ${toolId} missing name or description`);
      assert.ok(copy.desktop.toolNames[toolId], `${loc} desktop.toolNames missing ${toolId}`);
    }

    for (const cmd of ["@handoff", "/handoff", "/advisor", "/committee", "/compact", "/goal", "/boost", "localmcp-mesh", "localmcp-calendar", "agy-customizations", "antigravity-guide"]) {
      const cmdMeta = localizeCommandOrSkillMeta(cmd, "fallback", copy);
      assert.equal(cmdMeta.localized, true, `${loc} ${cmd} should resolve to localized metadata`);
      assert.ok(cmdMeta.description && cmdMeta.description !== "fallback", `${loc} ${cmd} missing localized desc`);
    }

    for (const perm of ["ALLOW_WRITES", "ALLOW_SHELL", "ALLOW_SCREENSHOT", "ALLOW_OPEN", "ALLOW_GUI", "ALLOW_APPLESCRIPT", "ALLOW_AGENTS", "writes", "shell", "agents"]) {
      assert.ok(localizePermDescription(perm, copy), `${loc} ${perm} missing localized description`);
    }
  }

  // Distinct translations across zh / en / ja
  assert.notEqual(
    localizeCommandOrSkillMeta("/compact", "", "zh").description,
    localizeCommandOrSkillMeta("/compact", "", "en").description
  );
  assert.notEqual(
    localizeCommandOrSkillMeta("@handoff", "", "zh").description,
    localizeCommandOrSkillMeta("@handoff", "", "ja").description
  );
  assert.notEqual(
    localizeToolMeta("expose_port", "zh").description,
    localizeToolMeta("expose_port", "en").description
  );

  // Prefix / alias normalization and custom fallback preservation
  assert.equal(normalizeToolLookupId("mcp_localmcp__search_files"), "search_files");
  assert.equal(normalizeToolLookupId("default_api:read_file"), "read_file");
  assert.equal(normalizeToolLookupId("WebSearch"), "web_search");
  assert.equal(normalizeToolLookupId("mcp_agy-fast_fast_batch_search"), "search_files");
  const customSkill = localizeCommandOrSkillMeta("my-private-skill", "Custom Chinese description", "zh");
  assert.equal(customSkill.localized, false);
  assert.equal(customSkill.description, "Custom Chinese description");

  // Timeline running bar & tool step drawer include localized tool descriptions while preserving raw toolName
  const runningDetail = {
    status: "running",
    timeline: [{ kind: "process_group", steps: [{ stepKind: "tool", name: "expose_port", status: "running" }] }],
  };
  const infoZh = resolveRunningPhaseInfo(runningDetail, { UI_COPY: getUiCopy("zh"), localizeToolMeta });
  const infoJa = resolveRunningPhaseInfo(runningDetail, { UI_COPY: getUiCopy("ja"), localizeToolMeta });
  assert.equal(infoZh.toolName, "expose_port");
  assert.match(infoZh.toolDisplayName, /端口映射/);
  assert.match(infoZh.toolDescription, /localhost/);
  assert.match(infoJa.toolDisplayName, /ポート公開/);
  const barHtml = renderTimelineRunningBarMarkup(runningDetail, { UI_COPY: getUiCopy("zh"), localizeToolMeta });
  assert.match(barHtml, /端口映射/);

  const stepHtmlZh = renderToolStepMarkup(
    "sess-1",
    { stepKind: "tool", id: "st-1", name: "expose_port", variant: "others", inputPreview: "{\"port\":3000}", hasDetail: true },
    "k1",
    {
      UI_COPY: getUiCopy("zh"),
      ICONS: { chevronRight: ">" },
      toolVariantIcon: () => "",
      toolVerbLabel: () => "工具",
      localizeToolMeta,
      formatDurationMs: () => "",
      expandedStepDetails: new Set(["k1"]),
      stepDetailCache: new Map(),
      expandedCodeBlocks: new Set(),
      renderAnsiHtml: (s) => s,
    }
  );
  assert.match(stepHtmlZh, /tool-detail-desc/);
  assert.match(stepHtmlZh, /端口映射/);
});

test("long user message auto-collapse thresholds, stable keys, trilingual copy, and UI contracts", async () => {
  const {
    USER_MSG_COLLAPSE_MAX_LINES,
    USER_MSG_COLLAPSE_MAX_CHARS,
    analyzeUserMessageCollapse,
    shouldCollapseUserMessage,
    getUserMessageCollapseKey,
  } = await import("../src/ui/public/user-message-collapse.js");

  assert.equal(USER_MSG_COLLAPSE_MAX_LINES, 6);
  assert.equal(USER_MSG_COLLAPSE_MAX_CHARS, 380);

  assert.equal(shouldCollapseUserMessage(""), false);
  assert.equal(shouldCollapseUserMessage("short message"), false);
  assert.equal(shouldCollapseUserMessage("a\nb\nc\nd\ne\nf\n\n"), false);
  assert.equal(shouldCollapseUserMessage("a\nb\nc\nd\ne\nf\ng"), true);
  assert.equal(shouldCollapseUserMessage("x".repeat(380)), false);
  assert.equal(shouldCollapseUserMessage("x".repeat(381)), true);

  const crlfInfo = analyzeUserMessageCollapse("1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n");
  assert.equal(crlfInfo.lineCount, 7);
  assert.equal(crlfInfo.shouldCollapse, true);

  assert.equal(getUserMessageCollapseKey("s1", { seq: 12 }, 3), "s1::u::12");
  assert.equal(getUserMessageCollapseKey("s1", { _optimisticId: "opt_9" }, 3), "s1::uopt::opt_9");
  assert.equal(getUserMessageCollapseKey("s1", {}, 4), "s1::uidx::4");

  for (const loc of ["zh", "en", "ja"]) {
    const copy = getUiCopy(loc);
    assert.ok(copy?.session?.expandUserMessage, `${loc} missing session.expandUserMessage`);
    assert.ok(copy?.session?.collapseUserMessage, `${loc} missing session.collapseUserMessage`);
  }
  assert.notEqual(getUiCopy("zh").session.expandUserMessage, getUiCopy("en").session.expandUserMessage);
  assert.notEqual(getUiCopy("zh").session.expandUserMessage, getUiCopy("ja").session.expandUserMessage);

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "app.js"), "utf8");
  const shareSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "share.js"), "utf8");
  const cssSrc = readFileSync(path.join(repoRoot, "src", "ui", "public", "styles.css"), "utf8");

  assert.match(appSrc, /data-action="toggle-user-msg"/);
  assert.match(appSrc, /expandedUserMessages/);
  assert.match(shareSrc, /data-action="toggle-user-msg"/);
  assert.match(shareSrc, /expandedUserMessages/);
  assert.match(cssSrc, /\.turn-user-bubble\.is-collapsed\s+\.turn-user-body-wrap\s*\{/);
  assert.match(cssSrc, /\.turn-user-toggle\s*\{/);
});
