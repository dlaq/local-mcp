import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAntigravityAdapter } from "../../src/agents/providers/antigravity.js";
import * as providersEntry from "../../src/agents/providers.js";
import {
  commonBinDirs,
  createBinResolver,
  createMacQuarantineError,
  extractMacAppBundlePath,
  findBundledAppExecutable,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
  findExecutable,
  findNewestGlobFile,
  guardMacAppQuarantine,
  inspectMacAppQuarantine,
  isMacQuarantineUserApproved,
  isUuid,
  resolveCwdPath,
} from "../../src/agents/providers/bin-resolve.js";
import { CuaDriverClient } from "../../src/tools/desktop-cua.js";
import {
  createCliProcessCanceller,
  createCliProcessInspector,
  createWindowProbeState,
  execCliCommand,
  formatCuaDispatchResult,
  spawnAsyncCli,
} from "../../src/agents/providers/cli-runner.js";
import {
  buildAgentApiEnv,
  buildAgyArgs,
  captureTranscriptBaseline,
  hasDispatchBaseline,
  inferAntigravityState,
  isTranscriptStillAtBaseline,
  parseAgyStreamLine,
  readAntigravityDefaultPlanModel,
  readTranscriptTail,
} from "../../src/agents/providers/antigravity-transcript.js";
import { createCodexAdapter, parseCodexLine } from "../../src/agents/providers/codex.js";
import { checkClaudeErrorText, parseClaudeLine } from "../../src/agents/providers/claude.js";
import { parseGeminiLine } from "../../src/agents/providers/gemini.js";
import { createOpenCodeAdapter, parseOpenCodeLine } from "../../src/agents/providers/opencode.js";
import { createPiAdapter } from "../../src/agents/providers/pi.js";
import { getEngineModelCatalogSync } from "../../src/agents/model-catalog.js";
import { inspectPiAuth } from "../../src/agents/availability.js";
import { scanPiSessions } from "../../src/ui/sessions/pi.js";
import { parseCodeBuddyLine } from "../../src/agents/providers/workbuddy.js";
import {
  buildZCodeOverlayConfig,
  createZCodeAdapter,
  lookupZCodeSessionMeta,
  parseZCodeLine,
  prepareZCodeCliRuntime,
  supportsZCodeAppServer,
  syncZCodeTasksIndex,
} from "../../src/agents/providers/zcode.js";
import { resolveElectronNodeExecPath, shouldInjectElectronRunAsNode } from "../../src/agents/process-utils.js";
import { createAgentHub } from "../../src/agents/hub.js";
import { scanZCodeSessions } from "../../src/ui/sessions/zcode.js";
import {
  decodeBase64Url,
  encodeBase64Url,
  findDshSessionCanonicalId,
  mintDshAuthCookie,
  parseDshLine,
  readDshBrowserSessionSecret,
  resolveDshHome,
} from "../../src/agents/providers/dsh.js";
import { createDesktopIdeAdapter, discoveryProvider } from "../../src/agents/providers/desktop-ide.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-prov-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function createMemoryStore() {
  const tasks = new Map();
  const outputs = new Map();
  return {
    createTask(id, init = {}) {
      tasks.set(id, { taskId: id, status: "pending", ...init });
    },
    getTask(id) {
      return tasks.get(id) || null;
    },
    updateTask(id, patch) {
      const cur = tasks.get(id) || { taskId: id };
      tasks.set(id, { ...cur, ...patch });
    },
    appendTaskOutput(id, text) {
      outputs.set(id, `${outputs.get(id) || ""}${text}`);
    },
    getOutput(id) {
      return outputs.get(id) || "";
    },
  };
}

test("providers.js export completeness contract", () => {
  const expectedExports = [
    "isPidAlive",
    "killProcessTree",
    "isUuid",
    "findBundledCodexCandidates",
    "findBundledClaudeCandidates",
    "findBundledZCodeCandidates",
    "findBundledDshCandidates",
    "findBundledAppExecutable",
    "extractMacAppBundlePath",
    "inspectMacAppQuarantine",
    "createMacQuarantineError",
    "readAntigravityDefaultPlanModel",
    "buildAgentApiEnv",
    "createAntigravityAdapter",
    "createCodexAdapter",
    "createClaudeAdapter",
    "createGeminiCliAdapter",
    "createOpenCodeAdapter",
    "readDshBrowserSessionSecret",
    "mintDshAuthCookie",
    "createDshAdapter",
    "createWorkBuddyAdapter",
    "createZCodeAdapter",
    "createDesktopIdeAdapter",
    "discoveryProvider",
    "createDefaultProviders",
  ];

  for (const name of expectedExports) {
    assert.equal(typeof providersEntry[name], "function", `providers.js must export function ${name}`);
  }

  const map = providersEntry.createDefaultProviders({ homeDir: os.tmpdir(), env: {} });
  assert.ok(map instanceof Map);
  for (const engine of ["antigravity", "codex", "claude", "gemini", "opencode", "dsh", "workbuddy", "zcode", "cursor", "windsurf", "kimi", "qwen-code"]) {
    assert.ok(map.has(engine), `default providers should contain ${engine}`);
  }
});

test("bin-resolve handles UUIDs, newest glob sorting, bundled candidates, and executable lookup", async (t) => {
  const root = await makeTempDir(t);

  assert.equal(isUuid("9dc3b77d-89c9-432b-8cf0-14ae58a7c1bb"), true);
  assert.equal(isUuid("  9DC3B77D-89C9-432B-8CF0-14AE58A7C1BB  "), true);
  assert.equal(isUuid("not-a-uuid"), false);
  assert.equal(isUuid(null), false);

  assert.ok(Array.isArray(commonBinDirs()));
  assert.equal(resolveCwdPath(""), "");
  assert.ok(resolveCwdPath(root).length > 0);

  // Newest glob file selects lexicographically newest directory
  const appsRoot = path.join(root, "WindowsApps");
  await mkdir(path.join(appsRoot, "OpenAI.Codex_1.0.0_x64", "app", "resources"), { recursive: true });
  await mkdir(path.join(appsRoot, "OpenAI.Codex_2.5.0_x64", "app", "resources"), { recursive: true });
  const oldBin = path.join(appsRoot, "OpenAI.Codex_1.0.0_x64", "app", "resources", "codex.exe");
  const newBin = path.join(appsRoot, "OpenAI.Codex_2.5.0_x64", "app", "resources", "codex.exe");
  await writeFile(oldBin, "old", "utf8");
  await writeFile(newBin, "new", "utf8");
  assert.equal(findNewestGlobFile(appsRoot, "openai.codex_", ["app", "resources", "codex.exe"]), newBin);
  assert.equal(findNewestGlobFile(path.join(root, "missing"), "x", ["a"]), "");

  const codexWin = findBundledCodexCandidates({
    platform: "win32",
    home: root,
    env: { LOCALAPPDATA: path.join(root, "Local"), ProgramFiles: root },
  });
  assert.equal(codexWin[0], newBin);
  assert.ok(findBundledCodexCandidates({ platform: "darwin", home: root, env: {} }).some((p) => p.includes("Codex.app")));

  const claudeRoot = path.join(root, "Roaming", "Claude", "claude-code", "2.0.1");
  await mkdir(claudeRoot, { recursive: true });
  await writeFile(path.join(claudeRoot, "claude.exe"), "bin", "utf8");
  const claudeWin = findBundledClaudeCandidates({
    platform: "win32",
    home: root,
    env: { APPDATA: path.join(root, "Roaming") },
  });
  assert.equal(claudeWin[0], path.join(claudeRoot, "claude.exe"));

  const zcodeWin = findBundledZCodeCandidates({ platform: "win32", home: root, env: {} });
  assert.equal(zcodeWin.length, 3);
  assert.equal(findBundledDshCandidates({ platform: "linux", home: root, env: {} }).length, 0);
  assert.equal(findBundledDshCandidates({ platform: "darwin", home: root, env: {} }).length, 1);

  const zcodeExe = path.join(root, "ZCode", "ZCode.exe");
  await mkdir(path.dirname(zcodeExe), { recursive: true });
  await writeFile(zcodeExe, "exe", "utf8");
  assert.equal(findBundledAppExecutable("zcode", { platform: "win32", home: root, env: { ProgramFiles: root } }), zcodeExe);
  assert.equal(findExecutable(["definitely_missing_xyz_bin"], [zcodeExe]), zcodeExe);
  assert.equal(findExecutable(["definitely_missing_xyz_bin"], [path.join(root, "none.exe")]), "");

  const customResolver = createBinResolver({ findBinOverride: () => zcodeExe, names: ["zcode"], env: {}, home: root });
  assert.equal(customResolver().path, zcodeExe);
  const emptyNamesResolver = createBinResolver({ names: [], env: {}, home: root });
  assert.deepEqual(emptyNamesResolver(), { path: "", onPath: true });
});

test("bin-resolve macOS quarantine inspection, error construction, and CUA fallback", async () => {
  assert.equal(extractMacAppBundlePath("/Applications/My App.app/Contents/Resources/bin/cli"), "/Applications/My App.app");
  assert.equal(extractMacAppBundlePath("/Applications/Codex.app"), "/Applications/Codex.app");
  assert.equal(extractMacAppBundlePath("/usr/local/bin/codex"), "");

  assert.equal(inspectMacAppQuarantine("/Applications/Codex.app", { platform: "win32" }).quarantined, false);

  const hit = inspectMacAppQuarantine("/Applications/DeepSeek Harness.app/Contents/Resources/dsh", {
    platform: "darwin",
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/DeepSeek Harness.app") return "0181;65a1b2c3;Safari;UUID\n";
      throw new Error("missing");
    },
  });
  assert.equal(hit.quarantined, true);
  assert.equal(hit.appBundlePath, "/Applications/DeepSeek Harness.app");

  assert.equal(isMacQuarantineUserApproved("03c1;6b03980f;Chrome;11111111-1111-1111-1111-111111111111"), true);
  assert.equal(isMacQuarantineUserApproved("00c1;6b03980f;Safari;UUID"), true);
  assert.equal(isMacQuarantineUserApproved("0081;6b03980f;Chrome;UUID"), false);
  assert.equal(isMacQuarantineUserApproved("0381;6b03980f;Chrome;UUID"), false);
  assert.equal(isMacQuarantineUserApproved(""), false);

  const approved = inspectMacAppQuarantine("/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity", {
    platform: "darwin",
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/Antigravity.app") return "03c1;6b03980f;Chrome;UUID\n";
      throw new Error("missing");
    },
  });
  assert.equal(approved.quarantined, false);
  assert.equal(approved.appBundlePath, "/Applications/Antigravity.app");

  for (const unapprovedAttr of ["0081;6b03980f;Chrome;UUID\n", "0381;6b03980f;Chrome;UUID\n"]) {
    const blocked = inspectMacAppQuarantine("/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity", {
      platform: "darwin",
      execFileSyncFn: () => unapprovedAttr,
    });
    assert.equal(blocked.quarantined, true);
  }

  const err = createMacQuarantineError({
    engine: "codex",
    bin: "/Applications/Codex App.app/Contents/Resources/codex",
  });
  assert.equal(err.issue, "quarantined");
  assert.match(err.nextStep, /xattr -r -d com\.apple\.quarantine "\/Applications\/Codex App\.app"/);
  assert.match(err.nextStep, /npm i -g @openai\/codex/);

  await assert.rejects(
    () =>
      guardMacAppQuarantine({
        engine: "codex",
        bin: "/Applications/Codex.app/Contents/Resources/codex",
        checkQuarantine: () => ({ quarantined: true, appBundlePath: "/Applications/Codex.app" }),
        allowCuaFallback: false,
      }),
    (e) => e.issue === "quarantined"
  );

  // Unquarantined path proceeds cleanly
  const ok = await guardMacAppQuarantine({
    engine: "codex",
    bin: "/usr/local/bin/codex",
    checkQuarantine: () => ({ quarantined: false }),
  });
  assert.deepEqual(ok, { blocked: false, cuaResult: null });

  // 0081 / 0083 flags remain quarantined; 00c1 / 03c1 (QTN_FLAG_USER_APPROVED = 0x0040) are approved
  for (const blockedVal of ["0081;65f00000;Chrome;UUID", "0083;65f00000;Safari;UUID", "0181;65f00000;Safari;UUID"]) {
    assert.equal(isMacQuarantineUserApproved(blockedVal), false);
    const qRes = inspectMacAppQuarantine("/Applications/Antigravity.app/Contents/Resources/bin/agy", {
      platform: "darwin",
      execFileSyncFn: (_cmd, args) => {
        if (args[2] === "/Applications/Antigravity.app") return `${blockedVal}\n`;
        throw new Error("missing");
      },
    });
    assert.equal(qRes.quarantined, true);
    assert.equal(qRes.appBundlePath, "/Applications/Antigravity.app");
  }

  for (const approvedVal of ["00c1;65f00000;Finder;UUID", "03c1;65f00000;Chrome;UUID"]) {
    assert.equal(isMacQuarantineUserApproved(approvedVal), true);
    const appOk = inspectMacAppQuarantine("/Applications/Antigravity.app/Contents/Resources/bin/agy", {
      platform: "darwin",
      execFileSyncFn: (_cmd, args) => {
        if (args[2] === "/Applications/Antigravity.app") return `${approvedVal}\n`;
        throw new Error("missing");
      },
    });
    assert.equal(appOk.quarantined, false);
    assert.equal(appOk.appBundlePath, "/Applications/Antigravity.app");

    // Approved .app bundle passes even if a nested binary still retains unapproved 0081 flag
    const appOkWithStaleChild = inspectMacAppQuarantine("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh", {
      platform: "darwin",
      execFileSyncFn: (_cmd, args) => {
        if (args[2] === "/Applications/DeepSeek Harness.app") return `${approvedVal}\n`;
        return "0081;65f00000;Safari;UUID\n";
      },
    });
    assert.equal(appOkWithStaleChild.quarantined, false);
  }

  // Symlink resolving into .app bundle is detected instead of bypassed
  const symlinkMap = new Map([
    ["/usr/local/bin/agy", "/Applications/Antigravity.app/Contents/Resources/bin/agy"],
  ]);
  const mockRealpath = (p) => symlinkMap.get(p) || p;
  assert.equal(
    extractMacAppBundlePath("/usr/local/bin/agy", { realpathSyncFn: mockRealpath }),
    "/Applications/Antigravity.app"
  );
  const symlinkBlocked = inspectMacAppQuarantine("/usr/local/bin/agy", {
    platform: "darwin",
    realpathSyncFn: mockRealpath,
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/Antigravity.app") return "0083;65f00000;Chrome;UUID\n";
      throw new Error("missing");
    },
  });
  assert.equal(symlinkBlocked.quarantined, true);
  assert.equal(symlinkBlocked.appBundlePath, "/Applications/Antigravity.app");

  const symlinkApproved = inspectMacAppQuarantine("/usr/local/bin/agy", {
    platform: "darwin",
    realpathSyncFn: mockRealpath,
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/Antigravity.app") return "03c1;65f00000;Chrome;UUID\n";
      throw new Error("missing");
    },
  });
  assert.equal(symlinkApproved.quarantined, false);
  assert.equal(symlinkApproved.appBundlePath, "/Applications/Antigravity.app");

  // CuaDriverClient refuses to spawn quarantined CuaDriver.app and surfaces structured xattr remediation
  let cuaSpawned = 0;
  const quarantinedCuaClient = new CuaDriverClient({
    resolveBinary: () => "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
    checkQuarantine: (bin) =>
      inspectMacAppQuarantine(bin, {
        platform: "darwin",
        execFileSyncFn: () => "0081;65f00000;Safari;UUID\n",
      }),
    spawnFn: () => {
      cuaSpawned += 1;
      throw new Error("unexpected spawn");
    },
  });
  await assert.rejects(
    () => quarantinedCuaClient.ensureStarted(),
    (e) =>
      e.issue === "quarantined" &&
      e.engine === "cua-driver" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/CuaDriver\.app/.test(e.nextStep || "")
  );
  assert.equal(cuaSpawned, 0);
});

test("cli-runner executes commands, parses streaming stdout/stderr, handles non-zero exits, aborts, and timeouts", async () => {
  const res = await execCliCommand(process.execPath, ["-e", "console.log('ok-out'); console.error('ok-err');"]);
  assert.match(res.stdout, /ok-out/);
  assert.match(res.stderr, /ok-err/);

  await assert.rejects(() => execCliCommand(process.execPath, ["-e", "process.exit(3)"]), /Command failed|exited/);

  // 1. Streaming stdout + stderr line parsing + code 0 completion
  const store1 = createMemoryStore();
  store1.createTask("t1");
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: [
        "-e",
        "console.log(JSON.stringify({sid:'s-100'})); console.error('err-line'); console.log(JSON.stringify({msg:'hello world'}));",
      ],
      taskId: "t1",
      store: store1,
      parseStderr: true,
      parseLine: (line, state, stream) => {
        if (stream === "stderr" && line.includes("err-line")) {
          state.sawStderr = true;
          return;
        }
        try {
          const obj = JSON.parse(line);
          if (obj.sid) state.sessionId = obj.sid;
          if (obj.msg) state.finalMessage = obj.msg;
        } catch {}
      },
      onDone: resolve,
    });
  });
  const t1 = store1.getTask("t1");
  assert.equal(t1.status, "completed");
  assert.equal(t1.sessionId, "s-100");
  assert.equal(t1.result.summary, "hello world");
  assert.equal(store1.getOutput("t1"), "hello world");

  // 2. Non-zero exit code marks failed with exitCode data
  const store2 = createMemoryStore();
  store2.createTask("t2");
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: ["-e", "process.exit(7)"],
      taskId: "t2",
      store: store2,
      onDone: resolve,
    });
  });
  const t2 = store2.getTask("t2");
  assert.equal(t2.status, "failed");
  assert.equal(t2.error.data.exitCode, 7);

  // 3. abortError terminates child process cleanly
  const store3 = createMemoryStore();
  store3.createTask("t3");
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: ["-e", "console.log('FATAL_AUTH'); setTimeout(() => {}, 10000);"],
      taskId: "t3",
      store: store3,
      parseLine: (line, state) => {
        if (line.includes("FATAL_AUTH")) state.abortError = "auth required";
      },
      onDone: resolve,
    });
  });
  const t3 = store3.getTask("t3");
  assert.equal(t3.status, "failed");
  assert.equal(t3.statusMessage, "auth required");

  // 4. timeoutMs terminates long-running child process
  const store4 = createMemoryStore();
  store4.createTask("t4");
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: ["-e", "setTimeout(() => {}, 15000);"],
      taskId: "t4",
      store: store4,
      timeoutMs: 120,
      onDone: resolve,
    });
  });
  const t4 = store4.getTask("t4");
  assert.equal(t4.status, "failed");
  assert.match(t4.statusMessage, /timed out/i);

  // 5. Window probe state, inspector & canceller helpers
  const winState = createWindowProbeState("codex", {
    cuaClient: {
      callTool: async (name) => {
        if (name !== "list_windows") return { isError: true };
        return {
          content: [{ type: "text", text: JSON.stringify([{ title: "Codex", app_name: "Codex.exe", pid: 1234 }]) }],
        };
      },
    },
  });
  const refreshed = await winState.refresh({ force: true });
  assert.equal(refreshed.detected, true);
  assert.equal(winState.get().pid, 1234);

  const inspector = createCliProcessInspector("Demo CLI process");
  assert.deepEqual(await inspector({ status: "working", pid: 99999999 }), {
    status: "failed",
    statusMessage: "Demo CLI process exited unexpectedly",
    error: { code: -32000, message: "Demo CLI process is no longer running." },
  });
  assert.equal(await inspector({ status: "completed", pid: 99999999 }), null);

  const canceller = createCliProcessCanceller({ remoteStopFromPid: true });
  assert.deepEqual(await canceller({}), { processKilled: false, remoteStopSupported: false });
  assert.deepEqual(formatCuaDispatchResult({ output: "ok" }), {
    status: "completed",
    statusMessage: "ok",
    remoteStopSupported: false,
    transport: "cua_ui",
    foregroundVisible: true,
    initialOutput: "ok",
  });
});

test("antigravity-transcript pure logic covers plan model, env isolation, tail reading, state inference, and baseline tracking", async (t) => {
  const home = await makeTempDir(t);
  const agyDir = path.join(home, ".gemini", "antigravity");
  const convId = "11111111-2222-3333-4444-555555555555";
  const logsDir = path.join(agyDir, "brain", convId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  await writeFile(path.join(agyDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M99\n", "utf8");
  assert.equal(readAntigravityDefaultPlanModel(home), "MODEL_PLACEHOLDER_M99");

  const apiEnv = buildAgentApiEnv({ httpPort: 45123, csrfToken: "secret-csrf" });
  assert.equal(apiEnv.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:45123");
  assert.equal(apiEnv.ANTIGRAVITY_CSRF_TOKEN, "secret-csrf");

  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ type: "USER_INPUT", content: "Run check" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Initial reply", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );

  const tail1 = readTranscriptTail(convId, 10, path.join(agyDir, "brain"));
  assert.equal(tail1.lineCount, 2);
  assert.equal(tail1.plannerLineIndex, 1);

  const inferred1 = inferAntigravityState(tail1.entries, tail1.mtimeMs, Date.now());
  assert.equal(inferred1.status, "completed");
  assert.equal(inferred1.summary, "Initial reply");

  const askInferred = inferAntigravityState(
    [{ type: "PLANNER_RESPONSE", content: "Pick one?", tool_calls: [{ id: "q1", name: "ask_question" }] }],
    Date.now(),
    Date.now()
  );
  assert.equal(askInferred.status, "input_required");

  const now = Date.now();
  const baseline = captureTranscriptBaseline(convId, path.join(agyDir, "brain"), now);
  assert.equal(hasDispatchBaseline(baseline), true);
  assert.equal(isTranscriptStillAtBaseline(tail1, inferred1, baseline, now + 1000), true);

  // Append a new PLANNER_RESPONSE -> breaks baseline immediately
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ type: "USER_INPUT", content: "Run check" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Initial reply", tool_calls: [] }),
      JSON.stringify({ type: "USER_INPUT", content: "Follow up" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Second reply", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );
  const tail2 = readTranscriptTail(convId, 10, path.join(agyDir, "brain"));
  const inferred2 = inferAntigravityState(tail2.entries, tail2.mtimeMs, now + 2000);
  assert.equal(isTranscriptStillAtBaseline(tail2, inferred2, baseline, now + 2000), false);

  const st = { sessionId: "", finalMessage: "" };
  parseAgyStreamLine(JSON.stringify({ conversation_id: convId, step_update: { text_delta: "Hi " } }), st);
  parseAgyStreamLine(JSON.stringify({ delta: "there" }), st);
  assert.equal(st.sessionId, convId);
  assert.equal(st.finalMessage, "Hi there");

  const args = buildAgyArgs({ prompt: "hello", model: "pro", effort: "high", mode: "plan", cwd: "/tmp/proj" });
  assert.deepEqual(args.slice(0, 4), ["--output-format", "stream-json", "--mode", "plan"]);
  assert.equal(args.includes("--dangerously-skip-permissions"), false);
  assert.ok(args.includes("--add-dir"));
});

test("DSH helpers and per-adapter stream line parsers behave accurately", async (t) => {
  const home = await makeTempDir(t);
  const dshHome = path.join(home, ".dsh");
  await mkdir(dshHome, { recursive: true });
  assert.equal(resolveDshHome("", { home, env: {} }), dshHome);

  const rawSecret = Buffer.alloc(32, 0xab);
  const b64u = encodeBase64Url(rawSecret);
  assert.equal(decodeBase64Url(b64u).equals(rawSecret), true);
  assert.equal(decodeBase64Url("bad!padding"), null);

  await writeFile(
    path.join(dshHome, ".credentials.yaml"),
    `entries:\n  client-connection/browser-session:\n    payload:\n      secret: "${b64u}"\n`,
    "utf8"
  );
  const loadedSecret = readDshBrowserSessionSecret(dshHome);
  assert.ok(loadedSecret?.equals(rawSecret));

  const cookie = mintDshAuthCookie("127.0.0.1:8888", rawSecret, 1700000000000);
  const expectedPrefix = `dsh-auth-${encodeBase64Url(createHash("sha256").update("127.0.0.1:8888").digest())}=v1.`;
  assert.ok(cookie.startsWith(expectedPrefix));

  const sessDir = path.join(dshHome, "sessions", "ws1", "session-abc123");
  await mkdir(sessDir, { recursive: true });
  await writeFile(path.join(sessDir, "session.v4.jsonl.zstd"), "stub", "utf8");
  assert.equal(findDshSessionCanonicalId("abc123", dshHome, []), "session-abc123");

  // Stream line parsers across adapters
  const codexSt = { sessionId: "", finalMessage: "" };
  parseCodexLine(JSON.stringify({ thread_id: "thr-1", item: { type: "agent_message", text: "done" } }), codexSt);
  assert.deepEqual(codexSt, { sessionId: "thr-1", finalMessage: "done" });

  const claudeSt = { sessionId: "", finalMessage: "", abortError: "" };
  parseClaudeLine(JSON.stringify({ session_id: "cl-1", type: "assistant", message: { content: [{ type: "text", text: "reply" }] } }), claudeSt);
  assert.equal(claudeSt.sessionId, "cl-1");
  assert.equal(claudeSt.finalMessage, "reply");
  checkClaudeErrorText("Please run `claude login`", claudeSt);
  assert.match(claudeSt.abortError, /claude login/);

  const gemSt = { sessionId: "", finalMessage: "" };
  parseGeminiLine(JSON.stringify({ session_id: "gm-1", response: "gem-ok" }), gemSt);
  assert.deepEqual(gemSt, { sessionId: "gm-1", finalMessage: "gem-ok" });

  const ocSt = { sessionId: "", finalMessage: "" };
  parseOpenCodeLine(JSON.stringify({ sessionID: "oc-1", part: { text: "A" } }), ocSt);
  parseOpenCodeLine(JSON.stringify({ part: { text: "B" } }), ocSt);
  assert.deepEqual(ocSt, { sessionId: "oc-1", finalMessage: "AB" });

  const wbSt = { sessionId: "", finalMessage: "" };
  parseCodeBuddyLine(JSON.stringify({ session_id: "wb-1", type: "result", result: "wb-ok" }), wbSt);
  assert.deepEqual(wbSt, { sessionId: "wb-1", finalMessage: "wb-ok" });

  const zcSt = { sessionId: "", finalMessage: "", abortError: "" };
  parseZCodeLine(JSON.stringify({ sessionId: "zc-1", delta: { text: "hi" } }), zcSt);
  assert.equal(zcSt.sessionId, "zc-1");
  assert.equal(zcSt.finalMessage, "hi");
  parseZCodeLine(JSON.stringify({ type: "error", message: "429 rate limit" }), zcSt);
  parseZCodeLine(JSON.stringify({ type: "error", message: "429 rate limit" }), zcSt);
  parseZCodeLine(JSON.stringify({ type: "error", message: "429 rate limit" }), zcSt);
  assert.match(zcSt.abortError, /429/);

  const dshSt = { sessionId: "", finalMessage: "" };
  parseDshLine(JSON.stringify({ session_id: "dsh-1", result: "dsh-ok" }), dshSt);
  assert.deepEqual(dshSt, { sessionId: "dsh-1", finalMessage: "dsh-ok" });

  const disc = discoveryProvider("windsurf", path.join(home, ".windsurf"), []);
  const discProbe = disc.probe();
  assert.equal(discProbe.engine, "windsurf");
  assert.equal(discProbe.supportsPush, false);

  const ide = createDesktopIdeAdapter({ engine: "cursor", label: "Cursor", dataDir: home, cliNames: [] });
  assert.equal(ide.probe().engine, "cursor");
});

test("Antigravity cancel calls CancelCascadeInvocation via Connect-RPC, falls back to CancelCascade, and falls back to agentapi when daemon offline", async () => {
  const cascadeId = "11111111-2222-4333-8444-555555555555";
  const rpcCalls = [];
  const agentApiCalls = [];
  let invocationOk = true;
  let cancelOk = true;
  let hubOnline = true;

  const adapter = createAntigravityAdapter({
    findLsExe: () => "mock_language_server",
    findActiveHub: () => (hubOnline ? { httpPort: 45678, csrfToken: "csrf-stop" } : null),
    fetchImpl: async (url, init) => {
      const method = String(url).split("/").pop();
      rpcCalls.push({
        url,
        method,
        csrf: init?.headers?.["x-codeium-csrf-token"],
        body: JSON.parse(init?.body || "{}"),
      });
      if (method === "CancelCascadeInvocation" && !invocationOk) {
        return { ok: false, status: 404, text: async () => "Unimplemented" };
      }
      if (method === "CancelCascade" && !cancelOk) {
        return { ok: false, status: 500, text: async () => "Internal error" };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    execAgentApi: async (_file, args) => {
      agentApiCalls.push(args);
      return { stdout: "", stderr: "" };
    },
  });

  // 1. Primary path: CancelCascadeInvocation succeeds
  const res1 = await adapter.cancel({ sessionId: cascadeId, engine: "antigravity" }, "Stopped from Web UI");
  assert.deepEqual(res1, { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" });
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].method, "CancelCascadeInvocation");
  assert.equal(rpcCalls[0].csrf, "csrf-stop");
  assert.deepEqual(rpcCalls[0].body, { cascadeId });

  // 2. Fallback path: CancelCascadeInvocation fails -> calls CancelCascade with reason
  rpcCalls.length = 0;
  invocationOk = false;
  const res2 = await adapter.cancel({ sessionId: cascadeId, engine: "antigravity" }, "Emergency stop");
  assert.deepEqual(res2, { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" });
  assert.deepEqual(
    rpcCalls.map((c) => c.method),
    ["CancelCascadeInvocation", "CancelCascade"]
  );
  assert.deepEqual(rpcCalls[1].body, { cascadeId, reason: "Emergency stop" });

  // 3. Both Connect-RPC methods fail while daemon online -> falls back to agentapi send-message
  rpcCalls.length = 0;
  cancelOk = false;
  const res3 = await adapter.cancel({ sessionId: cascadeId, engine: "antigravity" }, "Stopped from Web UI");
  assert.deepEqual(res3, { processKilled: false, remoteStopSupported: false });
  assert.deepEqual(
    rpcCalls.map((c) => c.method),
    ["CancelCascadeInvocation", "CancelCascade"]
  );
  assert.equal(agentApiCalls.length, 1);
  assert.equal(agentApiCalls[0][1], "send-message");

  // 4. Daemon offline -> skips RPC and exits cleanly
  rpcCalls.length = 0;
  agentApiCalls.length = 0;
  hubOnline = false;
  const res4 = await adapter.cancel({ sessionId: cascadeId, engine: "antigravity" }, "Stopped from Web UI");
  assert.deepEqual(res4, { processKilled: false, remoteStopSupported: false });
  assert.equal(rpcCalls.length, 0);
  assert.equal(agentApiCalls.length, 0);
});

test("shouldInjectElectronRunAsNode and resolveElectronNodeExecPath handle macOS LSUIElement Helper and Windows", () => {
  assert.equal(shouldInjectElectronRunAsNode("/Applications/LocalMCP.app/Contents/MacOS/LocalMCP", {}), true);
  assert.equal(
    shouldInjectElectronRunAsNode(
      "/Applications/LocalMCP.app/Contents/Frameworks/LocalMCP Helper.app/Contents/MacOS/LocalMCP Helper",
      {}
    ),
    true
  );
  assert.equal(shouldInjectElectronRunAsNode("C:\\Users\\demo\\AppData\\Local\\Programs\\LocalMCP\\LocalMCP.exe", {}), true);
  assert.equal(shouldInjectElectronRunAsNode("/usr/local/bin/node", { electron: "45.6.0" }), true);
  assert.equal(shouldInjectElectronRunAsNode("/opt/homebrew/bin/node", { node: "26.3.0" }), false);

  const helperBin = "/Applications/LocalMCP.app/Contents/Frameworks/LocalMCP Helper.app/Contents/MacOS/LocalMCP Helper";
  assert.equal(
    resolveElectronNodeExecPath("/Applications/LocalMCP.app/Contents/MacOS/LocalMCP", {
      platform: "darwin",
      existsSyncFn: (p) => p === helperBin,
    }),
    helperBin
  );
  assert.equal(
    resolveElectronNodeExecPath(helperBin, {
      platform: "darwin",
      existsSyncFn: () => true,
    }),
    helperBin
  );
  assert.equal(
    resolveElectronNodeExecPath("C:\\LocalMCP\\LocalMCP.exe", {
      platform: "win32",
      existsSyncFn: () => true,
    }),
    "C:\\LocalMCP\\LocalMCP.exe"
  );
});

test("ZCode app-server overlay bridging, SQLite session lookup, tasks-index sync, and hub E2E dispatch/resume", async (t) => {
  const { existsSync, readFileSync, realpathSync, statSync } = await import("node:fs");
  const root = realpathSync(await makeTempDir(t));
  const home = path.join(root, "home");
  const projDir = path.join(root, "workspace-project");
  const draftDir = path.join(home, ".zcode", "workspace", "draft-b481554e-dd81-4993-b5e5-f314314ce60b");
  await mkdir(projDir, { recursive: true });
  await mkdir(draftDir, { recursive: true });

  // 1. Setup ZCode v2 config + provider_config + two cached builtin revisions
  const v2Dir = path.join(home, ".zcode", "v2");
  const rev10Dir = path.join(v2Dir, "runtime", "provider", "rev10");
  const rev52Dir = path.join(v2Dir, "runtime", "provider", "rev52");
  await mkdir(rev10Dir, { recursive: true });
  await mkdir(rev52Dir, { recursive: true });

  const builtinRev10 = path.join(rev10Dir, "zcode-builtin.json");
  const builtinRev52 = path.join(rev52Dir, "zcode-builtin.json");
  await writeFile(
    builtinRev10,
    JSON.stringify({
      revision: 10,
      config: { providerConfigRules: { templateRules: [{ templateId: "bigmodel-api", config: { builtinModelIds: ["GLM-5.2"] } }] } },
    })
  );
  await writeFile(
    builtinRev52,
    JSON.stringify({
      revision: 52,
      config: {
        providerConfigRules: {
          templateRules: [
            { templateId: "bigmodel-api", config: { builtinModelIds: ["GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"] } },
          ],
        },
        modelConfigRules: {
          modelRules: [
            { modelMatch: ".*", config: { optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"] } } } },
            { modelMatch: "(?:.*/)?glm[^/]*", config: { optionSpecs: { reasoningLevel: { values: ["low", "high", "max"] } } } },
          ],
        },
      },
    })
  );

  const originalProviderCfg = {
    schemaVersion: 1,
    config: {
      providerOrder: ["opencode-go-responses"],
      providerConfigRules: {
        providerRules: [
          { providerId: "opencode-go-responses", templateId: "opencode-go-responses", config: { access: { type: "api-key", apiKey: "oc_sk_exhausted" } } },
          { providerId: "account:bigmodel-individual-coding-plan" },
        ],
      },
      modelConfigRules: {},
    },
  };
  const providerCfgPath = path.join(v2Dir, "provider_config.json");
  await writeFile(providerCfgPath, JSON.stringify(originalProviderCfg, null, 2));
  await writeFile(
    path.join(v2Dir, "config.json"),
    JSON.stringify({
      provider: {
        "builtin:bigmodel-coding-plan": {
          enabled: true,
          options: {
            baseURL: "https://open.bigmodel.cn/api/anthropic",
            apiKey: "test-coding-plan-plaintext-key-1234567890abcdef",
          },
        },
      },
    })
  );

  // Verify native account-provider mode avoids writing API keys to disk and uses real account:* providerId
  const nativePrepared = prepareZCodeCliRuntime({
    bin: path.join(root, "zcode-app-server.cjs"),
    home,
    baseEnv: {},
    sessionModel: "account:bigmodel-individual-coding-plan/GLM-5.3-Flash",
    preferNativeAccountAuth: true,
  });
  assert.equal(nativePrepared.hasCustomEnv, true);
  assert.equal(nativePrepared.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, builtinRev52);
  assert.equal(nativePrepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, providerCfgPath);
  assert.deepEqual(nativePrepared.modelSelection, {
    providerId: "account:bigmodel-individual-coding-plan",
    modelId: "GLM-5.3-Flash",
    options: { reasoningLevel: "low" },
  });
  assert.equal(nativePrepared.desktopModel, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
  assert.equal(nativePrepared.accountAuth?.providerId, "account:bigmodel-individual-coding-plan");
  assert.equal(nativePrepared.accountAuth?.apiKey, "test-coding-plan-plaintext-key-1234567890abcdef");
  assert.match(nativePrepared.accountAuth?.updateParams?.basedOnZCodeBuiltinRevision || "", /^zcode-builtin:52:[a-f0-9]{64}$/);
  nativePrepared.cleanup();

  // Verify legacy CLI overlay mode still builds 0o600 temp overlay without touching original provider_config.json
  const prepared = prepareZCodeCliRuntime({
    bin: path.join(root, "zcode-app-server.cjs"),
    home,
    baseEnv: {},
    sessionModel: "account:bigmodel-individual-coding-plan/GLM-5.3-Flash",
    preferNativeAccountAuth: false,
  });
  assert.equal(prepared.hasCustomEnv, true);
  assert.equal(prepared.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, builtinRev52);
  assert.notEqual(prepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, providerCfgPath);
  assert.deepEqual(prepared.modelSelection, {
    providerId: "localmcp-coding-plan-cli",
    modelId: "GLM-5.3-Flash",
    options: { reasoningLevel: "low" },
  });
  assert.equal(prepared.desktopModel, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
  if (process.platform !== "win32") {
    assert.equal(statSync(prepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).mode & 0o777, 0o600);
  }
  const overlayDoc = JSON.parse(readFileSync(prepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, "utf8"));
  assert.equal(overlayDoc.config.providerOrder[0], "localmcp-coding-plan-cli");
  assert.deepEqual(overlayDoc.config.defaultModelSelection, {
    providerId: "localmcp-coding-plan-cli",
    modelId: "GLM-5.3-Flash",
    options: { reasoningLevel: "low" },
  });
  assert.equal(readFileSync(providerCfgPath, "utf8"), JSON.stringify(originalProviderCfg, null, 2));
  prepared.cleanup();
  assert.equal(existsSync(prepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE), false);

  // Verify buildZCodeOverlayConfig supports explicit reasoningLevel + effort matching
  const zaiBuilt = buildZCodeOverlayConfig({
    rawModel: "GLM-5.4",
    preferredEffort: "high",
    home,
    personalDoc: originalProviderCfg,
    builtinDoc: JSON.parse(readFileSync(builtinRev52, "utf8")),
  });
  assert.deepEqual(zaiBuilt.modelSelection, {
    providerId: "localmcp-coding-plan-cli",
    modelId: "GLM-5.4",
    options: { reasoningLevel: "high" },
  });

  // 2. Populate SQLite db.sqlite & tasks-index.sqlite (when node:sqlite is available)
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {}
  const existingSid = "session_d55e19e4dbc817154136863141565e04";
  if (DatabaseSync) {
    const cliDbDir = path.join(home, ".zcode", "cli", "db");
    await mkdir(cliDbDir, { recursive: true });
    const cliDb = new DatabaseSync(path.join(cliDbDir, "db.sqlite"));
    cliDb.exec(`
      CREATE TABLE session (id text primary key, project_id text not null, workspace_id text, parent_id text, slug text not null, directory text not null, path text, title text not null, version text not null, time_created integer not null, time_updated integer not null, time_archived integer, time_deleted integer, last_outcome text);
      CREATE TABLE message (id text primary key, session_id text not null, sequence integer not null, data text not null);
      CREATE TABLE part (id text primary key, message_id text not null, session_id text not null, sequence integer not null, data text not null);
    `);
    cliDb
      .prepare("INSERT INTO session (id, project_id, slug, directory, path, title, version, time_created, time_updated, last_outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(existingSid, "proj_draft", existingSid, draftDir, draftDir, "hi", "0.17.0", 1700000000000, 1700000001000, "completed");
    cliDb
      .prepare("INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)")
      .run(
        "m_timeline",
        existingSid,
        0,
        JSON.stringify({ role: "assistant", providerId: "localmcp-coding-plan-cli", modelId: "GLM-5.4", semantics: { origin: "system", kind: "timeline_event" } })
      );
    cliDb
      .prepare("INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)")
      .run("p_timeline", "m_timeline", existingSid, 0, JSON.stringify({ type: "timeline", timelineType: "model_change" }));
    cliDb
      .prepare("INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)")
      .run(
        "m_hidden",
        existingSid,
        1,
        JSON.stringify({ role: "user", metadata: { source: "agent_listing_delta", visibility: "model-only" }, semantics: { origin: "agent_runtime", kind: "system_reminder", uiVisibility: "hidden" } })
      );
    cliDb
      .prepare("INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)")
      .run("p_hidden", "m_hidden", existingSid, 0, JSON.stringify({ type: "text", text: "Available agent types for the Agent tool: hidden" }));
    cliDb
      .prepare("INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)")
      .run(
        "m_real",
        existingSid,
        2,
        JSON.stringify({ role: "assistant", providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.3-Flash", time: { created: 1700000001000 } })
      );
    cliDb
      .prepare("INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)")
      .run("p_real", "m_real", existingSid, 0, JSON.stringify({ type: "text", text: "Hello from ZCode 0.17" }));
    cliDb.close();

    const scannedDetails = scanZCodeSessions(home, `zcode:${existingSid}`, { inboxRoot: "" });
    assert.equal(scannedDetails[0]?.preview, "Hello from ZCode 0.17");
    assert.equal(scannedDetails[0]?.usage?.model, "GLM-5.3-Flash");
    assert.ok(!JSON.stringify(scannedDetails[0]?.timeline || []).includes("Available agent types"));

    const tasksDb = new DatabaseSync(path.join(v2Dir, "tasks-index.sqlite"));
    tasksDb.exec(`
      CREATE TABLE project_roots (project_id TEXT NOT NULL, root_path TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, is_primary INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, root_path));
      CREATE TABLE tasks (workspace_key TEXT NOT NULL, workspace_path TEXT NOT NULL, task_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', task_status TEXT, provider TEXT, mode TEXT NOT NULL DEFAULT 'build', model TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_unread_at INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, title_overridden INTEGER NOT NULL DEFAULT 0, meta_json TEXT NOT NULL DEFAULT '{}', searchable_text TEXT NOT NULL DEFAULT '', host_id TEXT, root_path TEXT, project_id TEXT, cli_title TEXT, handoff_pending INTEGER NOT NULL DEFAULT 0, cli_title_source TEXT, cli_created_at INTEGER, cli_updated_at INTEGER, cli_last_outcome TEXT, cli_deleted INTEGER, PRIMARY KEY (workspace_key, task_id));
    `);
    tasksDb.prepare("INSERT INTO project_roots (project_id, root_path) VALUES (?, ?)").run("proj-uuid-1", projDir);
    tasksDb
      .prepare(
        "INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status, provider, mode, model, created_at, updated_at, meta_json, searchable_text, host_id, root_path, cli_title, cli_title_source, cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        draftDir,
        draftDir,
        existingSid,
        "hi",
        "completed",
        "glm",
        "yolo",
        "account:bigmodel-individual-coding-plan/GLM-5.3-Flash",
        1700000000000,
        1700000001000,
        JSON.stringify({ taskId: existingSid, model: "account:bigmodel-individual-coding-plan/GLM-5.3-Flash", status: "completed" }),
        "hi",
        "local",
        draftDir,
        "hi",
        "generated",
        1700000000000,
        1700000001000,
        "completed",
        0
      );
    tasksDb.close();

    const meta = lookupZCodeSessionMeta(home, existingSid);
    assert.equal(meta?.workspacePath, draftDir);
    assert.equal(meta?.model, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
    assert.equal(meta?.mode, "yolo");
  }

  // 3. Create mock ZCode app-server script (NDJSON RPC matching real zcode.cjs 0.17.0)
  const rpcLogPath = path.join(root, "app-server-rpc.jsonl");
  const mockAppServerPath = path.join(root, "zcode-app-server.cjs");
  await writeFile(
    mockAppServerPath,
    [
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      `const logFile = ${JSON.stringify(rpcLogPath)};`,
      "if (args[0] !== 'app-server' || !args.includes('--stdio')) { process.exit(2); }",
      "let buf = '';",
      "let waitingPrefId = null;",
      "let pendingCreateOrResume = null;",
      "let waitingAuthId = null;",
      "let pendingSend = null;",
      "const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  const lines = buf.split(/\\r?\\n/);",
      "  buf = lines.pop() ?? '';",
      "  for (const line of lines) {",
      "    if (!line.trim()) continue;",
      "    const msg = JSON.parse(line);",
      "    fs.appendFileSync(logFile, JSON.stringify({ msg, hasBuiltin: Boolean(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE), hasPersonal: Boolean(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) }) + '\\n');",
      "    if (waitingPrefId && msg.id === waitingPrefId && msg.result) {",
      "      const req = pendingCreateOrResume;",
      "      waitingPrefId = null; pendingCreateOrResume = null;",
      "      if (req.method === 'session/create') {",
      "        write({ id: req.id, result: { session: { sessionId: req.params.sessionId || 'session_0123456789abcdef0123456789abcdef', workspace: req.params.workspace, model: req.params.model }, messages: [] } });",
      "      } else {",
      "        write({ id: req.id, result: { session: { sessionId: req.params.sessionId, workspace: req.params.workspace, model: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'low' } } }, messages: [] } });",
      "      }",
      "      continue;",
      "    }",
      "    if (waitingAuthId && msg.id === waitingAuthId && msg.result) {",
      "      const req = pendingSend;",
      "      waitingAuthId = null; pendingSend = null;",
      "      const okKey = Boolean(msg.result.headersApplied && msg.result.requestAuth?.apiKey);",
      "      const reply = (okKey ? 'ZCode reply [' : 'ERR [') + (req.params.modelSelection?.providerId || 'none') + '/' + (req.params.modelSelection?.modelId || 'none') + ']: ' + req.params.content.split('\\n').pop();",
      "      write({ method: 'session/event', params: { type: 'part.delta', payload: { messageId: 'm1', partId: 'p1', field: 'text', delta: reply } } });",
      "      write({ method: 'session/event', params: { type: 'turn.completed', payload: { response: reply, tokenCount: 12, toolCallCount: 0, duration: 50 } } });",
      "      write({ method: 'state.updated', params: { type: 'state.updated', scope: 'session', sessionId: req.params.sessionId, revision: 3, reason: 'prompt_completed', patch: { status: 'idle' } } });",
      "      continue;",
      "    }",
      "    if (msg.method === 'provider/updateAccountConfig') {",
      "      write({ id: msg.id, result: { receivedRevision: msg.params.revision, providerCount: Object.keys(msg.params.providers || {}).length, status: 'received' } });",
      "    } else if (msg.method === 'session/create' || msg.method === 'session/resume') {",
      "      waitingPrefId = 'srv-pref-' + msg.id;",
      "      pendingCreateOrResume = msg;",
      "      write({ id: waitingPrefId, method: 'session/requestRuntimePreferences', params: { sessionId: msg.params.sessionId || 'new', scope: 'runtime-materialization' } });",
      "    } else if (msg.method === 'session/setModel') {",
      "      write({ id: msg.id, result: { ok: true } });",
      "    } else if (msg.method === 'session/subscribe') {",
      "      write({ id: msg.id, result: { sessionId: msg.params.sessionId, eventSeq: 0, events: [] } });",
      "    } else if (msg.method === 'session/send') {",
      "      write({ id: msg.id, result: { accepted: true, sessionId: msg.params.sessionId, stateRevision: 2 } });",
      "      waitingAuthId = 'srv-auth-' + msg.id;",
      "      pendingSend = msg;",
      "      write({ id: waitingAuthId, method: 'interaction/requestProviderRuntimeHeaders', params: { requestId: 'r1', sessionId: msg.params.sessionId, workspace: { workspaceKey: '/', workspacePath: '/' }, modelSelection: msg.params.modelSelection, providerId: msg.params.modelSelection?.providerId, reason: 'model_request' } });",
      "    } else if (msg.method === 'session/close') {",
      "      write({ id: msg.id, result: { closed: true } });",
      "    }",
      "  }",
      "});",
      "process.stdin.on('end', () => process.exit(0));",
    ].join("\n")
  );
  assert.equal(supportsZCodeAppServer(mockAppServerPath), true);

  const mockCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return { structuredContent: { windows: [{ window_id: 1, pid: 9999, app_name: "ZCode", title: "ZCode", is_on_screen: true }] } };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const zcode = createZCodeAdapter({
    findBin: () => mockAppServerPath,
    homeDir: home,
    env: {},
    cuaClient: mockCua,
  });
  const hub = createAgentHub({
    baseDir: path.join(root, "hub"),
    defaultCwd: projDir,
    homeDir: home,
    providers: new Map([["zcode", zcode]]),
  });

  // 4. Verify listAgents reports zcode_cli (not cua_ui) even when ZCode Desktop window is open
  if (DatabaseSync) {
    const listed = await hub.listAgents({ engine: "zcode" });
    const entry = listed.discoveredSessions.find((s) => s.sessionId === existingSid);
    assert.ok(entry, "existing SQLite session should be discovered");
    assert.equal(entry.transport, "zcode_cli");
  }

  // 5. New session dispatch via app-server --stdio inherits recent Desktop model (GLM-5.3-Flash) with native account provider
  const created = await hub.dispatchTask({ engine: "zcode", prompt: "hi new", cwd: projDir, wait_seconds: 5 });
  assert.equal(created.transport, "zcode_cli");
  assert.equal(created.task.status, "completed");
  assert.match(created.task.sessionId, /^session_[0-9a-f]{32}$/);
  assert.equal(
    created.task.result.summary,
    `ZCode reply [account:bigmodel-individual-coding-plan/${DatabaseSync ? "GLM-5.3-Flash" : "GLM-5.4"}]: hi new`
  );

  // 6. Existing draft session dispatch WITHOUT cwd auto-resolves draftDir + native account:bigmodel-individual-coding-plan
  if (DatabaseSync) {
    const resumed = await hub.dispatchTask({ target: `zcode:${existingSid}`, prompt: "hi draft", wait_seconds: 5 });
    assert.equal(resumed.transport, "zcode_cli");
    assert.equal(resumed.cwd, draftDir);
    assert.equal(resumed.task.status, "completed");
    assert.equal(resumed.task.sessionId, existingSid);
    assert.equal(resumed.task.result.summary, "ZCode reply [account:bigmodel-individual-coding-plan/GLM-5.3-Flash]: hi draft");

    const logRows = readFileSync(rpcLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const acctCall = logRows.find((r) => r.msg.method === "provider/updateAccountConfig");
    assert.ok(acctCall, "provider/updateAccountConfig should be sent before session/create or session/resume");
    assert.equal(acctCall.msg.params.states["account:bigmodel-individual-coding-plan"].current, true);
    const resumeCall = logRows.find((r) => r.msg.method === "session/resume");
    assert.equal(resumeCall.msg.params.workspace.workspacePath, draftDir);
    assert.equal(resumeCall.hasBuiltin, true);
    assert.equal(resumeCall.hasPersonal, true);
    // Restored model already matched native account selection -> no redundant session/setModel
    const setModelCall = logRows.find((r) => r.msg.method === "session/setModel");
    assert.equal(setModelCall, undefined);

    // Verify tasks-index.sqlite has the new session bound to proj-uuid-1 AND native account model on both
    const verifyDb = new DatabaseSync(path.join(v2Dir, "tasks-index.sqlite"), { readOnly: true });
    const newRow = verifyDb.prepare("SELECT task_id, project_id, model, task_status FROM tasks WHERE task_id = ?").get(created.task.sessionId);
    assert.equal(newRow.project_id, "proj-uuid-1");
    assert.equal(newRow.model, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
    assert.equal(newRow.task_status, "completed");
    const oldRow = verifyDb.prepare("SELECT model, task_status, searchable_text FROM tasks WHERE task_id = ?").get(existingSid);
    assert.equal(oldRow.model, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
    assert.equal(oldRow.task_status, "completed");
    assert.match(oldRow.searchable_text, /hi draft/);
    verifyDb.close();
  }
});

test("spawnAsyncCli and zcode app-server stream redacted logs to ~/.local-mcp/logs/tasks/<taskId>.log in real time and readTaskLogTail captures exit/cancel tails", async (t) => {
  const { readTaskLogTail, resolveTaskLogPath } = await import("../../src/agents/task-log.js");
  const { AgentStore } = await import("../../src/agents/store.js");
  const { existsSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");

  const tempRoot = await makeTempDir(t);
  const homeDir = path.join(tempRoot, "home");
  const store = new AgentStore(path.join(tempRoot, "hub"), { homeDir });
  const task = store.createTask({
    engine: "codex",
    prompt: "stream test",
    cwd: tempRoot,
    status: "working",
  });
  const expectedLogPath = path.join(homeDir, ".local-mcp", "logs", "tasks", `${task.taskId}.log`);
  assert.equal(resolveTaskLogPath({ taskId: task.taskId, store }), expectedLogPath);

  const markerFile = path.join(tempRoot, "started.flag");
  const scriptPath = path.join(tempRoot, "stream-worker.cjs");
  writeFileSync(
    scriptPath,
    [
      "const fs = require('node:fs');",
      `const marker = ${JSON.stringify(markerFile)};`,
      "console.log(JSON.stringify({ thread_id: 'thr_log_1', message: 'working chunk' }));",
      "console.error('stderr token=Bearer topsecret12345 sk-abc1234567890123456');",
      "fs.writeFileSync(marker, '1');",
      "setTimeout(() => { console.log('final out line'); process.exit(42); }, 150);",
    ].join("\n"),
    "utf8"
  );

  let exitPromiseResolve;
  const exitPromise = new Promise((r) => {
    exitPromiseResolve = r;
  });

  const child = spawnAsyncCli({
    bin: process.execPath,
    args: [scriptPath, "--api-key=secret-cli-val"],
    cwd: tempRoot,
    taskId: task.taskId,
    store,
    onDone: (code) => exitPromiseResolve(code),
  });
  assert.ok(child.pid > 0);

  // Wait until child wrote live output & marker WHILE STILL RUNNING -> verify log already streamed to disk!
  for (let i = 0; i < 60; i += 1) {
    if (existsSync(markerFile) && existsSync(expectedLogPath)) {
      const midText = readFileSync(expectedLogPath, "utf8");
      if (midText.includes("working chunk") && midText.includes("[stderr]")) break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }

  const storedDuringRun = store.getTask(task.taskId);
  assert.equal(storedDuringRun.logPath, expectedLogPath);
  const liveDiskContent = readFileSync(expectedLogPath, "utf8");
  assert.match(liveDiskContent, /\[start\]/);
  assert.match(liveDiskContent, /\[cmd\]/);
  assert.match(liveDiskContent, /--api-key=\[REDACTED\]/);
  assert.match(liveDiskContent, /\[stdout\].*working chunk/);
  assert.match(liveDiskContent, /\[stderr\] stderr token=/);
  assert.ok(!liveDiskContent.includes("topsecret12345"));
  assert.ok(!liveDiskContent.includes("sk-abc1234567890123456"));
  assert.ok(!liveDiskContent.includes("secret-cli-val"));

  const exitCode = await exitPromise;
  assert.equal(exitCode, 42);
  const finalTask = store.getTask(task.taskId);
  assert.equal(finalTask.status, "failed");
  assert.equal(finalTask.logPath, expectedLogPath);
  const finalDiskContent = readFileSync(expectedLogPath, "utf8");
  assert.match(finalDiskContent, /\[exit\] code=42/);

  const tail = readTaskLogTail(expectedLogPath, { maxLines: 4 });
  assert.match(tail, /final out line/);
  assert.match(tail, /\[exit\] code=42/);

  t.after(() => {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });
});

test("Codex app-server persistent bidirectional RPC streams deltas, bridges approvals, steers mid-turn, and closes cleanly", async (t) => {
  const { spawn } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const dir = await makeTempDir(t);
  const codexHome = path.join(dir, ".codex");
  await mkdir(codexHome, { recursive: true });
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test-codex-rpc" }));

  const mockAppServerJs = path.join(dir, "mock-codex-app-server.mjs");
  const decisionLogPath = path.join(dir, "decisions.json");
  await writeFile(
    mockAppServerJs,
    [
      'import { writeFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const decPath = ${JSON.stringify(decisionLogPath)};`,
      "const recorded = { methods: [], decisions: [], steered: [] };",
      'const save = () => writeFileSync(decPath, JSON.stringify(recorded), "utf8");',
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "let activeTurn = '';",
      "rl.on('line', (line) => {",
      "  const trimmed = line.trim();",
      "  if (!trimmed) return;",
      "  const msg = JSON.parse(trimmed);",
      "  if (msg.method) {",
      "    recorded.methods.push(msg.method);",
      "    save();",
      "    if (msg.method === 'initialize') {",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-mock/1.0' } }) + '\\n');",
      "    } else if (msg.method === 'thread/start') {",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_rpc_01' } } }) + '\\n');",
      "    } else if (msg.method === 'turn/start') {",
      "      activeTurn = 'turn_rpc_01';",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: activeTurn } } }) + '\\n');",
      "      setTimeout(() => {",
      "        process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_rpc_01', turnId: activeTurn, delta: 'Checking... ' } }) + '\\n');",
      "        process.stdout.write(JSON.stringify({ id: 901, method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd_1', threadId: 'thr_rpc_01', turnId: activeTurn, command: 'npm test', reason: 'Verify fix' } }) + '\\n');",
      "      }, 25);",
      "    } else if (msg.method === 'turn/steer') {",
      "      recorded.steered.push(msg.params);",
      "      save();",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: activeTurn } } }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_rpc_01', turnId: activeTurn, delta: 'Steered & Done.' } }) + '\\n');",
      "      setTimeout(() => {",
      "        process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr_rpc_01', turn: { id: activeTurn, status: 'completed' } } }) + '\\n');",
      "      }, 20);",
      "    }",
      "  } else if (msg.id === 901) {",
      "    recorded.decisions.push(msg.result);",
      "    save();",
      "    process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_rpc_01', turnId: activeTurn, delta: 'Approved!' } }) + '\\n');",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const codex = createCodexAdapter({
    findBin: () => mockAppServerJs,
    homeDir: dir,
    env: { CODEX_HOME: codexHome, OPENAI_API_KEY: "sk-test-codex-rpc" },
    appServer: true,
    spawnAppServer: ({ cwd, env }) =>
      spawn(process.execPath, [mockAppServerJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });

  assert.equal(codex.probe().transport, "codex_app_server");
  assert.equal(codex.probe().queueSupported, true);

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["codex", codex]]),
  });
  t.after(async () => {
    await hub.close();
  });

  const dispatched = await hub.dispatchTask({
    engine: "codex",
    prompt: "Run checks",
    cwd: dir,
    wait_seconds: 1,
  });
  assert.equal(dispatched.transport, "codex_app_server");
  assert.equal(dispatched.task.sessionId, "thr_rpc_01");

  let pausedTask = null;
  for (let i = 0; i < 60; i += 1) {
    const tView = hub.store.getTask(dispatched.task.taskId);
    if (tView?.status === "input_required") {
      pausedTask = tView;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(pausedTask, "Expected Codex task to pause at input_required for approval");
  assert.equal(pausedTask.inputRequests?.acp_permission?.command, "npm test");

  const permRes = await hub.respondToAcpPermission({
    taskId: pausedTask.taskId,
    allow: true,
  });
  assert.equal(permRes.ok, true);

  for (let i = 0; i < 40; i += 1) {
    const cur = hub.store.getTask(pausedTask.taskId);
    if (cur?.status === "working" && String(cur.output || "").includes("Approved!")) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const steerRes = await hub.dispatchTask({
    target: "codex:thr_rpc_01",
    prompt: "wrap up now",
    cwd: dir,
  });
  assert.equal(steerRes.transport, "codex_app_server");

  let finalTask = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = hub.store.getTask(pausedTask.taskId);
    if (cur?.status === "completed") {
      finalTask = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(finalTask, "Expected turn/completed to finish task");
  const codexOutput = hub.store.readTaskOutput(pausedTask.taskId).text;
  assert.match(codexOutput, /Checking\.\.\..*Approved!.*Steered & Done\./);
  assert.match(finalTask.result?.summary || "", /Checking\.\.\..*Approved!.*Steered & Done\./);

  const recorded = JSON.parse(readFileSync(decisionLogPath, "utf8"));
  assert.deepEqual(recorded.decisions, [{ decision: "accept" }]);
  assert.equal(recorded.steered.length, 1);
  assert.equal(recorded.steered[0].threadId, "thr_rpc_01");
});

test("OpenCode persistent SSE runtime streams /event deltas, bridges /permission/:id/reply, and completes on idle", async (t) => {
  const http = await import("node:http");
  const dir = await makeTempDir(t);
  let sseResRef = null;
  const recordedReplies = [];

  const srv = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (req.method === "GET" && urlPath === "/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("data: {\"type\":\"server.connected\"}\n\n");
      sseResRef = res;
      req.on("close", () => {
        if (sseResRef === res) sseResRef = null;
      });
      return;
    }
    if (req.method === "POST" && urlPath === "/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ses_sse_01" }));
      return;
    }
    if (req.method === "POST" && urlPath === "/session/ses_sse_01/prompt_async") {
      res.writeHead(204).end();
      setTimeout(() => {
        if (!sseResRef) return;
        sseResRef.write(
          `data: ${JSON.stringify({ type: "message.part.delta", properties: { sessionID: "ses_sse_01", delta: "Analyzing... ", field: "text" } })}\n\n`
        );
        sseResRef.write(
          `data: ${JSON.stringify({ type: "permission.asked", properties: { id: "perm_oc_1", sessionID: "ses_sse_01", permission: "edit", title: "Write src/app.js", patterns: ["src/app.js"] } })}\n\n`
        );
      }, 25);
      return;
    }
    if (req.method === "POST" && urlPath === "/permission/perm_oc_1/reply") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        recordedReplies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => {
          if (!sseResRef) return;
          sseResRef.write(
            `data: ${JSON.stringify({ type: "message.part.updated", properties: { part: { id: "p1", sessionID: "ses_sse_01", type: "text", text: "Done editing." } } })}\n\n`
          );
          sseResRef.write(
            `data: ${JSON.stringify({ type: "session.status", properties: { sessionID: "ses_sse_01", status: { type: "idle" } } })}\n\n`
          );
        }, 20);
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => {
    try { sseResRef?.end?.(); } catch {}
    srv.closeAllConnections?.();
    srv.close();
  });

  const opencode = createOpenCodeAdapter({
    findBin: () => "opencode",
    homeDir: dir,
    env: { OPENCODE_API_KEY: "sk-test-oc" },
    probeServer: async () => baseUrl,
    sse: true,
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["opencode", opencode]]),
  });
  t.after(async () => {
    await hub.close();
  });

  const launched = await hub.dispatchTask({
    engine: "opencode",
    prompt: "Patch app.js",
    cwd: dir,
  });
  assert.equal(launched.transport, "opencode_http");
  assert.equal(launched.task.sessionId, "ses_sse_01");

  let paused = null;
  for (let i = 0; i < 60; i += 1) {
    const tView = hub.store.getTask(launched.task.taskId);
    if (tView?.status === "input_required") {
      paused = tView;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(paused, "Expected OpenCode SSE permission.asked to pause task");
  assert.equal(paused.inputRequests?.acp_permission?.requestId, "perm_oc_1");

  const resolved = await hub.respondToAcpPermission({ taskId: paused.taskId, allow: true });
  assert.equal(resolved.ok, true);

  let finished = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = hub.store.getTask(paused.taskId);
    if (cur?.status === "completed") {
      finished = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(finished, "Expected OpenCode session.status idle to complete task");
  const ocOutput = hub.store.readTaskOutput(paused.taskId).text;
  assert.match(ocOutput, /Analyzing\.\.\.\s*Done editing\./);
  assert.match(finished.result?.summary || "", /Analyzing\.\.\.\s*Done editing\./);
  assert.deepEqual(recordedReplies, [{ reply: "once" }]);
});

test("Pi persistent --mode rpc provider, extension UI confirmation, session scanner, auth, and model catalog work end-to-end", async (t) => {
  const { spawn } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const dir = await makeTempDir(t);
  const piAgentDir = path.join(dir, ".pi", "agent");
  const piSessDir = path.join(piAgentDir, "sessions", "proj-a");
  await mkdir(piSessDir, { recursive: true });
  await writeFile(path.join(piAgentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-pi-test" } }));
  await writeFile(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" })
  );
  await writeFile(
    path.join(piAgentDir, "models.json"),
    JSON.stringify({ providers: { openai: { models: [{ id: "gpt-5.4", name: "GPT 5.4" }] } } })
  );
  await writeFile(
    path.join(piSessDir, "2026-12-12_pi_hist_01.jsonl"),
    [
      JSON.stringify({ type: "session", id: "pi_hist_01", cwd: dir, timestamp: "2026-12-12T10:00:00Z" }),
      JSON.stringify({ type: "message", timestamp: "2026-12-12T10:00:01Z", message: { role: "user", content: "Inspect Pi repo" } }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-12T10:00:02Z",
        message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Inspected." }] },
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  assert.equal(inspectPiAuth({ home: dir, env: {} }).loggedIn, true);
  const scanned = scanPiSessions(dir, "pi:pi_hist_01");
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0].id, "pi:pi_hist_01");
  assert.equal(scanned[0].title, "Inspect Pi repo");
  assert.ok(scanned[0].timeline.length >= 2);
  const cat = getEngineModelCatalogSync({ homeDir: dir });
  assert.equal(cat.pi.defaultModel, "anthropic/claude-sonnet-4-5");
  assert.ok(cat.pi.models.some((m) => m.id === "openai/gpt-5.4"));

  const mockPiJs = path.join(dir, "mock-pi-rpc.mjs");
  const uiReplyPath = path.join(dir, "pi-ui-reply.json");
  await writeFile(
    mockPiJs,
    [
      'import { writeFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const replyFile = ${JSON.stringify(uiReplyPath)};`,
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "const steered = [];",
      "rl.on('line', (line) => {",
      "  const trimmed = line.trim();",
      "  if (!trimmed) return;",
      "  const msg = JSON.parse(trimmed);",
      "  if (msg.type === 'get_state') {",
      "    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'get_state', success: true, data: { sessionId: 'pi_live_01', thinkingLevel: 'medium', isStreaming: false, isCompacting: false, messageCount: 0, pendingMessageCount: 0 } }) + '\\n');",
      "  } else if (msg.type === 'prompt') {",
      "    process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { agentInvoked: true } }) + '\\n');",
      "    setTimeout(() => {",
      "      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Pi working... ' } }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'ui_confirm_1', method: 'confirm', title: 'Apply change?', message: 'Confirm Pi extension action' }) + '\\n');",
      "    }, 20);",
      "  } else if (msg.type === 'extension_ui_response') {",
      "    writeFileSync(replyFile, JSON.stringify({ response: msg, steered }), 'utf8');",
      "    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Confirmed!' } }) + '\\n');",
      "  } else if (msg.type === 'steer') {",
      "    steered.push(msg.message);",
      "    writeFileSync(replyFile, JSON.stringify({ steered }), 'utf8');",
      "    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'steer', success: true }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Steered!' } }) + '\\n');",
      "    setTimeout(() => process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\\n'), 20);",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const pi = createPiAdapter({
    findBin: () => mockPiJs,
    homeDir: dir,
    env: {},
    spawnRpc: ({ cwd, env }) =>
      spawn(process.execPath, [mockPiJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });

  assert.equal(pi.probe().transport, "pi_rpc");
  assert.equal(pi.probe().queueSupported, true);

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["pi", pi]]),
  });
  t.after(async () => {
    await hub.close();
  });

  const started = await hub.dispatchTask({ engine: "pi", prompt: "Audit codebase", cwd: dir });
  assert.equal(started.transport, "pi_rpc");
  assert.equal(started.task.sessionId, "pi_live_01");

  let uiPaused = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = hub.store.getTask(started.task.taskId);
    if (cur?.status === "input_required") {
      uiPaused = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(uiPaused, "Expected extension_ui_request confirm to pause Pi task");

  const okReply = await hub.respondToAcpPermission({ taskId: uiPaused.taskId, allow: true });
  assert.equal(okReply.ok, true);

  for (let i = 0; i < 40; i += 1) {
    const cur = hub.store.getTask(uiPaused.taskId);
    const out = hub.store.readTaskOutput(uiPaused.taskId).text;
    if (cur?.status === "working" && out.includes("Confirmed!")) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const steered = await hub.dispatchTask({ target: "pi:pi_live_01", prompt: "Focus on tests", cwd: dir });
  assert.equal(steered.transport, "pi_rpc");

  let done = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = hub.store.getTask(uiPaused.taskId);
    if (cur?.status === "completed") {
      done = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(done, "Expected Pi agent_end to complete task");
  const piOutput = hub.store.readTaskOutput(uiPaused.taskId).text;
  assert.match(piOutput, /Pi working\.\.\..*Confirmed!.*Steered!/);
  assert.match(done.result?.summary || "", /Pi working\.\.\..*Confirmed!.*Steered!/);
  const savedReply = JSON.parse(readFileSync(uiReplyPath, "utf8"));
  assert.equal(savedReply.steered.length, 1);
  assert.match(savedReply.steered[0], /Focus on tests/);
});
