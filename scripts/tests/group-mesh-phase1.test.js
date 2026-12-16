import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { buildMeshSkillFiles } from "../../src/core/mesh.js";
import { createPeerStore } from "../../src/peers/store.js";
import {
  computeDispatchHash,
  evaluateChainBudget,
  parseArbitrationVerdict,
} from "../../src/rooms/arbitration.js";
import { createRoomService } from "../../src/rooms/service.js";
import { BUILTIN_TRIGGER_KEYS } from "../../src/rooms/triggers.js";
import { createAgentTools } from "../../src/tools/agents.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createUiRouter } from "../../src/ui/api.js";
import { buildAcpHandoffPromptBlocks, readHandoffSnapshot, supportsProtocolContextHook } from "../../src/ui/handoff.js";
import { createSessionController } from "../../src/ui/sessions.js";
import { openUiDb } from "../../src/ui/ui-db.js";

function createMockAgentProvider(engineName, onDispatch) {
  let seq = 0;
  return {
    probe: () => ({
      engine: engineName,
      installed: true,
      available: true,
      running: true,
      supportsPush: true,
      foregroundPush: false,
      queueSupported: true,
      transport: "mock",
    }),
    async dispatch(params) {
      seq += 1;
      const sessionId = `${engineName}-sess-${seq}`;
      const res = (await onDispatch?.({ ...params, mode: "dispatch", sessionId })) || {};
      return {
        sessionId: res.sessionId || sessionId,
        status: res.status || "working",
        statusMessage: res.statusMessage || "running",
        initialOutput: res.initialOutput || "",
        transport: "mock",
        remoteStopSupported: true,
      };
    },
    async pushMessage(params) {
      const res = (await onDispatch?.({ ...params, mode: "push", sessionId: params.targetId })) || {};
      if (res.completeImmediately && params.taskId && params.store) {
        params.store.updateTask(params.taskId, {
          status: res.status || "completed",
          statusMessage: res.summary || "done",
          result: { summary: res.summary || "done", sessionId: params.targetId },
        });
      }
      return {
        sessionId: params.targetId || `${engineName}-push`,
        transport: "mock",
        remoteStopSupported: true,
      };
    },
    async cancel() {
      return { processKilled: true, remoteStopSupported: true };
    },
  };
}

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py"
        ? ["-3", "-c", "import playwright; print('ok')"]
        : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      return bin;
    }
  }
  return "";
}

function runPythonAsync(bin, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const finalArgs = bin === "py" ? ["-3", ...args] : args;
    const child = spawn(bin, finalArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout: "", stderr: String(e?.message || e) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: killed ? 124 : Number(code ?? 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

test("Group Mesh SQLite WAL persistence, Bot Templates with POLICY_ACK, and dual-mode multi-device member join", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-persist-"));
  const dbFile = path.join(tmpRoot, "ui-cache.sqlite");
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  let uiDb2 = null;
  let service2 = null;
  t.after(() => {
    try { service2?.close?.(); } catch {}
    try { uiDb2?.close?.(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const dispatches = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-test-secret-01", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const peerStore = createPeerStore({ config, artifactDir: tmpRoot, allowMemoryFallback: true });
  peerStore.upsertPeer({
    deviceId: "mac_remote_01",
    alias: "MacStudio",
    platform: "darwin",
    permission: "full",
    outboundToken: "lmcp_pt_remote_test",
  });

  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      ["codex", createMockAgentProvider("codex", (p) => { dispatches.push(p); })],
    ]),
  });
  const uiDb1 = openUiDb(dbFile);
  const service1 = createRoomService({
    uiDb: uiDb1,
    config,
    agentHub: hub,
    peerStore,
    enableScheduleTimer: false,
  });

  const tpl = service1.upsertTemplate({
    name: "Security Reviewer",
    engine: "codex",
    defaultModel: "gpt-5.4",
    sandboxRoot: repoDir,
    mountBoundaries: ["src/rooms", "docs"],
    policyMd: "Read-only audit inside sandbox.",
    policyAckToken: "policy-ack-sec99",
    rolePrompt: "Audit security boundaries.",
  });
  assert.equal(tpl.policyAckToken, "policy-ack-sec99");
  assert.deepEqual(tpl.mountBoundaries, ["src/rooms", "docs"]);

  const created = service1.createRoom({ title: "Release War Room", cwd: repoDir });
  assert.equal(created.triggers.length, 2);
  assert.ok(created.triggers.some((tr) => tr.builtinKey === BUILTIN_TRIGGER_KEYS.WORKER_DONE_TO_MASTER));
  assert.ok(created.triggers.some((tr) => tr.builtinKey === BUILTIN_TRIGGER_KEYS.SOFT_ARBITER));

  // Mode 1: Bind local + paired remote peer session
  const mLocal = service1.bindExistingSessionMember(created.room.id, {
    alias: "lead",
    engine: "codex",
    sessionId: "11111111-2222-4333-8444-555555555555",
    role: "master",
  });
  const mRemote = service1.bindExistingSessionMember(created.room.id, {
    alias: "mac-worker",
    deviceId: "mac_remote_01",
    engine: "claude",
    sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    role: "worker",
  });
  assert.equal(mLocal.role, "master");
  assert.equal(mRemote.deviceLabel, "MacStudio");

  // Mode 2: Instantiate from reusable Bot Template
  const mTpl = await service1.addMemberFromTemplate(created.room.id, {
    templateId: tpl.id,
    alias: "secbot",
    instantiateNow: true,
  });
  assert.equal(mTpl.kind, "template_session");
  assert.equal(mTpl.templateId, tpl.id);
  assert.equal(mTpl.policyAckToken, "policy-ack-sec99");
  assert.equal(mTpl.policyAcked, false);
  assert.ok(dispatches.some((d) => String(d.prompt || "").includes("policy-ack-sec99")));

  // Acknowledge POLICY_ACK via room_post
  await service1.postAgentMessage(created.room.id, {
    memberId: mTpl.id,
    content: "Ready. Confirmed policy-ack-sec99.",
  });
  const afterAck = service1.getRoomDetail(created.room.id);
  assert.equal(afterAck.room.deviceCount, 2);
  assert.equal(afterAck.room.memberCount, 3);
  assert.equal(afterAck.room.telemetryBadge, "[2 DEV · 3 BOT]");
  assert.equal(afterAck.members.find((m) => m.id === mTpl.id)?.policyAcked, true);

  service1.close();
  uiDb1.close();
  await hub.close();

  // Reopen SQLite file to verify durable persistence
  uiDb2 = openUiDb(dbFile);
  service2 = createRoomService({ uiDb: uiDb2, config, enableScheduleTimer: false });
  const persistedRooms = service2.listRooms();
  assert.equal(persistedRooms.length, 1);
  assert.equal(persistedRooms[0].title, "Release War Room");
  assert.equal(service2.listTemplates().length, 1);
  assert.equal(service2.getRoomDetail(created.room.id).messages.length, 1);
});

test("Locked Master routing, /handoff anchor recall via agent_notify, and Worker completion auto reverse-wakeup to Master", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-orch-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const delivered = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-orch-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          delivered.push({ engine: "codex", targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });
  const roomService = createRoomService({ config, agentHub: hub, enableScheduleTimer: false });
  hub.setRoomService(roomService);
  const registry = createToolRegistry({ config, auth, audit, agentHub: hub });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  const { room } = roomService.createRoom({ title: "Core Squad", cwd: repoDir });
  const master = roomService.bindExistingSessionMember(room.id, {
    alias: "master-bot",
    engine: "codex",
    sessionId: "11111111-1111-4111-8111-111111111111",
    role: "master",
  });
  const worker = roomService.bindExistingSessionMember(room.id, {
    alias: "worker-1",
    engine: "codex",
    sessionId: "22222222-2222-4222-8222-222222222222",
    role: "worker",
  });

  // 1. Human sends unmentioned message -> ONLY locked master wakes up
  const post1 = await roomService.postHumanMessage(room.id, { content: "Investigate test failure" });
  assert.equal(post1.dispatches.length, 1);
  assert.equal(post1.dispatches[0].alias, "master-bot");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].targetId, master.sessionId);
  assert.ok(!delivered[0].text.includes("ORCHESTRATOR_ONLY=true"), "orchestratorOnly defaults to false");
  await hub.getOrUpdateResult({ task_id: post1.dispatches[0].taskId, action: "complete", result_text: "Master investigated." });

  // 2. Toggle orchestratorOnly=true and dispatch again -> Master gets explicit orchestrator directive
  roomService.updateRoom(room.id, { orchestratorOnly: true });
  const post2 = await roomService.postHumanMessage(room.id, { content: "Plan migration" });
  assert.ok(delivered[delivered.length - 1].text.includes("ORCHESTRATOR_ONLY=true"));
  await hub.getOrUpdateResult({ task_id: post2.dispatches[0].taskId, action: "complete", result_text: "Plan drafted." });

  // 3. Human or Master dispatches @worker-1 with /handoff -> Worker receives anchor URI + handoff directive
  const postHandoff = await roomService.postHumanMessage(room.id, {
    content: "/handoff @worker-1 Patch parser module",
  });
  assert.equal(postHandoff.dispatches.length, 1);
  assert.equal(postHandoff.dispatches[0].alias, "worker-1");
  const workerDispatch = delivered[delivered.length - 1];
  assert.equal(workerDispatch.targetId, worker.sessionId);
  assert.ok(workerDispatch.text.includes(`room://${room.id}/msg/${postHandoff.message.seq}`));
  assert.ok(workerDispatch.text.includes("[WORKFLOW PRESET: /handoff]"));

  // 4. Worker recalls room context on-demand via agent_notify(action="room_read", anchor=...)
  const readRes = await registry.callTool(
    {
      params: {
        name: "agent_notify",
        arguments: {
          action: "room_read",
          anchor: postHandoff.message.anchorUri,
        },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(readRes.isError, undefined);
  assert.equal(readRes.structuredContent.anchor, postHandoff.message.anchorUri);
  assert.equal(readRes.structuredContent.roster.length, 2);
  assert.ok(readRes.structuredContent.messages.some((m) => m.seq === postHandoff.message.seq));

  // 5. Worker completes task -> event bus writes result to ledger & auto reverse-wakes Master!
  const workerTaskId = postHandoff.dispatches[0].taskId;
  const countBeforeDone = delivered.length;
  await hub.getOrUpdateResult({
    task_id: workerTaskId,
    action: "complete",
    result_text: "Parser patched and verified with unit tests.",
  });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(delivered.length, countBeforeDone + 1, "Master should be automatically reverse-woken on worker completion");
  const masterReview = delivered[delivered.length - 1];
  assert.equal(masterReview.targetId, master.sessionId);
  assert.ok(masterReview.text.includes("[WORKER RESULT · @worker-1 (completed)]"));
  assert.ok(masterReview.text.includes("Parser patched and verified"));
});

test("Soft-threshold semantic arbitration (10-step checkpoint), oscillation bypass escalation, and 50-step physical hard cap", async (t) => {
  // Unit verification of verdict parser & budget evaluator
  assert.deepEqual(parseArbitrationVerdict("CONTINUE +7: keep going"), {
    verdict: "CONTINUE",
    delta: 7,
    reason: "keep going",
  });
  assert.equal(parseArbitrationVerdict("FINALIZE: done").verdict, "FINALIZE");
  assert.equal(parseArbitrationVerdict("TRIP_BREAKER: loop").verdict, "TRIP_BREAKER");

  const hardEval = evaluateChainBudget({
    chain: { stepCount: 49, softLimit: 49, hardLimit: 50, dispatchHashes: [] },
    nextEntry: { hash: "abcd1234", senderAlias: "master", targetAlias: "w1" },
  });
  assert.equal(hardEval.decision, "hard_cap_trip");

  const oscHash = computeDispatchHash({ fromAlias: "master", toAlias: "w1", prompt: "retry build" });
  const oscEval = evaluateChainBudget({
    chain: {
      stepCount: 3,
      softLimit: 10,
      hardLimit: 50,
      dispatchHashes: [{ hash: oscHash, senderAlias: "master", targetAlias: "w1", step: 3 }],
    },
    nextEntry: { hash: oscHash, senderAlias: "master", targetAlias: "w1" },
  });
  assert.equal(oscEval.decision, "oscillation_bypass");

  // Full RoomService live arbitration & oscillation bypass integration
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-arb-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const calls = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-arb-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          calls.push({ targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });
  const roomService = createRoomService({ config, agentHub: hub, enableScheduleTimer: false });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  const { room } = roomService.createRoom({ title: "Arbiter Room", chainSoftLimit: 10, chainHardLimit: 50, cwd: repoDir });
  const master = roomService.bindExistingSessionMember(room.id, {
    alias: "master",
    engine: "codex",
    sessionId: "aaaaaaaa-1111-4111-8111-111111111111",
    role: "master",
  });
  const worker = roomService.bindExistingSessionMember(room.id, {
    alias: "worker",
    engine: "codex",
    sessionId: "bbbbbbbb-2222-4222-8222-222222222222",
    role: "worker",
  });
  const arbiter = roomService.bindExistingSessionMember(room.id, {
    alias: "judge",
    engine: "codex",
    sessionId: "cccccccc-3333-4333-8333-333333333333",
    role: "arbiter",
  });

  // 1. Trigger 10-step soft threshold semantic arbitration
  const humanRes = await roomService.postHumanMessage(room.id, { content: "Start long pipeline" });
  await hub.getOrUpdateResult({ task_id: humanRes.dispatches[0].taskId, action: "complete", result_text: "Pipeline started." });
  roomService.repo.updateChain(humanRes.chainId, { stepCount: 9 });
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "@worker Step 10 unique task payload",
    chainId: humanRes.chainId,
  });
  let chain = roomService.repo.getChain(humanRes.chainId);
  assert.equal(chain.status, "arbitrating");
  assert.equal(chain.stepCount, 10);
  const arbCall = calls[calls.length - 1];
  assert.equal(arbCall.targetId, master.sessionId);
  assert.ok(arbCall.text.includes("SOFT THRESHOLD CHECKPOINT"));

  // Master approves CONTINUE +5 -> softLimit bumps 10 -> 15
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "CONTINUE +5: good progress, proceed.",
    chainId: humanRes.chainId,
    isArbitration: true,
  });
  chain = roomService.repo.getChain(humanRes.chainId);
  assert.equal(chain.status, "active");
  assert.equal(chain.softLimit, 15);
  assert.equal(chain.lastVerdict, "CONTINUE +5");

  // 2. Master repeats identical dispatch -> oscillation detected -> bypass independent arbiter @judge woken!
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "@worker Identical stuck command",
    chainId: humanRes.chainId,
  });
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "@worker Identical stuck command",
    chainId: humanRes.chainId,
  });
  chain = roomService.repo.getChain(humanRes.chainId);
  assert.equal(chain.status, "arbitrating");
  const bypassCall = calls[calls.length - 1];
  assert.equal(bypassCall.targetId, arbiter.sessionId);
  assert.ok(bypassCall.text.includes("BYPASS INDEPENDENT ARBITER"));

  // Bypass arbiter trips circuit breaker -> chain halts cleanly
  await roomService.postAgentMessage(room.id, {
    memberId: arbiter.id,
    content: "TRIP_BREAKER: Master is stuck in repeated dispatch loop.",
    chainId: humanRes.chainId,
    isArbitration: true,
    isBypassArbiter: true,
  });
  chain = roomService.repo.getChain(humanRes.chainId);
  assert.equal(chain.status, "tripped");
  assert.equal(chain.lastVerdict, "TRIP_BREAKER");

  // 3. Physical hard cap 50 unconditionally trips even when soft threshold is raised
  const humanRes2 = await roomService.postHumanMessage(room.id, { content: "Hard cap chain" });
  roomService.repo.updateChain(humanRes2.chainId, { stepCount: 49, softLimit: 50, hardLimit: 50 });
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "@worker Final 50th unique step",
    chainId: humanRes2.chainId,
  });
  const hardChain = roomService.repo.getChain(humanRes2.chainId);
  assert.equal(hardChain.status, "tripped");
  assert.equal(hardChain.lastVerdict, "TRIP_BREAKER");
  assert.ok(worker.id);
});

test("All 5 local zero-token declarative trigger sources and Room Kill-Switch", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-trig-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const dispatches = [];
  const outboundCalls = [];
  let probeReturn = { exitCode: 1, stdout: "", stderr: "" };

  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-trig-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          dispatches.push({ targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });

  const roomService = createRoomService({
    config,
    agentHub: hub,
    enableScheduleTimer: false,
    execProbeFn: async () => probeReturn,
    fetchFn: async (url, init) => {
      outboundCalls.push({ url, headers: init?.headers || {}, body: JSON.parse(String(init?.body || "{}")) });
      return { ok: true, status: 200 };
    },
  });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  const { room } = roomService.createRoom({ title: "Automation Room", cwd: repoDir });
  roomService.bindExistingSessionMember(room.id, {
    alias: "master",
    engine: "codex",
    sessionId: "11111111-aaaa-4111-8111-111111111111",
    role: "master",
  });
  const ops = roomService.bindExistingSessionMember(room.id, {
    alias: "ops",
    engine: "codex",
    sessionId: "22222222-bbbb-4222-8222-222222222222",
    role: "worker",
  });

  // Trigger 2: keyword / regex / slash
  roomService.createTrigger(room.id, {
    name: "Deploy Slash",
    triggerType: "keyword_regex_slash",
    config: { slash: "/deploy", regex: "INC-\\d+" },
    action: { targetAlias: "ops" },
  });

  // Trigger 4: schedule + local command pre-probe (zero token when unmatched)
  const probeTrg = roomService.createTrigger(room.id, {
    name: "Git Dirty Probe",
    triggerType: "schedule_probe",
    config: { intervalSeconds: 60, probeCommand: "git status -s", expectExitCode: 0, nonEmptyOutput: true },
    action: { targetAlias: "ops" },
  });

  // Trigger 5a: inbound webhook
  const inHook = roomService.createTrigger(room.id, {
    name: "CI Failure Hook",
    triggerType: "webhook",
    config: { direction: "inbound", secret: "hook-secret-42" },
    action: { targetAlias: "ops" },
  });

  // Trigger 5b: outbound webhook
  roomService.createTrigger(room.id, {
    name: "Audit Outbound",
    triggerType: "webhook",
    config: { direction: "outbound", url: "https://hooks.example.test/room", secret: "sig-key", events: ["on_human_message"] },
    action: {},
  });

  // Verify keyword/slash wakes @ops directly + fires outbound webhook
  const slashRes = await roomService.postHumanMessage(room.id, { content: "/deploy production build" });
  assert.equal(dispatches[dispatches.length - 1].targetId, ops.sessionId);
  await hub.getOrUpdateResult({ task_id: slashRes.dispatches[0].taskId, action: "complete", result_text: "Deployed." });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(outboundCalls.length, 1);
  assert.ok(outboundCalls[0].headers["x-localmcp-signature-256"]?.startsWith("sha256="));

  // Verify schedule probe: unmatched -> 0 tokens (0 new dispatches)
  const beforeProbe = dispatches.length;
  const skipRes = await roomService.runScheduleProbeTrigger(room.id, probeTrg.id);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.woken, false);
  assert.equal(dispatches.length, beforeProbe);

  // Verify schedule probe: matched -> wakes @ops
  probeReturn = { exitCode: 0, stdout: "M src/server.js\n", stderr: "" };
  const fireRes = await roomService.runScheduleProbeTrigger(room.id, probeTrg.id);
  assert.equal(fireRes.skipped, false);
  assert.equal(fireRes.woken, true);
  assert.equal(dispatches.length, beforeProbe + 1);
  assert.equal(dispatches[dispatches.length - 1].targetId, ops.sessionId);
  await hub.getOrUpdateResult({ task_id: fireRes.dispatch.taskId, action: "complete", result_text: "Checked dirty files." });

  // Verify inbound webhook token guard + wake
  const badHook = await roomService.handleInboundWebhook(room.id, inHook.id, {
    token: "wrong-token",
    body: { summary: "CI red" },
  });
  assert.equal(badHook.ok, false);
  assert.equal(badHook.status, 401);

  const okHook = await roomService.handleInboundWebhook(room.id, inHook.id, {
    token: "hook-secret-42",
    body: { summary: "Build #88 failed" },
  });
  assert.equal(okHook.ok, true);
  assert.ok(dispatches[dispatches.length - 1].text.includes("Build #88 failed"));

  // Verify Room Kill-Switch cancels active tasks & marks chain killed
  const killRes = await roomService.killRoom(room.id, { reason: "Emergency test stop" });
  assert.equal(killRes.ok, true);
  assert.ok(killRes.cancelledTasks.length >= 1);
  assert.equal(roomService.getRoomDetail(room.id).room.status, "killed");
});

test("deleteRoom stops active tasks, cascades SQLite rows cleanly, emits room_deleted, and member model/setMaster updates work", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "localmcp-gmesh-delete-"));
  const repoDir = path.join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const db = openUiDb(path.join(dir, "rooms.sqlite"));
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-del-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      ["codex", createMockAgentProvider("codex")],
      ["claude", createMockAgentProvider("claude")],
    ]),
  });
  const events = [];
  const roomService = createRoomService({
    db,
    config,
    agentHub: hub,
    enableScheduleTimer: false,
    onEvent: (ev) => events.push(ev),
  });
  t.after(() => {
    roomService.close();
    db.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  const created = roomService.createRoom({
    title: "Temp Squad",
    members: [
      { alias: "lead", engine: "codex", sessionId: "s-lead", role: "master" },
      { alias: "helper", engine: "claude", sessionId: "s-helper", role: "worker" },
    ],
  });
  const roomId = created.room.id;
  const helper = created.members.find((m) => m.alias === "helper");
  assert.ok(helper);

  // Rename room via updateRoom
  const renamed = roomService.updateRoom(roomId, { title: "Renamed Squad" });
  assert.equal(renamed.room.title, "Renamed Squad");

  // Update member model & promote to master via setMaster
  const updatedMember = roomService.updateMember(roomId, helper.id, {
    model: "claude-sonnet-4",
    setMaster: true,
  });
  assert.equal(updatedMember.model, "claude-sonnet-4");
  assert.equal(updatedMember.role, "master");
  assert.equal(roomService.getRoomDetail(roomId).room.masterMemberId, helper.id);

  // Trigger a message so messages & chains exist before deletion
  await roomService.postHumanMessage(roomId, { content: "Start check before delete" });
  assert.ok(roomService.getRoomDetail(roomId).messages.length >= 1);

  const deleted = await roomService.deleteRoom(roomId);
  assert.equal(deleted, true);
  assert.equal(roomService.getRoomDetail(roomId), null);
  assert.equal(roomService.listRooms().some((r) => r.id === roomId), false);
  assert.equal(roomService.listTriggers(roomId).length, 0);
  assert.ok(events.some((ev) => ev.type === "room_deleted" && ev.roomId === roomId));

  // Deleting again returns false cleanly
  assert.equal(await roomService.deleteRoom(roomId), false);
});

test("Tool descriptors stay strictly < 15800 bytes across win32/darwin/linux and localmcp-mesh injects room roster", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const registry = createToolRegistry({
      config: {
        state: {
          platform,
          allowAgents: true,
          permissions: {
            ALLOW_READ: true,
            ALLOW_WRITES: true,
            ALLOW_SHELL: true,
            ALLOW_GUI: true,
            ALLOW_SCREENSHOT: true,
            ALLOW_OPEN: true,
            ALLOW_AGENTS: true,
            ALLOW_APPLESCRIPT: true,
          },
          allowedRoots: [],
        },
      },
      agentHub: {},
    });
    const tools = registry.descriptorsFor({ kind: "secret-key" });
    const bytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
    assert.ok(bytes < 15800, `${platform} descriptorsFor=${bytes}B must remain strictly < 15800B`);
  }

  const meshFiles = buildMeshSkillFiles("zh", {
    skillDir: "/tmp/localmcp-mesh",
    runtimeSummary: {
      version: "0.2.10",
      localPort: 20549,
      platform: "win32",
      rooms: [
        {
          id: "room_demo01",
          title: "Release Squad",
          masterAlias: "lead",
          members: [
            { alias: "lead", engine: "codex" },
            { alias: "qa", engine: "claude" },
          ],
        },
      ],
    },
  });
  assert.ok(meshFiles["SKILL.md"].includes("Release Squad"));
  assert.ok(meshFiles["SKILL.md"].includes("room_demo01"));
  assert.ok(meshFiles["mesh.mjs"].includes('case "room":'));
  assert.ok(meshFiles["mesh.mjs"].includes('case "ask":'));
});

test("Policy-Acked Full Capability (restrictedSandbox=false default) and async durable ask_user auto-wakeup", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-policy-ask-"));
  const dbPath = path.join(tmpRoot, "ui-cache.sqlite");
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  const pushes = [];
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    homeDir: tmpRoot,
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    audit: async () => {},
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          pushes.push({ engine: "codex", message: p.message || p.prompt || "" });
          return { summary: "Resumed execution with user answer.", completeImmediately: true };
        }),
      ],
      [
        "claude",
        createMockAgentProvider("claude", (p) => {
          pushes.push({ engine: "claude", message: p.message || p.prompt || "" });
          return { summary: "Worker resumed.", completeImmediately: true };
        }),
      ],
    ]),
  });
  const uiDb = openUiDb(dbPath);
  const service = createRoomService({
    uiDb,
    agentHub: hub,
    config: { state: { allowWrites: true, allowShell: true, allowAgents: true, allowedRoots: [repoDir] } },
    enableScheduleTimer: false,
  });
  hub.setRoomService(service);
  let uiDb2 = null;
  let service2 = null;
  t.after(async () => {
    service2?.close();
    uiDb2?.close();
    service.close();
    uiDb.close();
    await hub.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. Policy-Acked Full Capability vs opt-in restrictedSandbox
  const tplFull = service.upsertTemplate({
    name: "Full Builder",
    engine: "codex",
    policyMd: "Read POLICY.md and confirm POLICY_ACK before editing.",
    policyAckToken: "ack-full-7788",
  });
  assert.equal(tplFull.restrictedSandbox, false, "Default template must NOT force restrictedSandbox");

  const tplRestricted = service.upsertTemplate({
    name: "Guest ReadOnly",
    engine: "claude",
    policyMd: "Read-only observer",
    policyAckToken: "ack-ro-9900",
    restrictedSandbox: true,
  });
  assert.equal(tplRestricted.restrictedSandbox, true);

  const created = service.createRoom({ title: "Policy & Ask Room" });
  const mFull = await service.addMemberFromTemplate(created.room.id, {
    templateId: tplFull.id,
    alias: "builder",
    role: "master",
  });
  const mRo = await service.addMemberFromTemplate(created.room.id, {
    templateId: tplRestricted.id,
    alias: "guest",
    role: "worker",
  });

  // Before POLICY_ACK -> readonly until confirmed
  const beforeAck = service.evaluateMemberCapabilityPolicy(mFull);
  assert.equal(beforeAck.capabilityTier, "readonly");
  assert.equal(beforeAck.reason, "policy_ack_required");

  // Wrong token rejected
  assert.throws(() => service.ackMemberPolicy(created.room.id, mFull.id, { policyAckToken: "wrong-token" }), /Invalid POLICY_ACK/);

  // Valid POLICY_ACK -> full enabled local capabilities unlocked!
  const afterAck = service.ackMemberPolicy(created.room.id, mFull.id, { policyAckToken: "ack-full-7788" });
  assert.equal(afterAck.policy.capabilityTier, "full");
  assert.ok(afterAck.policy.grantedCapabilities.includes("write"));
  assert.ok(afterAck.policy.grantedCapabilities.includes("shell"));
  assert.ok(afterAck.policy.grantedCapabilities.includes("agents"));

  // Explicit opt-in restrictedSandbox stays readonly even after ack
  const roEval = service.ackMemberPolicy(created.room.id, mRo.id, { policyAckToken: "ack-ro-9900" });
  assert.equal(roEval.policy.capabilityTier, "readonly");
  assert.equal(roEval.policy.reason, "restricted_sandbox_opt_in");

  // 2. Async durable ask_user via MCP agent_notify returns immediately (non-blocking) and persists in SQLite
  const config = createRuntimeConfig({
    cwd: tmpRoot,
    env: { SECRET_KEY: "ask-user-secret", ALLOW_AGENTS: "1", ALLOW_WRITES: "1", ALLOW_SHELL: "1" },
  });
  const auth = createAuthService({ config });
  const tools = createAgentTools({ config, auth, agentHub: hub });
  const notifyTool = tools.find((x) => x.name === "agent_notify");
  assert.ok(notifyTool, "agent_notify tool must exist");

  const t0 = Date.now();
  const askRes = await notifyTool.handler(
    {
      action: "ask_user",
      room_id: created.room.id,
      from_agent: "builder",
      reply_to: "codex:sid-builder-1",
      title: "Approve production migration?",
      message: "Schema adds pending_questions table safely.",
      options: ["Approve now", "Preview only", "Cancel"],
      multi_select: false,
    },
    { authContext: { kind: "secret-key", caller: { id: "builder" } } }
  );
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 2000, `ask_user must return immediately without blocking, took ${elapsedMs}ms`);
  assert.equal(askRes.structuredContent.ok, true);
  assert.equal(askRes.structuredContent.status, "queued_async");
  const qid = askRes.structuredContent.questionId;
  assert.ok(qid.startsWith("ask_"));
  assert.equal(service.countPendingQuestions(), 1);

  // Simulate delayed answer by user (e.g. hours later) -> marks answered and auto-wakes asking agent with [USER_ANSWER]
  const pushesBefore = pushes.length;
  const ansRes = await service.answerPendingQuestion(qid, {
    selectedOptions: ["Preview only"],
    freeText: "Push to preview first",
    answeredBy: "Tong",
  });
  assert.equal(ansRes.ok, true);
  assert.equal(ansRes.question.status, "answered");
  assert.deepEqual(ansRes.question.selectedOptions, ["Preview only"]);
  assert.equal(ansRes.question.answerText, "Push to preview first");
  assert.equal(ansRes.wakeup.dispatched, true);
  assert.equal(service.countPendingQuestions(), 0);

  const wakePush = pushes.slice(pushesBefore).find((p) => String(p.message || "").includes("[USER_ANSWER]"));
  assert.ok(wakePush, "Answering ask_user must auto-wake the asking agent session with [USER_ANSWER]");
  assert.ok(wakePush.message.includes("Preview only"));
  assert.ok(wakePush.message.includes("Push to preview first"));

  // 3. Global POLICY.md persists across SQLite reopen
  const savedPol = service.saveGlobalPolicy({
    policyMd: "# Custom Team Policy\nAlways verify before deploy.",
    defaultRestrictedSandbox: false,
  });
  assert.ok(savedPol.policyAckToken.startsWith("policy-ack-"));

  uiDb2 = openUiDb(dbPath);
  service2 = createRoomService({ uiDb: uiDb2, enableScheduleTimer: false });
  const reloadedQ = service2.listPendingQuestions({ limit: 10 }).find((q) => q.id === qid);
  assert.ok(reloadedQ && reloadedQ.status === "answered");
  assert.ok(service2.getGlobalPolicy().policyMd.includes("Custom Team Policy"));
});

test("Cross-Engine In-Thread Handoff: ACP paired snapshot, Hook-first vs 1-line shortcut, @handoff recall, SQLite session_chains & tail routing", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-handoff-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "aaaa1111-2222-4333-8444-bbbbbbbbbbbb";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "AGENTS.md"), "# Workspace Rules\nAlways keep tests green.\n", "utf8");
  writeFileSync(path.join(repo, "app.txt"), "v1\n", "utf8");
  spawnSync("git", ["init"], { cwd: repo, windowsHide: true });
  spawnSync("git", ["config", "user.email", "test@localmcp.net"], { cwd: repo, windowsHide: true });
  spawnSync("git", ["config", "user.name", "LocalMCP Test"], { cwd: repo, windowsHide: true });
  spawnSync("git", ["add", "."], { cwd: repo, windowsHide: true });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true });
  writeFileSync(path.join(repo, "app.txt"), "v2-dirty\n", "utf8");

  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Refactor auth handler cleanly" }),
      JSON.stringify({
        type: "TOOL_CALL",
        status: "DONE",
        toolName: "read_file",
        output: "VERY_LONG_RAW_TOOL_DUMP_SHOULD_NOT_BE_IN_PAIRED_MESSAGES",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Auth handler refactored and verified.",
      }),
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Now add rate-limit retry" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "HTTP 429 quota exhausted on current provider.",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const dispatched = [];
  const dbPath = path.join(tmpRoot, "ui.sqlite");
  const handoffDir = path.join(home, ".local-mcp", "handoffs");
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: "handoff-test-secret",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      ["antigravity", createMockAgentProvider("antigravity", (p) => { dispatched.push({ engine: "antigravity", ...p }); return { completeImmediately: true, summary: "ag ok" }; })],
      ["codex", createMockAgentProvider("codex", (p) => { dispatched.push({ engine: "codex", ...p }); return { completeImmediately: true, summary: "Codex continued successfully." }; })],
    ]),
  });

  const ctl = createSessionController({
    config,
    agentHub: hub,
    homeDir: home,
    dbPath,
    handoffDir,
    sessionIndexCacheMs: 0,
  });

  let reopenDb = null;
  t.after(async () => {
    reopenDb?.close();
    ctl.close();
    await hub.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. Handoff from Antigravity -> Codex (foreground native shortcut mode)
  const fromKey = `antigravity:${agSid}`;
  const res = await ctl.handoffSession({
    fromSessionId: fromKey,
    targetEngine: "codex",
    targetModel: "gpt-5.4",
    prompt: "Finish rate-limit retry in auth.js",
  });
  assert.equal(res.ok, true);
  assert.equal(res.handoff.deliveryMode, "shortcut");
  assert.ok(res.handoff.shortId.length >= 6);
  assert.equal(
    res.dispatchedPrompt,
    `↪ @handoff/${res.handoff.shortId}\nFinish rate-limit retry in auth.js`,
    "Foreground software must receive strictly 1-line @handoff/<shortId> + user prompt with ZERO history wall"
  );

  // Verify dispatched prompt recorded on codex provider has zero history text wall
  const codexCall = dispatched.find((d) => d.engine === "codex" && d.mode === "dispatch");
  assert.ok(codexCall);
  assert.equal(codexCall.prompt, `↪ @handoff/${res.handoff.shortId}\nFinish rate-limit retry in auth.js`);
  assert.ok(!codexCall.prompt.includes("Refactor auth handler cleanly"), "Must not dump historical turns into foreground prompt");

  // 2. Verify ~/.local-mcp/handoffs/<handoffId>.{json,md} ACP paired snapshot
  const snap = readHandoffSnapshot(`@handoff/${res.handoff.shortId}`, { handoffDir });
  assert.ok(snap && snap.handoffId === res.handoff.handoffId);
  assert.ok(snap.messages.length >= 4);
  assert.ok(snap.messages.every((m) => m.role === "user" || m.role === "assistant"));
  assert.ok(
    !JSON.stringify(snap.messages).includes("VERY_LONG_RAW_TOOL_DUMP_SHOULD_NOT_BE_IN_PAIRED_MESSAGES"),
    "Raw verbose tool dumps must be stripped from paired ACP snapshot"
  );
  assert.ok(String(snap.workspace.agentsMdPath || "").endsWith("AGENTS.md"));
  assert.ok(String(snap.workspace.git?.head || "").length >= 6);
  assert.ok(String(snap.workspace.git?.diffStat || "").includes("app.txt"));

  // 3. Verify millisecond recall via MCP agent_notify(action="room_read", anchor="@handoff/<shortId>") with 0 added schema bytes
  const auth = createAuthService({ config });
  const tools = createAgentTools({ config, auth, agentHub: hub });
  const notifyTool = tools.find((x) => x.name === "agent_notify");
  const recall = await notifyTool.handler(
    { action: "room_read", anchor: `@handoff/${res.handoff.shortId}` },
    { authContext: { kind: "secret-key", caller: { id: "codex" } } }
  );
  assert.equal(recall.structuredContent.ok, true);
  assert.equal(recall.structuredContent.kind, "handoff_snapshot");
  assert.equal(recall.structuredContent.handoff.shortId, res.handoff.shortId);
  assert.ok(recall.structuredContent.handoff.messages.length >= 4);

  // 4. Verify merged timeline contains prior turns + handoff_divider + next engine turn (with @handoff prefix stripped)
  const merged = ctl.getSessionDetail(fromKey, { limit: 100 });
  assert.ok(merged?.session?.chain?.links?.length === 1);
  const divider = (merged.session.timeline || []).find((it) => it.kind === "handoff_divider");
  assert.ok(divider, "Merged timeline must contain handoff_divider");
  assert.equal(divider.toEngine, "codex");
  assert.equal(divider.toModel, "gpt-5.4");
  const nextUserTurns = (merged.session.timeline || []).filter((it) => it.kind === "user");
  assert.ok(
    !nextUserTurns.some((u) => String(u.text || "").startsWith("↪ @handoff/")),
    "Merged timeline must auto-strip leading ↪ @handoff/<shortId> shortcut prefix"
  );

  // 5. Verify sendToSession on old sessionKey automatically routes to chain tail (codex)
  const beforePushLen = dispatched.length;
  const followRes = await ctl.sendToSession({ id: fromKey, prompt: "Now run unit tests" });
  assert.equal(followRes.ok, true);
  assert.equal(followRes.chainRoutedFrom, fromKey);
  assert.equal(followRes.engine, "codex");
  assert.ok(dispatched.slice(beforePushLen).some((d) => d.engine === "codex"));

  // 6. Verify Hook-first ACP delivery mode produces pure prompt + structured resource contextBlocks
  assert.equal(supportsProtocolContextHook("claude", { engine: "claude", transport: "acp" }), true);
  const acpBlocks = buildAcpHandoffPromptBlocks(snap, "Pure user request only");
  assert.equal(acpBlocks.length, 2);
  assert.equal(acpBlocks[0].type, "resource");
  assert.ok(acpBlocks[0].resource.uri.startsWith("localmcp://handoff/"));
  assert.equal(acpBlocks[1].type, "text");
  assert.equal(acpBlocks[1].text, "Pure user request only");

  // 7. Verify SQLite WAL session_chains persists across DB reopen
  reopenDb = openUiDb(dbPath);
  const chainRow = reopenDb.chains.getChainForSession(fromKey);
  assert.ok(chainRow && chainRow.tailSessionKey === res.nextSessionKey);
});

test("Group Mesh Playwright 7-viewport real browser layout, zero overflow, >=13px font, <=3px radius, and tri-column interaction", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-e2e-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "dddd1111-2222-4333-8444-eeeeeeeeeeee";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Inspect group mesh drilldown" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Native single-chat tool stream ready. HTTP 429 quota exhausted on current provider.",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "gm-e2e-secret-998877";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "GroupMeshHost",
    },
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
    providers: new Map([
      [
        "antigravity",
        createMockAgentProvider("antigravity", () => ({
          completeImmediately: true,
          summary: "Master acknowledged and reviewed.",
        })),
      ],
      [
        "codex",
        createMockAgentProvider("codex", () => ({
          completeImmediately: true,
          summary: "Codex took over cleanly with full context.",
        })),
      ],
    ]),
  });

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: "",
    enableRoomScheduleTimer: false,
  });

  // Pre-seed a room with Master + Worker bound to real Antigravity session + 1 sample Bot message for drilldown test
  const seeded = router.roomService.createRoom({ title: "Mesh Squad", cwd: repo });
  const m1 = router.roomService.bindExistingSessionMember(seeded.room.id, {
    alias: "lead",
    engine: "antigravity",
    sessionId: agSid,
    role: "master",
  });
  router.roomService.bindExistingSessionMember(seeded.room.id, {
    alias: "coder",
    engine: "antigravity",
    sessionId: agSid,
    role: "worker",
  });
  await router.roomService.postAgentMessage(seeded.room.id, {
    memberId: m1.id,
    content: "Stage 1 complete. Click telemetry strip to inspect full tool stream.",
    telemetry: { toolCount: 3, durationMs: 1420 },
  });
  await router.roomService.createPendingQuestion({
    roomId: seeded.room.id,
    callerAgent: "lead",
    sessionKey: `antigravity:${agSid}`,
    title: "Select deploy target",
    contextSummary: "Ready to push build to preview.",
    options: ["Preview", "Staging"],
    multiSelect: false,
  });

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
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
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
cookie_pair = sys.argv[2]
room_id = sys.argv[3]
ck_name, ck_val = cookie_pair.split("=", 1)

with sync_playwright() as p:
    browser = None
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    def inspect_floor(page, label):
        res = page.evaluate("""() => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const smallFonts = [];
            const badRadii = [];
            const circularClasses = ['status-dot', 'theme-dot', 'tool-sep', 'composer-mode-dot', 'composer-plus-dot', 'project-running-dot', 'timeline-running-dot', 'ask-card-dot', 'toast-dot', 'desktop-rail-dot', 'mobile-tab-dot'];
            for (const el of document.querySelectorAll('*')) {
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const hasDirectText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
                if (hasDirectText) {
                    const fs = parseFloat(st.fontSize);
                    if (fs < 12.9) smallFonts.push([el.tagName, el.className, fs, el.textContent.trim().slice(0, 30)]);
                }
                const isDot = circularClasses.some((c) => el.classList.contains(c));
                if (!isDot && String(st.borderTopLeftRadius || '').endsWith('px')) {
                    const rad = parseFloat(st.borderTopLeftRadius || '0');
                    if (rad > 3.1) badRadii.push([el.tagName, el.className, rad]);
                }
            }
            return { overflow, smallFonts, badRadii };
        }""")
        assert res["overflow"] <= 1, f"{label}: horizontal overflow {res['overflow']}px"
        assert len(res["smallFonts"]) == 0, f"{label}: sub-13px fonts: {res['smallFonts'][:5]}"
        assert len(res["badRadii"]) == 0, f"{label}: border-radius > 3px: {res['badRadii'][:5]}"

    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    http_errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("response", lambda r: http_errors.append(f"{r.status} {r.request.method} {r.url}") if r.status >= 400 else None)

    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_right_open', '1'); }")
    page.reload(wait_until="networkidle")
    page.wait_for_selector("#room-scope-strip", timeout=10000)

    # Verify segmented scope tabs (All / Groups / Direct / Managed disabled)
    scope_info = page.evaluate("""() => {
        const btns = Array.from(document.querySelectorAll('.room-scope-btn')).map(b => ({
            scope: b.dataset.scope,
            text: b.textContent.trim(),
            disabled: b.disabled,
        }));
        return btns;
    }""")
    assert len(scope_info) == 4, f"Expected 4 scope tabs, got {scope_info}"
    assert scope_info[3]["scope"] == "managed" and scope_info[3]["disabled"], f"Managed tab must be disabled: {scope_info}"

    # Switch to Groups scope and open seeded room
    page.click('.room-scope-btn[data-scope="groups"]')
    page.wait_for_selector(f'.room-list-item[data-room-id="{room_id}"]', timeout=5000)
    page.click(f'.room-list-item[data-room-id="{room_id}"]')
    page.wait_for_selector('.room-header-trigger', timeout=5000)
    page.wait_for_selector('.room-kill-btn', timeout=5000)

    # Verify 32x32 Kill-Switch geometry (wait for layout settle after async room detail patch)
    page.wait_for_function("""() => {
        const el = document.querySelector('.room-kill-btn');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 30 && r.height >= 30;
    }""", timeout=5000)
    kill_box = page.locator('.room-kill-btn').bounding_box()
    assert kill_box and abs(kill_box["width"] - 32) <= 1 and abs(kill_box["height"] - 32) <= 1, f"Kill btn size mismatch: {kill_box}"

    # Verify TG Group Info right pane: profile, members, collapsible Advanced Rules <details>, and Delete button
    page.wait_for_selector('.room-info-profile', timeout=5000)
    page.wait_for_selector('.room-node-card', timeout=5000)
    page.wait_for_selector('#room-advanced-rules', timeout=5000)
    assert page.evaluate("() => !document.querySelector('#room-advanced-rules').open"), "Advanced Rules should be collapsed by default"
    page.click('#room-advanced-rules > summary')
    page.wait_for_selector('.room-trigger-card', timeout=5000)
    assert page.locator('.room-trigger-card').count() >= 2, "Expected 2 pre-seeded trigger cards"
    page.click('[data-action="room-toggle-orchestrator-only"]')
    page.wait_for_timeout(150)
    inspect_floor(page, "room-triggers-1440")
    page.wait_for_selector('.room-delete-btn', timeout=5000)

    # Verify @ mention quick chip inserts into composer & send message
    page.click('.room-quick-chip[data-mention="@coder"]')
    page.wait_for_timeout(80)
    draft_val = page.evaluate("() => document.querySelector('#room-composer-input')?.value || ''")
    assert "@coder" in draft_val, f"Expected @coder in composer, got {draft_val!r}"

    # Verify single-line telemetry strip drilldown to native single-chat, 429 rescue + cross-engine handoff in-thread, then return to room
    page.click('.room-telemetry-strip.is-clickable')
    page.wait_for_selector('[data-action="room-return-from-drilldown"]', timeout=8000)

    # Verify 429 quota rescue button appears on quota-exhausted turn & opens cross-engine switcher
    page.wait_for_selector('[data-action="open-quota-handoff-picker"]', timeout=6000)
    page.click('[data-action="open-quota-handoff-picker"]')
    page.wait_for_selector('[data-combo-popover="composer-model"] .composer-cross-engine-section', timeout=5000)
    page.click('[data-action="pick-handoff-engine"][data-engine="codex"]')
    page.wait_for_selector('.composer-model-btn.is-handoff-armed', timeout=4000)
    page.fill('#composer-input', 'Continue task on Codex now')
    page.click('#composer-form button[type="submit"]')
    page.wait_for_selector('.handoff-divider-btn', timeout=8000)
    inspect_floor(page, "cross-engine-handoff-1440")
    divider_text = page.locator('.handoff-divider-btn').first.inner_text()
    assert "Codex" in divider_text, f"Expected Codex in handoff divider, got {divider_text!r}"

    page.click('[data-action="room-return-from-drilldown"]')
    page.wait_for_selector('.room-header-trigger', timeout=8000)

    # Desktop 1440x900 & 2560x1080 Left Vertical 3-Tab Navigation Rail verification (with 3-column live layout + Me drill-downs)
    for vw, vh in ((1440, 900), (2560, 1080)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        rail_diag = page.evaluate("""() => {
            const rail = document.getElementById('desktop-left-rail');
            const bot = document.getElementById('mobile-bottom-nav');
            return {
                railVisible: Boolean(rail && getComputedStyle(rail).display !== 'none' && rail.getBoundingClientRect().width >= 48),
                railTabs: rail ? rail.querySelectorAll('.desktop-rail-tab').length : 0,
                bottomHidden: Boolean(bot && getComputedStyle(bot).display === 'none'),
                detailVisible: Boolean(document.getElementById('detail-pane-region')?.getBoundingClientRect().width > 300),
            };
        }""")
        assert rail_diag["railVisible"] and rail_diag["railTabs"] == 3 and rail_diag["bottomHidden"] and rail_diag["detailVisible"], (
            f"Desktop {vw}x{vh} left 3-tab rail + 3-column check failed: {rail_diag}"
        )
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="contacts"]')
        page.wait_for_selector('[data-tab-panel="contacts"]', timeout=4000)
        inspect_floor(page, f"desktop-rail-contacts-{vw}x{vh}")
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="me"]')
        page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-{vw}x{vh}")
        page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]')
        page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-automation-{vw}x{vh}")
        page.click('[data-action="me-subview-back"]')
        page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]', timeout=4000)
        page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]')
        page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-policy-{vw}x{vh}")
        page.click('[data-action="me-subview-back"]')
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="messages"]')
        page.wait_for_timeout(100)

    # Check ALL 7 viewports for zero overflow, >=13px font, <=3px border-radius
    for vw, vh in ((375, 812), (768, 1024), (1024, 768), (1180, 820), (1440, 900), (2560, 1080), (812, 375)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        inspect_floor(page, f"room-view-{vw}x{vh}")

    # Mobile 375x812 UX verification: slim 2-row header, .brand-home-link zero black-screen guard, 4-tab bottom nav & async ask_user answer
    page.set_viewport_size({"width": 375, "height": 812})
    page.wait_for_timeout(150)
    # Close right-pane drawer first if open from desktop test
    if page.evaluate("() => document.getElementById('cockpit-body')?.classList.contains('right-panel-open')"):
        page.click('#right-pane-region [data-action="toggle-right-panel"]')
        page.wait_for_timeout(200)
    if page.locator('#detail-header-region [data-action="back-list"]').is_visible():
        page.click('#detail-header-region [data-action="back-list"]')
        page.wait_for_timeout(150)

    mobile_diag = page.evaluate("""() => ({
        bottomNavVisible: getComputedStyle(document.getElementById('mobile-bottom-nav')).display !== 'none',
        desktopRailHidden: getComputedStyle(document.getElementById('desktop-left-rail')).display === 'none',
        tabCount: document.querySelectorAll('#mobile-bottom-nav .mobile-bottom-tab').length,
        kickerHidden: getComputedStyle(document.querySelector('.session-pane .pane-kicker')).display === 'none',
        scopeHidden: getComputedStyle(document.querySelector('.session-pane .room-scope-strip')).display === 'none',
        quickAddVisible: getComputedStyle(document.querySelector('.mobile-quick-add-wrap')).display !== 'none',
        pathBefore: window.location.pathname,
    })""")
    assert mobile_diag["bottomNavVisible"] and mobile_diag["desktopRailHidden"] and mobile_diag["tabCount"] == 3, (
        f"Expected 3-tab bottom nav (and hidden desktop rail) on 375px: {mobile_diag}"
    )
    assert mobile_diag["kickerHidden"] and mobile_diag["scopeHidden"] and mobile_diag["quickAddVisible"], (
        f"Expected slim 2-row header on 375px: {mobile_diag}"
    )

    # Clicking top-left brand-home-link MUST NOT navigate away to '/' or blank screen
    page.click('a.brand-home-link')
    page.wait_for_timeout(120)
    assert "/remote/chat" in page.url, f"brand-home-link must stay on /remote/chat, navigated to {page.url}"
    assert page.locator('#cockpit-shell').is_visible(), "cockpit-shell must remain visible (no black screen)"

    # Switch across all 3 mobile tabs (contacts -> me -> automation drill-down & answer ask_user -> policy drill-down -> messages)
    page.click('.mobile-bottom-tab[data-mobile-tab="contacts"]')
    page.wait_for_selector('[data-tab-panel="contacts"]', timeout=4000)
    inspect_floor(page, "mobile-tab-contacts-375")

    page.click('.mobile-bottom-tab[data-mobile-tab="me"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]', timeout=4000)
    inspect_floor(page, "mobile-tab-me-375")

    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]')
    page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card.is-pending', timeout=5000)
    inspect_floor(page, "mobile-tab-me-automation-375")
    page.click('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn >> nth=0')
    page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn.is-selected', timeout=3000)
    page.click('[data-tab-panel="me"][data-me-subview="automation"] [data-action="ask-submit"]')
    try:
        page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card.is-settled', timeout=5000)
    except Exception as exc:
        diag = page.evaluate("""() => ({
            cards: Array.from(document.querySelectorAll('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card')).map(c => ({ cls: c.className, qid: c.dataset.questionId })),
            toasts: Array.from(document.querySelectorAll('.toast, .toast-item')).map(t => t.textContent.trim()),
            selectedCount: document.querySelectorAll('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn.is-selected').length,
        })""")
        raise AssertionError(f"ask-submit did not settle card: {diag}; errors={errors}; http_errors={http_errors}") from exc

    page.click('[data-action="me-subview-back"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]', timeout=4000)
    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]')
    page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
    inspect_floor(page, "mobile-tab-me-policy-375")
    page.click('[data-action="me-subview-back"]')

    page.click('.mobile-bottom-tab[data-mobile-tab="messages"]')
    page.wait_for_timeout(100)
    inspect_floor(page, "mobile-tab-messages-375")

    assert len(errors) == 0, f"Browser console/page errors: {errors}"
    browser.close()
    print("GROUP_MESH_7VP_OK")
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair, seeded.room.id], 120000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    t.skip("Playwright Chromium/Edge/Chrome browser binary is unavailable in this environment");
    return;
  }
  assert.equal(pyRes.status, 0, `Group Mesh 7-viewport Playwright gate failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.ok(String(pyRes.stdout || "").includes("GROUP_MESH_7VP_OK"));
});

test("Group Picker 2-column modal keeps online peers with engines: [] and preserves cross-device selections", async () => {
  const modPath = path.join(process.cwd(), "src", "ui", "public", "room-side-module.js");
  const mdPath = path.join(process.cwd(), "src", "ui", "public", "markdown.js");
  const rawSrc = readFileSync(modPath, "utf8");
  const patchedSrc = rawSrc.replace(
    /from\s+["']\/assets\/markdown\.js["']/,
    `from ${JSON.stringify(pathToFileURL(mdPath).href)}`
  );
  const mod = await import(`data:text/javascript;base64,${Buffer.from(patchedSrc, "utf8").toString("base64")}`);

  const baseState = {
    roomModal: "create-room",
    hostDeviceId: "dev-win",
    serverName: "tongli",
    engines: [
      { engine: "codex", available: true },
      { engine: "claude", available: true },
      { engine: "antigravity", available: false },
    ],
    modelsByEngine: {
      codex: { models: [{ id: "gpt-5.4", label: "GPT-5.4" }] },
      claude: { models: [{ id: "claude-sonnet-4", label: "Claude Sonnet 4" }] },
    },
    peersDevices: [
      { deviceId: "dev-win", alias: "tongli", isSelf: true, online: true, status: "online" },
      {
        deviceId: "dev-mac",
        alias: "tonglideMacBook-Air.local",
        isSelf: false,
        online: true,
        status: "online",
        engines: [],
      },
      {
        deviceId: "dev-offline",
        alias: "old-linux-box",
        isSelf: false,
        online: false,
        status: "reconnecting",
      },
    ],
    roomPickerActiveDeviceId: "dev-mac",
    roomPickerSelected: new Map([
      [
        "dev-win::codex",
        {
          key: "dev-win::codex",
          deviceId: "dev-win",
          deviceLabel: "tongli",
          engine: "codex",
          engineName: "Codex",
          model: "gpt-5.4",
        },
      ],
      [
        "dev-mac::claude",
        {
          key: "dev-mac::claude",
          deviceId: "dev-mac",
          deviceLabel: "tonglideMacBook-Air.local",
          engine: "claude",
          engineName: "Claude",
          model: "claude-sonnet-4",
        },
      ],
    ]),
    roomPickerModels: new Map([["dev-mac::claude", "claude-sonnet-4"]]),
    roomPickerTitle: "Cross-Device Squad",
  };

  const devices = mod.buildRoomPickerDevices(baseState, (e) => e.toUpperCase());
  assert.equal(devices.length, 3, "Expected self + online peer + offline peer");
  assert.equal(devices[0].deviceId, "dev-win");
  assert.equal(devices[0].online, true);
  assert.equal(devices[1].deviceId, "dev-mac");
  assert.equal(devices[1].online, true);
  assert.equal(devices[1].items.length, 2, "Online peer with engines: [] must fall back to installed engines");
  assert.equal(devices[2].deviceId, "dev-offline");
  assert.equal(devices[2].online, false);
  assert.equal(devices[2].items.length, 0);

  const html = mod.renderRoomModalsMarkup({
    state: baseState,
    copy: {
      createRoomTag: "GROUP // NEW",
      createRoomTitle: "新建群聊",
      pickerDevicesHeading: "设备",
      pickerContactsHeading: "联系人",
      pickerNoContactsHint: "暂无外部联系人",
      pickerLocalBadge: "本机",
      pickerOfflineBadge: "离线",
      pickerSelectedCount: "{btn} (已选 {n})",
      createBtn: "创建群聊",
    },
    engineLabel: (e) => e.toUpperCase(),
  });

  assert.ok(html.includes("room-modal-picker"), "Modal should use widened 2-column picker class");
  assert.ok(html.includes("room-picker-split"), "Modal should render 2-column split layout");
  assert.ok(html.includes("tonglideMacBook-Air.local"), "Online Mac peer must appear in left sidebar");
  assert.ok(html.includes("old-linux-box") && html.includes("is-offline") && html.includes("离线"), "Offline peer must appear muted with offline badge");
  assert.ok(html.includes("暂无外部联系人"), "Contacts placeholder section must appear in left sidebar");
  assert.ok(html.includes("创建群聊 (已选 2)"), "Footer button must show cross-device selected count");
  assert.ok(html.includes('value="dev-mac::claude"') && html.includes("checked"), "Active Mac device checkbox must reflect preserved selection");
  assert.ok(!html.includes('value="dev-win::codex"'), "Right column must show ONLY the active device's AI engines");
});

test("Cross-device room members never inherit host room.cwd or allowedRoots during join or remote dispatch", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-remcwd-"));
  const dbFile = path.join(tmpRoot, "ui-cache.sqlite");
  const repoDir = path.join(tmpRoot, "host-win-root");
  mkdirSync(repoDir, { recursive: true });

  const localDispatches = [];
  const remoteCalls = [];
  let uiDb = null;
  let service = null;
  let hub = null;

  t.after(async () => {
    try { service?.close?.(); } catch {}
    try { uiDb?.close?.(); } catch {}
    try { await hub?.close?.(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-remote-cwd-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const peerStore = createPeerStore({ config, artifactDir: tmpRoot, allowMemoryFallback: true });
  peerStore.upsertPeer({
    deviceId: "mac_remote_01",
    alias: "MacStudio",
    platform: "darwin",
    permission: "full",
    outboundToken: "lmcp_pt_remote_cwd",
  });
  const peerGateway = {
    async callTool(name, args) {
      remoteCalls.push({ name, args });
      return {
        isError: false,
        structuredContent: {
          task: {
            taskId: `rem_tsk_${remoteCalls.length}`,
            engine: args.engine || "claude",
            sessionId: `rem-sess-${remoteCalls.length}`,
            status: "working",
          },
        },
      };
    },
  };

  hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      ["codex", createMockAgentProvider("codex", (p) => { localDispatches.push(p); })],
    ]),
  });
  uiDb = openUiDb(dbFile);
  service = createRoomService({
    uiDb,
    config,
    agentHub: hub,
    peerStore,
    peerGateway,
    enableScheduleTimer: false,
  });

  const created = service.createRoom({ title: "Cross-OS Mesh", cwd: repoDir });
  const mLocal = service.bindExistingSessionMember(created.room.id, {
    alias: "win-lead",
    engine: "codex",
    sessionId: "11111111-2222-4333-8444-555555555555",
    role: "master",
  });
  const mRemote = service.bindExistingSessionMember(created.room.id, {
    alias: "mac-worker",
    deviceId: "mac_remote_01",
    engine: "claude",
    role: "worker",
  });
  assert.equal(mLocal.cwd, repoDir, "local member must still inherit room.cwd");
  assert.equal(mRemote.cwd, "", "remote member without explicit cwd must NOT inherit host room.cwd");

  // 1. Remote dispatch with blank member.cwd must omit cwd (undefined) so peer uses its own default root
  await service.postHumanMessage(created.room.id, { content: "@mac-worker check status" });
  assert.equal(remoteCalls.length, 1);
  assert.equal(remoteCalls[0].name, "agent_dispatch");
  assert.equal(remoteCalls[0].args.device, "mac_remote_01");
  assert.equal(remoteCalls[0].args.cwd, undefined);

  // 2. Explicit remote cwd must still be forwarded intact
  service.updateMember(created.room.id, mRemote.id, { cwd: "/Users/remote/project" });
  await service.postHumanMessage(created.room.id, { content: "@mac-worker check project" });
  assert.equal(remoteCalls.length, 2);
  assert.equal(remoteCalls[1].args.cwd, "/Users/remote/project");

  // 3. Bot template without sandboxRoot must also isolate remote vs local cwd
  const tpl = service.upsertTemplate({
    name: "Cross-OS Worker",
    engine: "codex",
    sandboxRoot: "",
  });
  const mRemoteTpl = await service.addMemberFromTemplate(created.room.id, {
    templateId: tpl.id,
    alias: "mac-tpl",
    deviceId: "mac_remote_01",
    instantiateNow: true,
  });
  assert.equal(mRemoteTpl.cwd, "", "remote template member must NOT inherit host room.cwd or allowedRoots");
  assert.equal(remoteCalls.length, 3);
  assert.equal(remoteCalls[2].args.cwd, undefined);

  const mLocalTpl = await service.addMemberFromTemplate(created.room.id, {
    templateId: tpl.id,
    alias: "win-tpl",
    instantiateNow: true,
  });
  assert.equal(mLocalTpl.cwd, repoDir, "local template member must still fall back to host room.cwd");
  assert.equal(localDispatches.length, 1);
  assert.equal(localDispatches[0].cwd, repoDir);
});
