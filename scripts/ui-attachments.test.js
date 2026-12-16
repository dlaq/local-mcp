import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  buildCompressedFileName,
  buildPastedSnippet,
  COMPRESS_THRESHOLD_BYTES,
  computeScaledDimensions,
  runWithConcurrency,
  shouldCollapsePastedText,
  shouldCompressStaticImage,
  UPLOAD_CONCURRENCY,
} from "../src/ui/public/composer-attachments.js";
import {
  classifyAttachmentKind,
  createAttachmentStore,
  ensureGitExcludeEntry,
  isSafeInlinePreviewMime,
  MAX_ATTACHMENT_BYTES,
  resolveGitExcludePath,
  sanitizeAttachmentFileName,
  sanitizeSessionBucket,
  WORKSPACE_UPLOADS_DIRNAME,
} from "../src/ui/attachments.js";
import { createUiRouter } from "../src/ui/api.js";

test("composer-attachments smart compression and snippet boundaries", () => {
  assert.equal(shouldCompressStaticImage({ size: COMPRESS_THRESHOLD_BYTES, type: "image/png", name: "a.png" }), false);
  assert.equal(shouldCompressStaticImage({ size: COMPRESS_THRESHOLD_BYTES + 1, type: "image/png", name: "a.png" }), true);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "image/jpeg", name: "b.jpg" }), true);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "", name: "c.JPEG" }), true);

  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "image/gif", name: "anim.gif" }), false);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "image/svg+xml", name: "vec.svg" }), false);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "image/webp", name: "already.webp" }), false);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "application/pdf", name: "doc.pdf" }), false);

  assert.deepEqual(computeScaledDimensions(1600, 900, 1920), { width: 1600, height: 900, scaled: false });
  assert.deepEqual(computeScaledDimensions(3840, 2160, 1920), { width: 1920, height: 1080, scaled: true });
  assert.deepEqual(computeScaledDimensions(1080, 3840, 1920), { width: 540, height: 1920, scaled: true });

  assert.equal(buildCompressedFileName("screen.png", "image/webp"), "screen.webp");
  assert.equal(buildCompressedFileName("photo.JPEG", "image/jpeg"), "photo.jpg");
  assert.equal(buildCompressedFileName("clipboard", "image/webp"), "clipboard.webp");

  assert.equal(shouldCollapsePastedText("a".repeat(3000)), false);
  assert.equal(shouldCollapsePastedText("a".repeat(3001)), true);

  const snip = buildPastedSnippet("first header line\nsecond\nthird", 1);
  assert.equal(snip.charCount, 30);
  assert.equal(snip.lineCount, 3);
  assert.equal(snip.title, "first header line");
  assert.equal(snip.expanded, false);
});

test("attachmentStore sanitizes traversal filenames, enforces limits, and serves safe preview MIME", async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-att-test-"));
  try {
    const store = createAttachmentStore({ attachmentsDir: tmpRoot });

    const b1 = sanitizeSessionBucket("../evil/../../session:1");
    assert.ok(!b1.includes("..") && !b1.includes("/") && !b1.includes("\\"));

    assert.equal(sanitizeAttachmentFileName("../../.env", "text/plain"), "attachment.txt");
    assert.equal(sanitizeAttachmentFileName("..\\..\\secret.txt", "text/plain"), "secret.txt");
    assert.equal(sanitizeAttachmentFileName(".env.local", "text/plain"), "attachment.txt");
    assert.equal(classifyAttachmentKind("image/webp", "shot.webp"), "image");
    assert.equal(classifyAttachmentKind("application/pdf", "spec.pdf"), "file");
    assert.equal(isSafeInlinePreviewMime("image/webp"), true);
    assert.equal(isSafeInlinePreviewMime("image/svg+xml"), false);

    const saved = await store.saveAttachment({
      sessionId: "codex:../../escape",
      name: "../../../shot.webp",
      mimeType: "image/webp",
      buffer: Buffer.from("RIFFxxxxWEBP", "utf8"),
    });
    assert.ok(saved.id.startsWith("att_"));
    assert.ok(saved.path.startsWith(tmpRoot));
    assert.ok(existsSync(saved.path));
    assert.equal(readFileSync(saved.path, "utf8"), "RIFFxxxxWEBP");

    const resolved = await store.resolveAttachments([
      { id: saved.id, path: "C:\\Windows\\System32\\drivers\\etc\\hosts" },
      { id: "att_0000000000000000" },
      { id: "../not-valid" },
    ]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].path, saved.path);

    await assert.rejects(
      () =>
        store.saveAttachment({
          sessionId: "codex:1",
          name: "huge.bin",
          mimeType: "application/octet-stream",
          buffer: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
        }),
      (err) => err?.statusCode === 413
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("UI router /api/ui/attachments/upload enforces auth, size limit, and injects verified paths on send", async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-att-"));
  const sentPayloads = [];
  let agentsEnabled = true;

  const router = createUiRouter({
    config: {
      state: {
        secretKey: "test-secret-xyz",
        connectionMode: "tunnel",
        serverName: "test-host",
        uiLanguage: "zh",
        allowedRoots: [tmpHome],
        allowAgents: true,
        permissions: { ALLOW_AGENTS: true },
      },
      getCapabilities: () => ({ agents: agentsEnabled, writes: true, shell: false }),
      resolveAllowedPath: async (p) => p,
    },
    auth: {
      isDirectLoopback: () => false,
      hasValidSecretKey: (req, url) =>
        req.headers["x-secret-key"] === "test-secret-xyz" || url.searchParams.get("secret-key") === "test-secret-xyz",
      publicOrigin: () => "http://127.0.0.1:0",
    },
    audit: { record: async () => {} },
    agentHub: {
      probeAvailability: async () => [],
      listSessions: () => [],
      getSession: () => null,
      store: { listTasks: () => [] },
      events: { on: () => {}, off: () => {} },
      dispatchTask: async (payload) => {
        sentPayloads.push(payload);
        return { ok: true, task: { taskId: "t1", engine: "codex", sessionId: "s1" } };
      },
    },
    homeDir: tmpHome,
    dbPath: path.join(tmpHome, "ui.db"),
    attachmentsDir: path.join(tmpHome, "attachments"),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const handled = await router.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Rejects unauthenticated upload
    const unauthRes = await fetch(`${baseUrl}/api/ui/attachments/upload?name=a.png`, {
      method: "POST",
      body: Buffer.from("png"),
    });
    assert.equal(unauthRes.status, 401);

    // 2. Rejects upload when allowAgents is disabled
    agentsEnabled = false;
    const forbidRes = await fetch(`${baseUrl}/api/ui/attachments/upload?name=a.png`, {
      method: "POST",
      headers: { "x-secret-key": "test-secret-xyz", "Content-Type": "image/png" },
      body: Buffer.from("png"),
    });
    assert.equal(forbidRes.status, 403);
    agentsEnabled = true;

    // 3. Rejects oversized upload (413)
    const bigRes = await fetch(`${baseUrl}/api/ui/attachments/upload?name=huge.bin`, {
      method: "POST",
      headers: {
        "x-secret-key": "test-secret-xyz",
        "Content-Type": "application/octet-stream",
      },
      body: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1024),
    });
    assert.equal(bigRes.status, 413);

    // 4. Accepts valid raw binary upload & serves safe preview
    const upRes = await fetch(`${baseUrl}/api/ui/attachments/upload?sessionId=codex:s1&name=shot.webp&mime=image/webp`, {
      method: "POST",
      headers: { "x-secret-key": "test-secret-xyz", "Content-Type": "image/webp" },
      body: Buffer.from("RIFFWEBP"),
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.attachment.name, "shot.webp");
    assert.ok(upJson.attachment.path.startsWith(path.join(tmpHome, "attachments")));

    const previewRes = await fetch(`${baseUrl}${upJson.attachment.previewUrl}`, {
      headers: { "x-secret-key": "test-secret-xyz" },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get("content-type"), "image/webp");
    assert.equal(Buffer.from(await previewRes.arrayBuffer()).toString("utf8"), "RIFFWEBP");

    // 5. Forces Content-Disposition attachment on SVG/active content
    const svgUp = await fetch(`${baseUrl}/api/ui/attachments/upload?sessionId=codex:s1&name=bad.svg&mime=image/svg+xml`, {
      method: "POST",
      headers: { "x-secret-key": "test-secret-xyz", "Content-Type": "image/svg+xml" },
      body: Buffer.from("<svg><script>alert(1)</script></svg>"),
    });
    const svgJson = await svgUp.json();
    const svgPreview = await fetch(`${baseUrl}${svgJson.attachment.previewUrl}`, {
      headers: { "x-secret-key": "test-secret-xyz" },
    });
    assert.equal(svgPreview.headers.get("content-type"), "application/octet-stream");
    assert.match(svgPreview.headers.get("content-disposition") || "", /^attachment;/);

    // 6. Create session ignores forged attachment path and uses verified store path
    const createRes = await fetch(`${baseUrl}/api/ui/sessions/create`, {
      method: "POST",
      headers: { "x-secret-key": "test-secret-xyz", "Content-Type": "application/json" },
      body: JSON.stringify({
        engine: "codex",
        cwd: tmpHome,
        prompt: "",
        attachments: [
          { id: upJson.attachment.id, path: "C:\\Windows\\win.ini" },
          { id: "att_ffffffffffffffff", path: "C:\\Windows\\win.ini" },
        ],
        snippets: [{ title: "Log", content: "x".repeat(3100) }],
      }),
    });
    assert.equal(createRes.status, 200);
    assert.equal(sentPayloads.length, 1);
    const sentPrompt = sentPayloads[0].prompt;
    assert.ok(sentPrompt.includes(upJson.attachment.path));
    assert.ok(!sentPrompt.includes("win.ini"));
    assert.ok(sentPrompt.includes("[PASTED SNIPPET: Log]"));
    assert.ok(!sentPrompt.includes("test-secret-xyz"));
  } finally {
    router.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("composer-attachments exposes 250KB fast-path threshold and bounded runWithConcurrency", async () => {
  assert.equal(COMPRESS_THRESHOLD_BYTES, 250 * 1024);
  assert.equal(UPLOAD_CONCURRENCY, 4);
  assert.equal(shouldCompressStaticImage({ size: 240 * 1024, type: "image/png", name: "small.png" }), false);
  assert.equal(shouldCompressStaticImage({ size: 260 * 1024, type: "image/png", name: "big.png" }), true);

  let active = 0;
  let maxActive = 0;
  const results = await runWithConcurrency([10, 20, 30, 40, 50, 60], 3, async (val) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return val * 2;
  });
  assert.ok(maxActive <= 3 && maxActive >= 2, `Expected concurrency 2..3, got ${maxActive}`);
  assert.deepEqual(
    results.map((r) => r.value),
    [20, 40, 60, 80, 100, 120]
  );
});

test("workspace .local-mcp-uploads landing, git exclude idempotency (repo & worktree), streaming write, and cwd ownership validation", async () => {
  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-ws-att-")));
  const repoDir = path.join(tmpRoot, "repo");
  const wtDir = path.join(tmpRoot, "wt-feature");
  const outsideDir = path.join(tmpRoot, "outside");
  const fallbackDir = path.join(tmpRoot, "fallback-att");

  mkdirSync(path.join(repoDir, ".git", "worktrees", "wt-feature"), { recursive: true });
  mkdirSync(path.join(repoDir, ".git", "info"), { recursive: true });
  writeFileSync(path.join(repoDir, ".git", "info", "exclude"), "# base\n*.log\n", "utf8");
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(
    path.join(wtDir, ".git"),
    `gitdir: ${path.join(repoDir, ".git", "worktrees", "wt-feature")}\n`,
    "utf8"
  );
  writeFileSync(path.join(repoDir, ".git", "worktrees", "wt-feature", "commondir"), "../..\n", "utf8");
  mkdirSync(outsideDir, { recursive: true });

  // Verify git exclude path resolution for repo & worktree
  assert.equal(await resolveGitExcludePath(repoDir), path.join(repoDir, ".git", "info", "exclude"));
  assert.equal(await resolveGitExcludePath(wtDir), path.join(repoDir, ".git", "info", "exclude"));
  assert.equal(await resolveGitExcludePath(outsideDir), "");

  // Verify idempotent concurrent exclude writes
  await Promise.all([
    ensureGitExcludeEntry(wtDir),
    ensureGitExcludeEntry(wtDir),
    ensureGitExcludeEntry(repoDir),
  ]);
  const excludeContent = readFileSync(path.join(repoDir, ".git", "info", "exclude"), "utf8");
  const matches = excludeContent.match(/\.local-mcp-uploads\//g) || [];
  assert.equal(matches.length, 1, "Exclude entry must be appended idempotently once");

  // Verify streaming write & size enforcement
  const store = createAttachmentStore({ attachmentsDir: fallbackDir, maxBytes: 1024 });
  const streamSaved = await store.saveAttachmentStream({
    sessionId: "codex:ws-1",
    workspaceDir: wtDir,
    name: "diagram.webp",
    mimeType: "image/webp",
    stream: Readable.from([Buffer.from("RIFF"), Buffer.from("WEBP")]),
  });
  assert.ok(streamSaved.path.startsWith(path.join(wtDir, WORKSPACE_UPLOADS_DIRNAME)));
  assert.equal(streamSaved.relativePath.startsWith(`${WORKSPACE_UPLOADS_DIRNAME}/`), true);
  assert.equal(readFileSync(streamSaved.path, "utf8"), "RIFFWEBP");

  await assert.rejects(
    () =>
      store.saveAttachmentStream({
        sessionId: "codex:ws-1",
        workspaceDir: wtDir,
        name: "too-big.bin",
        mimeType: "application/octet-stream",
        stream: Readable.from([Buffer.alloc(600), Buffer.alloc(600)]),
      }),
    (err) => err?.statusCode === 413
  );

  // Router end-to-end: sessionId resolves cwd -> lands in <cwd>/.local-mcp-uploads, forged cwd outside allowedRoots falls back safely
  const homeDir = path.join(tmpRoot, "home");
  mkdirSync(path.join(homeDir, ".codex", "sessions", "2026", "12", "11"), { recursive: true });
  const sid = "019f2222-3333-7444-8555-666666666666";
  writeFileSync(
    path.join(homeDir, ".codex", "sessions", "2026", "12", "11", `rollout-2026-12-11T10-00-00-${sid}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: repoDir } }) + "\n",
    "utf8"
  );

  const sentPayloads = [];
  const router = createUiRouter({
    config: {
      state: {
        secretKey: "ws-att-secret",
        connectionMode: "tunnel",
        serverName: "test-host",
        uiLanguage: "zh",
        allowedRoots: [repoDir, wtDir],
        allowAgents: true,
        permissions: { ALLOW_AGENTS: true },
      },
      getCapabilities: () => ({ agents: true, writes: true, shell: false }),
      resolveAllowedPath: async (p) => path.resolve(p),
    },
    auth: {
      isDirectLoopback: () => false,
      hasValidSecretKey: (req) => req.headers["x-secret-key"] === "ws-att-secret",
      publicOrigin: () => "http://127.0.0.1:0",
    },
    audit: { record: async () => {} },
    agentHub: {
      probeEngines: () => [],
      probeAvailability: async () => [],
      listSessions: () => [],
      getSession: () => null,
      store: { listTasks: () => [], listRegistered: () => [], onOutputChunk: () => () => {} },
      events: { on: () => {}, off: () => {} },
      dispatchTask: async (payload) => {
        sentPayloads.push(payload);
        return { ok: true, task: { taskId: "t1", engine: "codex", sessionId: sid } };
      },
    },
    homeDir,
    dbPath: path.join(tmpRoot, "ui.db"),
    attachmentsDir: fallbackDir,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const handled = await router.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Session's own cwd wins over forged client cwd
    const upSession = await fetch(
      `${baseUrl}/api/ui/attachments/upload?sessionId=${encodeURIComponent(`codex:${sid}`)}&cwd=${encodeURIComponent(outsideDir)}&name=shot.webp&mime=image/webp`,
      {
        method: "POST",
        headers: { "x-secret-key": "ws-att-secret", "Content-Type": "image/webp" },
        body: Buffer.from("RIFFWS"),
      }
    );
    assert.equal(upSession.status, 200);
    const upJson = await upSession.json();
    assert.ok(upJson.attachment.path.startsWith(path.join(repoDir, WORKSPACE_UPLOADS_DIRNAME)));
    assert.ok(existsSync(upJson.attachment.path));

    // Preview serves workspace attachment with auth
    const previewUnauth = await fetch(`${baseUrl}${upJson.attachment.previewUrl}`);
    assert.equal(previewUnauth.status, 401);
    const previewAuth = await fetch(`${baseUrl}${upJson.attachment.previewUrl}`, {
      headers: { "x-secret-key": "ws-att-secret" },
    });
    assert.equal(previewAuth.status, 200);
    assert.equal(await previewAuth.text(), "RIFFWS");

    // Outside cwd with unknown session falls back to fallbackDir (never writes to outsideDir)
    const upFallback = await fetch(
      `${baseUrl}/api/ui/attachments/upload?sessionId=codex:unknown&cwd=${encodeURIComponent(outsideDir)}&name=note.txt&mime=text/plain`,
      {
        method: "POST",
        headers: { "x-secret-key": "ws-att-secret", "Content-Type": "text/plain" },
        body: Buffer.from("hello"),
      }
    );
    assert.equal(upFallback.status, 200);
    const fbJson = await upFallback.json();
    assert.ok(fbJson.attachment.path.startsWith(fallbackDir));
    assert.equal(existsSync(path.join(outsideDir, WORKSPACE_UPLOADS_DIRNAME)), false);

    // buildEnhancedPrompt places exact path cleanly without trailing quotes
    const createRes = await fetch(`${baseUrl}/api/ui/sessions/create`, {
      method: "POST",
      headers: { "x-secret-key": "ws-att-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        engine: "codex",
        cwd: repoDir,
        prompt: "Read the screenshot",
        attachments: [{ id: upJson.attachment.id }],
      }),
    });
    assert.equal(createRes.status, 200);
    assert.equal(sentPayloads.length, 1);
    const lines = sentPayloads[0].prompt.split(/\r?\n/).map((l) => l.trim());
    assert.ok(lines.includes(upJson.attachment.path), "Attachment exact path must appear cleanly on its own line");
  } finally {
    router.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
