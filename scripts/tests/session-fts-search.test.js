import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AgentHub } from "../../src/agents/hub.js";
import { buildMeshSkillFiles } from "../../src/core/mesh.js";
import { extractTurnSearchText, openUiDb } from "../../src/ui/ui-db.js";

test("extractTurnSearchText strips base64 blobs and skips tool-only turns", () => {
  assert.equal(extractTurnSearchText({ kind: "tool", text: "raw tool stdout" }), "");
  const bigBlob = "A".repeat(120);
  const cleaned = extractTurnSearchText({
    kind: "assistant",
    text: `VOC 差评分析结果如下：data:image/png;base64,${bigBlob} 重点关注包装破损。`,
  });
  assert.ok(cleaned.includes("VOC 差评分析结果如下"));
  assert.ok(cleaned.includes("重点关注包装破损"));
  assert.ok(!cleaned.includes(bigBlob));
});

test("ui-db indexes session turns for full-text search (3+ char trigram and 2-char CJK)", () => {
  const db = openUiDb(":memory:");
  assert.ok(db, "node:sqlite should be available");
  try {
    const now = Date.now();
    db.upsertSessions([
      {
        id: "antigravity:conv-voc-1",
        sessionId: "conv-voc-1",
        engine: "antigravity",
        title: "电商数据分析讨论",
        preview: "好的，已保存最终报告",
        cwd: "C:/work/ecom",
        projectKey: "c:/work/ecom",
        projectPath: "C:/work/ecom",
        projectName: "ecom",
        status: "ready",
        mtimeMs: now,
        updatedAt: new Date(now).toISOString(),
        sourcePath: "C:/tmp/conv-voc-1.jsonl",
        sourceMtimeMs: now,
        sourceSize: 1024,
      },
      {
        id: "codex:conv-other-2",
        sessionId: "conv-other-2",
        engine: "codex",
        title: "Docker 部署排查",
        preview: "nginx 重启完成",
        cwd: "C:/work/infra",
        projectKey: "c:/work/infra",
        projectPath: "C:/work/infra",
        projectName: "infra",
        status: "ready",
        mtimeMs: now - 1000,
        updatedAt: new Date(now - 1000).toISOString(),
        sourcePath: "C:/tmp/conv-other-2.jsonl",
        sourceMtimeMs: now - 1000,
        sourceSize: 512,
      },
    ]);

    assert.equal(db.getUnindexedSessions({ limit: 10, parserVer: 1 }).length, 2);

    db.saveSessionTurns("antigravity:conv-voc-1", {
      turns: [
        { kind: "user", text: "帮我汇总一下上个月亚马逊店铺的 VOC 客户之声和核心差评原因" },
        { kind: "tool", text: "SELECT * FROM reviews_secret_tool_only" },
        { kind: "assistant", text: "已完成 Amazon SP-API 评价聚类，主要差评集中在物流时效和说明书缺失。" },
      ],
      sourceMtimeMs: now,
      sourceSize: 1024,
      parserVer: 1,
    });

    const stats = db.getTurnIndexStats();
    assert.equal(stats.totalSessions, 2);
    assert.equal(stats.indexedSessions, 1);
    assert.equal(stats.totalIndexedTurns, 2);

    // 3+ char keyword only inside middle turn (not in title/preview)
    const vocRes = db.querySessions([], { q: "VOC", view: "recent", limit: 20 });
    assert.equal(vocRes.sessions.length, 1);
    assert.equal(vocRes.sessions[0].id, "antigravity:conv-voc-1");
    assert.equal(vocRes.sessions[0].matchSource, "content");
    assert.equal(vocRes.sessions[0].matchSeq, 1);
    assert.ok(vocRes.sessions[0].matchSnippet.includes("VOC"));

    // 2-char CJK keyword only inside body
    const cjkRes = db.querySessions([], { q: "差评", view: "recent", limit: 20 });
    assert.equal(cjkRes.sessions.length, 1);
    assert.equal(cjkRes.sessions[0].id, "antigravity:conv-voc-1");
    assert.equal(cjkRes.sessions[0].matchCount, 2);
    assert.ok(cjkRes.sessions[0].matchSnippet.includes("差评"));

    // Tool-only turn text is NOT indexed
    const toolRes = db.querySessions([], { q: "reviews_secret_tool_only", view: "recent", limit: 20 });
    assert.equal(toolRes.sessions.length, 0);

    // Deleting session cleans up session_turns_fts as well
    db.deleteSessions(["antigravity:conv-voc-1"]);
    const afterDel = db.querySessions([], { q: "VOC", view: "recent", limit: 20 });
    assert.equal(afterDel.sessions.length, 0);
    assert.equal(db.getTurnIndexStats().totalIndexedTurns, 0);
  } finally {
    db.close();
  }
});

test("AgentHub.listAgents delegates query to attached sessionSearcher and returns searchMeta", async () => {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-fts-hub-"));
  const hub = new AgentHub({
    baseDir,
    providers: new Map(),
    defaultCwd: process.cwd(),
  });
  try {
    let receivedArgs = null;
    hub.setSessionSearcher((opts) => {
      receivedArgs = opts;
      return {
        sessions: [
          {
            id: "antigravity:c5dfa565-2242-458a-94d3-66466edbb06c",
            sessionId: "c5dfa565-2242-458a-94d3-66466edbb06c",
            engine: "antigravity",
            title: "VOC 历史调研",
            preview: "已汇总 VOC 结论",
            status: "ready",
            updatedAt: new Date().toISOString(),
            matchSnippet: "…汇总上个月 VOC 差评聚类结果…",
            matchSeq: 4,
            matchCount: 3,
            matchSource: "content",
          },
        ],
        totalMatching: 1,
        usedFts: true,
        indexStats: { totalSessions: 25, indexedSessions: 25, totalIndexedTurns: 420 },
      };
    });

    const res = await hub.listAgents({ query: "VOC", engine: "antigravity", limit: 10 });
    assert.equal(res.ok, true);
    assert.deepEqual(receivedArgs, { q: "VOC", engine: "antigravity", project: "", limit: 10 });
    assert.equal(res.discoveredSessions.length, 1);
    assert.equal(res.discoveredSessions[0].matchSnippet, "…汇总上个月 VOC 差评聚类结果…");
    assert.equal(res.discoveredSessions[0].matchSeq, 4);
    assert.equal(res.discoveredSessions[0].matchSource, "content");
    assert.equal(res.searchMeta.query, "VOC");
    assert.equal(res.searchMeta.usedFts, true);
    assert.equal(res.searchMeta.indexedSessions, 25);
  } finally {
    await hub.close?.().catch(() => {});
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("localmcp-mesh skill docs and mesh.mjs expose session history search", () => {
  const zh = buildMeshSkillFiles("zh");
  const en = buildMeshSkillFiles("en");
  assert.ok(zh["SKILL.md"].includes("全文搜历史会话"));
  assert.ok(zh["SKILL.md"].includes('search "<关键词>"'));
  assert.ok(en["SKILL.md"].includes("search files or session history"));
  assert.ok(en["SKILL.md"].includes('search "<keyword>"'));
  assert.ok(zh["mesh.mjs"].includes('case "search":'));
  assert.ok(zh["mesh.mjs"].includes("flags.query || flags.q"));
});
