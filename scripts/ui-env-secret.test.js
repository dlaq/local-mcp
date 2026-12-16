import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

import { createAgentHub } from "../src/agents/hub.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createAuthService } from "../src/core/auth.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createUiRouter } from "../src/ui/api.js";
import { getUiCopy } from "../src/ui/copy.js";
import {
  buildEnvSafeReplacement,
  detectPotentialSecret,
} from "../src/ui/public/secret-env-helpers.js";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

async function createTestServer(t, { allowWrites = true } = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "lmcp-env-secret-"));
  const homeDir = path.join(tmpRoot, "home");
  const allowedRoot = path.join(tmpRoot, "allowed");
  const outsideDir = path.join(tmpRoot, "outside");
  const projectDir = path.join(allowedRoot, "demo-app");
  await mkdir(homeDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const config = createRuntimeConfig({
    cwd: tmpRoot,
    env: {
      SECRET_KEY: "env-secret-test-key",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: allowedRoot,
      ALLOW_WRITES: allowWrites ? "1" : "0",
      ALLOW_SHELL: "0",
      ALLOW_AGENTS: "1",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || allowedRoot, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir });
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await router.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));

  t.after(async () => {
    router.close();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  return {
    origin: `http://127.0.0.1:${srv.address().port}`,
    tmpRoot,
    allowedRoot,
    projectDir,
    outsideDir,
    auditDir: config.state.auditDir,
  };
}

test("detectPotentialSecret detects common prefixes, assignments, and PEM keys without false positives", () => {
  const cases = [
    ["sk-1234567890abcdef1234", "OPENAI_API_KEY"],
    ["sk-proj-abc123def456ghi789", "OPENAI_API_KEY"],
    ["sk-ant-api03-abcdef1234567890xyz", "ANTHROPIC_API_KEY"],
    ["ghp_1234567890abcdef123456", "GITHUB_TOKEN"],
    ["github_pat_11ABCDEFG0123456789_xyz", "GITHUB_TOKEN"],
    ["AKIAIOSFODNN7EXAMPLE", "AWS_ACCESS_KEY_ID"],
    ["AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBG", "GEMINI_API_KEY"],
    ["xoxb-1234567890-1234567890-abcdef1234", "SLACK_TOKEN"],
  ];

  for (const [token, expectedKey] of cases) {
    const res = detectPotentialSecret(`Please use ${token} for auth`);
    assert.equal(res.detected, true, `Expected detection for ${token}`);
    assert.equal(res.suggestedKey, expectedKey);
    assert.equal(res.extractedValue, token);
    assert.equal(`Please use ${token} for auth`.slice(res.matchStart, res.matchEnd), token);
  }

  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0123456789abcdef\n-----END RSA PRIVATE KEY-----";
  const pemRes = detectPotentialSecret(pem);
  assert.equal(pemRes.detected, true);
  assert.equal(pemRes.suggestedKey, "RSA_PRIVATE_KEY");
  assert.equal(pemRes.extractedValue, pem);

  const assignRes = detectPotentialSecret('Set STRIPE_SECRET="whsec_live_9876543210abcdef" in env');
  assert.equal(assignRes.detected, true);
  assert.equal(assignRes.suggestedKey, "STRIPE_SECRET");
  assert.equal(assignRes.extractedValue, "whsec_live_9876543210abcdef");

  const assignPass = detectPotentialSecret("DB_PASSWORD=my-super-pass#123");
  assert.equal(assignPass.detected, true);
  assert.equal(assignPass.suggestedKey, "DB_PASSWORD");
  assert.equal(assignPass.extractedValue, "my-super-pass#123");

  // False positive guards
  for (const benign of [
    "",
    "hello world",
    "Please inspect src/ui/public/app.js and fix the indent issue.",
    "sk-short",
    "API_KEY=short",
    "API_KEY=<your-api-key>",
    "OPENAI_API_KEY=${OPENAI_API_KEY}",
    "AUTH_TOKEN=https://example.com/callback",
    "TOKEN=xxxxxxxxxxxx",
  ]) {
    const r = detectPotentialSecret(benign);
    assert.equal(r.detected, false, `Unexpected detection for benign input: ${benign}`);
  }
});

test("buildEnvSafeReplacement removes plaintext secret in both standalone and contextual prompts", () => {
  const secretOnly = "sk-proj-abc123def456ghi789";
  const d1 = detectPotentialSecret(secretOnly);
  const out1 = buildEnvSafeReplacement(secretOnly, d1, "OPENAI_API_KEY", ".env");
  assert.ok(!out1.includes(secretOnly));
  assert.ok(out1.includes("OPENAI_API_KEY"));
  assert.ok(out1.includes(".env"));

  const withContext = "请把 OPENAI_API_KEY=sk-proj-abc123def456ghi789 配置到服务里并重启";
  const d2 = detectPotentialSecret(withContext);
  const out2 = buildEnvSafeReplacement(withContext, d2, "OPENAI_API_KEY", ".env");
  assert.ok(!out2.includes("sk-proj-abc123def456ghi789"));
  assert.ok(out2.startsWith("请把 "));
  assert.ok(out2.endsWith(" 配置到服务里并重启"));
  assert.ok(out2.includes("OPENAI_API_KEY"));
  assert.ok(out2.includes(".env"));

  // Duplicated occurrence must also be scrubbed
  const duplicated = `Use ${secretOnly} (backup: ${secretOnly})`;
  const d3 = detectPotentialSecret(duplicated);
  const out3 = buildEnvSafeReplacement(duplicated, d3, "OPENAI_API_KEY", ".env");
  assert.ok(!out3.includes(secretOnly));
});

test("POST /api/ui/workspace/env-secret creates/updates .env, escapes special values, updates .gitignore, and never echoes plaintext", async (t) => {
  const { origin, projectDir, outsideDir, auditDir } = await createTestServer(t, { allowWrites: true });
  await mkdir(path.join(projectDir, ".git"), { recursive: true });

  const secret1 = "sk-proj-verySecretValue123456";
  const res1 = await fetch(`${origin}/api/ui/workspace/env-secret`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectDir, key: "OPENAI_API_KEY", value: secret1 }),
  });
  assert.equal(res1.status, 200);
  const rawBody1 = await res1.text();
  assert.ok(!rawBody1.includes(secret1), "Response must never echo secret plaintext");
  const json1 = JSON.parse(rawBody1);
  assert.deepEqual(json1, {
    ok: true,
    key: "OPENAI_API_KEY",
    envFile: ".env",
    updated: false,
    gitignoreUpdated: true,
  });

  const envPath = path.join(projectDir, ".env");
  const envContent1 = await readFile(envPath, "utf8");
  assert.equal(dotenv.parse(envContent1).OPENAI_API_KEY, secret1);
  assert.equal(await readFile(path.join(projectDir, ".gitignore"), "utf8"), ".env\n");

  if (process.platform !== "win32") {
    const mode = (await stat(envPath)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // Update existing key in-place + test special characters (#, spaces, newline, quotes, backslash)
  await writeFile(envPath, `# header comment\nOTHER_VAR=keep_me\nOPENAI_API_KEY=${secret1}\n`, "utf8");
  const secret2 = "pass #with 'single' space\nline2";
  const res2 = await fetch(`${origin}/api/ui/workspace/env-secret`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectDir, key: "OPENAI_API_KEY", value: secret2 }),
  });
  assert.equal(res2.status, 200);
  const rawBody2 = await res2.text();
  assert.ok(!rawBody2.includes(secret2));
  assert.ok(!rawBody2.includes("pass #with"));
  const json2 = JSON.parse(rawBody2);
  assert.equal(json2.updated, true);
  assert.equal(json2.gitignoreUpdated, false, ".gitignore already ignores .env");

  const envContent2 = await readFile(envPath, "utf8");
  assert.ok(envContent2.includes("# header comment"));
  const parsed2 = dotenv.parse(envContent2);
  assert.equal(parsed2.OTHER_VAR, "keep_me");
  assert.equal(parsed2.OPENAI_API_KEY, secret2);

  // Quotes and backslashes are escaped on a single valid .env line
  const secret3 = 'val "quoted" and \\slash';
  const res3 = await fetch(`${origin}/api/ui/workspace/env-secret`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectDir, key: "QUOTED_SECRET", value: secret3 }),
  });
  assert.equal(res3.status, 200);
  assert.ok(!(await res3.text()).includes('val "quoted"'));
  const envContent3 = await readFile(envPath, "utf8");
  assert.ok(envContent3.includes('QUOTED_SECRET="val \\"quoted\\" and \\\\slash"\n'));
  assert.ok(dotenv.parse(envContent3).QUOTED_SECRET.includes('\\"quoted\\"'));

  // Worktree .git file detection ('.git' as a regular file)
  const worktreeProject = path.join(path.dirname(projectDir), "wt-app");
  await mkdir(worktreeProject, { recursive: true });
  await writeFile(path.join(worktreeProject, ".git"), "gitdir: /some/repo/.git/worktrees/wt-app\n", "utf8");
  await writeFile(path.join(worktreeProject, ".gitignore"), "node_modules/\n", "utf8");
  const wtSecret = "ghp_worktreeSecretToken1234567890";
  const resWt = await fetch(`${origin}/api/ui/workspace/env-secret`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: worktreeProject, key: "GITHUB_TOKEN", value: wtSecret }),
  });
  assert.equal(resWt.status, 200);
  const wtJson = await resWt.json();
  assert.equal(wtJson.gitignoreUpdated, true);
  assert.equal(await readFile(path.join(worktreeProject, ".gitignore"), "utf8"), "node_modules/\n.env\n");

  // Validation & security rejections
  for (const badKey of ["123BAD", "BAD-KEY", "BAD KEY", "A\nB=1", ""]) {
    const badRes = await fetch(`${origin}/api/ui/workspace/env-secret`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: projectDir, key: badKey, value: "secret12345" }),
    });
    assert.equal(badRes.status, 400);
    assert.ok(!(await badRes.text()).includes("secret12345"));
  }

  const traversalRes = await fetch(`${origin}/api/ui/workspace/env-secret`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectDir, envFile: "../.env", key: "API_KEY", value: "secret12345" }),
  });
  assert.equal(traversalRes.status, 400);

  const outsideRes = await fetch(`${origin}/api/ui/workspace/env-secret`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: outsideDir, key: "API_KEY", value: "secret12345" }),
  });
  assert.equal(outsideRes.status, 403);

  // Audit logs must never contain plaintext secrets
  const { readdir } = await import("node:fs/promises");
  const auditFiles = await readdir(auditDir).catch(() => []);
  for (const af of auditFiles) {
    const logText = await readFile(path.join(auditDir, af), "utf8");
    assert.ok(!logText.includes(secret1));
    assert.ok(!logText.includes(wtSecret));
  }
});

test("POST /api/ui/workspace/env-secret respects ALLOW_WRITES=0 permission", async (t) => {
  const { origin, projectDir } = await createTestServer(t, { allowWrites: false });
  const secretVal = "sk-proj-deniedWrite1234567890";
  const res = await fetch(`${origin}/api/ui/workspace/env-secret`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectDir, key: "OPENAI_API_KEY", value: secretVal }),
  });
  assert.equal(res.status, 403);
  const text = await res.text();
  assert.ok(!text.includes(secretVal));
});

test("UI & i18n contracts for secret sniffing banner, plus menu, and 2-field modal", async () => {
  const appSrc = await readFile(path.join(REPO_ROOT, "src", "ui", "public", "app.js"), "utf8");
  const assetsSrc = await readFile(path.join(REPO_ROOT, "src", "ui", "static-assets.js"), "utf8");

  assert.ok(assetsSrc.includes('routePath: "/assets/secret-env-helpers.js"'));
  assert.ok(appSrc.includes('from "/assets/secret-env-helpers.js"'));
  assert.ok(appSrc.includes("composer-secret-region"));
  assert.ok(appSrc.includes("plus-open-env-secret"));
  assert.ok(appSrc.includes("env-secret-form"));
  assert.ok(appSrc.includes("/api/ui/workspace/env-secret"));
  assert.ok(appSrc.includes("toggle-env-secret-visibility"));

  for (const lang of ["zh", "en", "ja"]) {
    const wb = getUiCopy(lang).workbench;
    for (const k of [
      "plusSaveEnvSecret",
      "secretSniffPrompt",
      "secretSniffSaveBtn",
      "secretSniffIgnoreBtn",
      "envSecretModalTitle",
      "envSecretKeyLabel",
      "envSecretValueLabel",
      "envSecretSubmit",
    ]) {
      assert.ok(typeof wb[k] === "string" && wb[k].length > 0, `Missing copy.${lang}.workbench.${k}`);
    }
  }
});
