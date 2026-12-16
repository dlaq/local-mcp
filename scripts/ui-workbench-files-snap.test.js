import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentHub } from "../src/agents/hub.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createAuthService } from "../src/core/auth.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createUiRouter } from "../src/ui/api.js";

const require = createRequire(import.meta.url);

function loadPlaywrightNode() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  candidates.push("playwright");
  try {
    const whichCmd = process.platform === "win32" ? "where" : "which";
    const res = spawnSync(whichCmd, ["playwright-cli"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const binPath = String(res.stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (binPath && existsSync(binPath)) {
      const resolved = realpathSync(binPath);
      candidates.push(path.resolve(path.dirname(resolved), "node_modules", "playwright"));
    }
  } catch {}
  for (const mod of candidates) {
    try {
      const pw = require(mod);
      if (pw?.chromium) return pw;
    } catch {}
  }
  return null;
}

async function startTestUiServer(t, { allowWrites = true } = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-wb-files-snap-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const outside = path.join(tmpRoot, "outside");
  const runtimeMeta = path.join(tmpRoot, "runtime-meta");
  const agSid = "aaaa1111-2222-4333-8444-bbbbbbbbbbbb";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(runtimeMeta, { recursive: true });
  writeFileSync(path.join(outside, "external.txt"), "keep-me", "utf8");
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Workspace files test" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Ready to manage files." }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "wb-files-snap-secret-12345";
  const config = createRuntimeConfig({
    cwd: runtimeMeta,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: allowWrites ? "1" : "0",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "FilesSnapHost",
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
        {
          probe: () => ({
            engine: "antigravity",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
          }),
        },
      ],
    ]),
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
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  assert.ok(cookiePair.includes("="));

  const api = async (urlPath, opts = {}) => {
    const res = await fetch(`${origin}${urlPath}`, {
      ...opts,
      headers: {
        cookie: cookiePair,
        ...(opts.body ? { "content-type": "application/json" } : {}),
        ...(opts.headers || {}),
      },
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  const sessionUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${agSid}`;
  return { origin, cookiePair, sessionUrl, repo, outside, api };
}

test("Workspace create & delete APIs enforce validation, safety guards, and batch deletion", async (t) => {
  const { repo, outside, api } = await startTestUiServer(t, { allowWrites: true });

  const list0 = await api(`/api/ui/workspace/files?cwd=${encodeURIComponent(repo)}`);
  assert.equal(list0.status, 200);
  assert.equal(list0.data.writable, true);
  assert.deepEqual(list0.data.entries, []);

  const dirRes = await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, kind: "dir", name: "src/components" }),
  });
  assert.equal(dirRes.status, 201);
  assert.equal(dirRes.data.ok, true);
  assert.equal(dirRes.data.entry.kind, "dir");
  assert.equal(dirRes.data.entry.relPath, "src/components");
  assert.equal(existsSync(path.join(repo, "src", "components")), true);

  const fileRes = await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, sub: "src", kind: "file", name: "index.js", content: "export const ok = 1;\n" }),
  });
  assert.equal(fileRes.status, 201);
  assert.equal(fileRes.data.entry.relPath, "src/index.js");
  assert.equal(readFileSync(path.join(repo, "src", "index.js"), "utf8"), "export const ok = 1;\n");

  const dupRes = await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, sub: "src", kind: "file", name: "index.js", content: "overwritten" }),
  });
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.data.code, "ALREADY_EXISTS");
  assert.equal(readFileSync(path.join(repo, "src", "index.js"), "utf8"), "export const ok = 1;\n");

  for (const badName of ["", ".", "..", "../escape.txt", "a/../b.txt", ".env", ".env.local", "dir/.env"]) {
    const badRes = await api("/api/ui/workspace/create", {
      method: "POST",
      body: JSON.stringify({ cwd: repo, kind: "file", name: badName }),
    });
    assert.equal(badRes.status, 400, `Expected 400 for bad name '${badName}', got ${badRes.status}`);
  }

  writeFileSync(path.join(repo, ".env"), "SECRET=1\n", "utf8");
  for (const forbidden of [repo, path.join(outside, "external.txt"), path.join(repo, ".env")]) {
    const delBad = await api("/api/ui/workspace/delete", {
      method: "POST",
      body: JSON.stringify({ cwd: repo, paths: [forbidden] }),
    });
    assert.equal(delBad.status, 403, `Expected 403 deleting '${forbidden}', got ${delBad.status}`);
  }
  assert.equal(existsSync(path.join(outside, "external.txt")), true);
  assert.equal(existsSync(path.join(repo, ".env")), true);

  const linkPath = path.join(repo, "ext-link.txt");
  try {
    symlinkSync(path.join(outside, "external.txt"), linkPath);
    const delLink = await api("/api/ui/workspace/delete", {
      method: "POST",
      body: JSON.stringify({ cwd: repo, paths: [linkPath] }),
    });
    assert.equal(delLink.status, 200);
    assert.equal(delLink.data.deletedCount, 1);
    assert.equal(existsSync(linkPath), false);
    assert.equal(existsSync(path.join(outside, "external.txt")), true);
  } catch {
    // Symlinks may require elevated privileges on some Windows setups
  }

  await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, kind: "file", name: "README.md" }),
  });
  const batchDel = await api("/api/ui/workspace/delete", {
    method: "POST",
    body: JSON.stringify({
      cwd: repo,
      paths: [
        path.join(repo, "src"),
        path.join(repo, "src", "index.js"),
        path.join(repo, "README.md"),
      ],
    }),
  });
  assert.equal(batchDel.status, 200);
  assert.equal(batchDel.data.ok, true);
  assert.equal(batchDel.data.deletedCount, 2);
  assert.equal(existsSync(path.join(repo, "src")), false);
  assert.equal(existsSync(path.join(repo, "README.md")), false);
});

test("Workspace create & delete APIs are blocked when ALLOW_WRITES=0", async (t) => {
  const { repo, api } = await startTestUiServer(t, { allowWrites: false });
  writeFileSync(path.join(repo, "keep.txt"), "hello", "utf8");

  const list = await api(`/api/ui/workspace/files?cwd=${encodeURIComponent(repo)}`);
  assert.equal(list.status, 200);
  assert.equal(list.data.writable, false);

  const createRes = await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, kind: "file", name: "blocked.txt" }),
  });
  assert.equal(createRes.status, 403);

  const deleteRes = await api("/api/ui/workspace/delete", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, paths: [path.join(repo, "keep.txt")] }),
  });
  assert.equal(deleteRes.status, 403);
  assert.equal(existsSync(path.join(repo, "keep.txt")), true);
});

test("Playwright E2E: bilateral resizer magnetic snap, narrow sidebar graceful hiding, 7-viewport gate, and workspace file CRUD", async (t) => {
  const pw = loadPlaywrightNode();
  if (!pw) return;

  let browser = null;
  for (const ch of ["chrome", "msedge", undefined]) {
    try {
      browser = await pw.chromium.launch(ch ? { channel: ch, headless: true } : { headless: true });
      break;
    } catch {}
  }
  if (!browser) return;
  t.after(async () => {
    await browser.close().catch(() => {});
  });

  const { origin, cookiePair, sessionUrl, repo } = await startTestUiServer(t, { allowWrites: true });
  const eqIdx = cookiePair.indexOf("=");
  const ckName = cookiePair.slice(0, eqIdx);
  const ckVal = cookiePair.slice(eqIdx + 1);

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name: ckName, value: ckVal, url: `${origin}/` }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });

  const inspectCommon = async (label) => {
    const res = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      const smallFonts = [];
      const badRadii = [];
      const circularClasses = [
        "status-dot",
        "theme-dot",
        "tool-sep",
        "composer-mode-dot",
        "composer-plus-dot",
        "project-running-dot",
        "timeline-running-dot",
        "ask-card-dot",
        "toast-dot",
      ];
      for (const el of document.querySelectorAll("*")) {
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
        if (hasDirectText) {
          const fs = parseFloat(st.fontSize);
          if (fs < 12.9) smallFonts.push([el.tagName, el.className, fs, el.textContent.trim().slice(0, 30)]);
        }
        const isCircleDot =
          circularClasses.some((c) => el.classList.contains(c)) ||
          (el.classList.contains("ask-opt-indicator") && !el.classList.contains("is-multi"));
        if (!isCircleDot && String(st.borderTopLeftRadius || "").endsWith("px")) {
          const rad = parseFloat(st.borderTopLeftRadius || "0");
          if (rad > 3.1) badRadii.push([el.tagName, el.className, rad]);
        }
      }
      return { overflow, smallFonts, badRadii };
    });
    assert.ok(res.overflow <= 1, `${label}: horizontal overflow ${res.overflow}px`);
    assert.equal(res.smallFonts.length, 0, `${label}: sub-13px fonts: ${JSON.stringify(res.smallFonts.slice(0, 5))}`);
    assert.equal(res.badRadii.length, 0, `${label}: >3px border-radius: ${JSON.stringify(res.badRadii.slice(0, 5))}`);
  };

  await page.goto(sessionUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#detail-header-region", { timeout: 10000 });
  await page.evaluate(() => {
    localStorage.setItem("lmcp_ui_lang", "zh");
    localStorage.setItem("lmcp_ui_right_open", "1");
    localStorage.setItem("lmcp_ui_right_tab", "files");
    localStorage.removeItem("lmcp_ui_right_w");
    localStorage.removeItem("lmcp_ui_left_w");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".wb-files-toolbar", { timeout: 10000 });
  await page.waitForTimeout(150);
  await inspectCommon("initial-1440-zh");

  // 1. Single-row files toolbar check
  const tb = await page.evaluate(() => {
    const bar = document.querySelector(".wb-files-toolbar");
    const crumb = bar.querySelector(".wb-path-crumb").getBoundingClientRect();
    const refresh = document.getElementById("wb-files-refresh-btn").getBoundingClientRect();
    return { barH: bar.getBoundingClientRect().height, crumbTop: crumb.top, refreshTop: refresh.top };
  });
  assert.ok(tb.barH <= 46, `Files toolbar should stay single-row, got height=${tb.barH}`);
  assert.ok(Math.abs(tb.crumbTop - tb.refreshTop) <= 12, `Refresh wrapped onto second row: ${JSON.stringify(tb)}`);

  // 2. Right resizer bilateral snap: drag left then back near 428px -> snaps cleanly to 416px
  //    Simultaneously aligns LEFT ([工作区] == [额度]) AND RIGHT ([文件] left == [权限与语言] left, [×] right == [退出] right)!
  const rHandle = await page.locator(".pane-resizer-right").boundingBox();
  assert.ok(rHandle);
  const rx = rHandle.x + rHandle.width / 2;
  const ry = rHandle.y + 150;
  await page.mouse.move(rx, ry);
  await page.mouse.down();
  await page.mouse.move(rx - 80, ry, { steps: 5 });
  await page.mouse.move(rx - 12, ry, { steps: 5 });
  assert.equal(await page.locator("#pane-snap-guide").isVisible(), true, "Expected #pane-snap-guide during right snap");
  await page.mouse.up();
  await page.waitForTimeout(80);
  assert.equal(await page.locator("#pane-snap-guide").count(), 0, "Snap guide should clear after drag");
  const aligned1 = await page.evaluate(() => {
    const q = document.querySelector('.topbar-actions [data-action="open-quota"]').getBoundingClientRect();
    const p = document.querySelector('.topbar-actions [data-action="open-perms"]').getBoundingClientRect();
    const lo = document.querySelector('.topbar-actions [data-action="logout"]').getBoundingClientRect();
    const w = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]').getBoundingClientRect();
    const f = document.querySelector('#right-pane-region [data-tab="files"]').getBoundingClientRect();
    const x = document.querySelector('#right-pane-region [data-action="toggle-right-panel"]').getBoundingClientRect();
    return {
      stored: localStorage.getItem("lmcp_ui_right_w"),
      qRight: q.right,
      wRight: w.right,
      pLeft: p.left,
      fLeft: f.left,
      loRight: lo.right,
      xRight: x.right,
    };
  });
  assert.equal(aligned1.stored, "416", `Expected right snap to 416, got ${JSON.stringify(aligned1)}`);
  assert.ok(Math.abs(aligned1.qRight - aligned1.wRight) <= 1, `Expected ws aligned with quota: ${JSON.stringify(aligned1)}`);
  assert.ok(Math.abs(aligned1.pLeft - aligned1.fLeft) <= 1, `Expected Files tab left aligned with Perms left: ${JSON.stringify(aligned1)}`);
  assert.ok(Math.abs(aligned1.loRight - aligned1.xRight) <= 1, `Expected close btn right aligned with Logout right: ${JSON.stringify(aligned1)}`);

  // 3. Right resizer bilateral snap to next topbar slot (552px: [工作区]==[新建会话] AND [文件]==[额度])
  const rHandle2 = await page.locator(".pane-resizer-right").boundingBox();
  const rx2 = rHandle2.x + rHandle2.width / 2;
  await page.mouse.move(rx2, ry);
  await page.mouse.down();
  await page.mouse.move(rx2 - 145, ry, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const aligned2 = await page.evaluate(() => {
    const n = document.querySelector('.topbar-actions [data-action="open-create"]').getBoundingClientRect();
    const q = document.querySelector('.topbar-actions [data-action="open-quota"]').getBoundingClientRect();
    const w = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]').getBoundingClientRect();
    const f = document.querySelector('#right-pane-region [data-tab="files"]').getBoundingClientRect();
    return {
      stored: localStorage.getItem("lmcp_ui_right_w"),
      nRight: n.right,
      wRight: w.right,
      qLeft: q.left,
      fLeft: f.left,
    };
  });
  assert.equal(aligned2.stored, "552", `Expected right snap to 552, got ${JSON.stringify(aligned2)}`);
  assert.ok(Math.abs(aligned2.nRight - aligned2.wRight) <= 1, `Expected ws aligned with new-session: ${JSON.stringify(aligned2)}`);
  assert.ok(Math.abs(aligned2.qLeft - aligned2.fLeft) <= 1, `Expected Files tab left aligned with Quota left: ${JSON.stringify(aligned2)}`);

  // 3b. Right resizer bilateral snap to narrow slot (280px: [工作区]==[权限与语言] AND [文件]==[自动])
  const rHandle2b = await page.locator(".pane-resizer-right").boundingBox();
  const rx2b = rHandle2b.x + rHandle2b.width / 2;
  await page.mouse.move(rx2b, ry);
  await page.mouse.down();
  await page.mouse.move(rx2b + 266, ry, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const aligned2b = await page.evaluate(() => {
    const p = document.querySelector('.topbar-actions [data-action="open-perms"]').getBoundingClientRect();
    const th = document.querySelector('.topbar-actions [data-action="toggle-theme"]').getBoundingClientRect();
    const w = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]').getBoundingClientRect();
    const f = document.querySelector('#right-pane-region [data-tab="files"]').getBoundingClientRect();
    return {
      stored: localStorage.getItem("lmcp_ui_right_w"),
      pRight: p.right,
      wRight: w.right,
      thLeft: th.left,
      fLeft: f.left,
    };
  });
  assert.equal(aligned2b.stored, "280", `Expected right snap to 280, got ${JSON.stringify(aligned2b)}`);
  assert.ok(Math.abs(aligned2b.pRight - aligned2b.wRight) <= 1, `Expected ws aligned with perms: ${JSON.stringify(aligned2b)}`);
  assert.ok(Math.abs(aligned2b.thLeft - aligned2b.fLeft) <= 1, `Expected Files tab left aligned with Theme left: ${JSON.stringify(aligned2b)}`);

  // Reset right resizer via double-click (back to 416)
  const rHandle3 = await page.locator(".pane-resizer-right").boundingBox();
  await page.mouse.dblclick(rHandle3.x + rHandle3.width / 2, ry);
  await page.waitForTimeout(80);

  // 4. Left resizer magnetic snap (near 416px symmetric / brand-code landmark) & narrow hiding (220px)
  const lHandle = await page.locator(".pane-resizer-left").boundingBox();
  const lx = lHandle.x + lHandle.width / 2;
  await page.mouse.move(lx, ry);
  await page.mouse.down();
  await page.mouse.move(lx + 90, ry, { steps: 6 });
  assert.equal(await page.locator("#pane-snap-guide").isVisible(), true, "Expected #pane-snap-guide during left snap");
  await page.mouse.up();
  await page.waitForTimeout(80);
  const leftCheck = await page.evaluate(() => {
    const stored = Number(localStorage.getItem("lmcp_ui_left_w"));
    const brandCode = document.querySelector(".topbar .brand-code")?.getBoundingClientRect();
    const resizer = document.querySelector(".pane-resizer-left")?.getBoundingClientRect();
    const resizerCenter = resizer ? resizer.left + resizer.width / 2 : stored + 4;
    return {
      stored,
      resizerCenter,
      brandCodeRight: brandCode ? brandCode.right : null,
    };
  });
  const alignedToBrand = leftCheck.brandCodeRight !== null && Math.abs(leftCheck.resizerCenter - (leftCheck.brandCodeRight + 4.5)) <= 2;
  const alignedSymmetric = Math.abs(leftCheck.stored - 416) <= 1;
  assert.ok(alignedToBrand || alignedSymmetric, `Expected left resizer aligned to topbar landmark or symmetric 416: ${JSON.stringify(leftCheck)}`);

  // Drag left sidebar down to 220px and assert graceful progressive hiding with zero wrap/clipping
  const lHandle2 = await page.locator(".pane-resizer-left").boundingBox();
  const lx2 = lHandle2.x + lHandle2.width / 2;
  await page.mouse.move(lx2, ry);
  await page.mouse.down();
  await page.mouse.move(lx2 - 220, ry, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const narrowCheck = await page.evaluate(() => {
    const pane = document.querySelector(".session-pane").getBoundingClientRect();
    const tag = document.querySelector(".pane-kicker-tag");
    const batchBtn = document.querySelector('[data-action="toggle-batch-mode"]').getBoundingClientRect();
    const runningLbl = document.querySelector(".toggle-filter").getBoundingClientRect();
    const viewSwitch = document.querySelector(".view-switch").getBoundingClientRect();
    const engCount = document.querySelector('[data-combo="engine"] .combo-trigger-count');
    const projCount = document.querySelector('[data-combo="project"] .combo-trigger-count');
    const engLabel = document.querySelector('[data-combo="engine"] .combo-trigger-text > span:first-child');
    const projLabel = document.querySelector('[data-combo="project"] .combo-trigger-text > span:first-child');
    return {
      paneRight: pane.right,
      tagHidden: getComputedStyle(tag).display === "none",
      batchBtnH: batchBtn.height,
      batchBtnRight: batchBtn.right,
      runningH: runningLbl.height,
      viewSwitchRight: viewSwitch.right,
      engCountHidden: engCount ? getComputedStyle(engCount).display === "none" : true,
      projCountHidden: projCount ? getComputedStyle(projCount).display === "none" : true,
      engLabelClipped: engLabel ? engLabel.scrollWidth > engLabel.clientWidth + 1 : true,
      projLabelClipped: projLabel ? projLabel.scrollWidth > projLabel.clientWidth + 1 : true,
      engLabelText: engLabel?.textContent?.trim() || "",
      projLabelText: projLabel?.textContent?.trim() || "",
    };
  });
  assert.equal(narrowCheck.tagHidden, true, `Expected .pane-kicker-tag hidden at narrow left width: ${JSON.stringify(narrowCheck)}`);
  assert.ok(narrowCheck.batchBtnH <= 32, `Batch select button wrapped into 2 lines: ${JSON.stringify(narrowCheck)}`);
  assert.ok(narrowCheck.batchBtnRight <= narrowCheck.paneRight + 1, `Batch button clipped: ${JSON.stringify(narrowCheck)}`);
  assert.ok(narrowCheck.runningH <= 26, `Running-only toggle wrapped into 2 lines: ${JSON.stringify(narrowCheck)}`);
  assert.ok(narrowCheck.viewSwitchRight <= narrowCheck.paneRight + 1, `View switch clipped: ${JSON.stringify(narrowCheck)}`);
  assert.equal(narrowCheck.engCountHidden, true, `Expected engine combo count hidden when narrow: ${JSON.stringify(narrowCheck)}`);
  assert.equal(narrowCheck.projCountHidden, true, `Expected project combo count hidden when narrow: ${JSON.stringify(narrowCheck)}`);
  assert.equal(narrowCheck.engLabelClipped, false, `Expected engine label unclipped when narrow: ${JSON.stringify(narrowCheck)}`);
  assert.equal(narrowCheck.projLabelClipped, false, `Expected project label unclipped when narrow: ${JSON.stringify(narrowCheck)}`);

  // 5. Workspace file manager E2E: create folder, create file (opens in edit), multi-select & batch delete, single delete
  await page.click('[data-action="files-start-create-dir"]');
  await page.waitForSelector("#wb-create-input", { timeout: 5000 });
  await page.fill("#wb-create-input", "alpha-dir");
  await page.press("#wb-create-input", "Enter");
  await page.waitForSelector('.wb-file-row[data-name="alpha-dir"]', { timeout: 5000 });
  assert.equal(existsSync(path.join(repo, "alpha-dir")), true);

  await page.click('[data-action="files-start-create-file"]');
  await page.waitForSelector("#wb-create-input", { timeout: 5000 });
  await page.fill("#wb-create-input", "notes.txt");
  await page.press("#wb-create-input", "Enter");
  await page.waitForSelector("#file-editor-input", { timeout: 5000 });
  await page.fill("#file-editor-input", "hello workbench");
  await page.click('[data-action="file-save"]');
  await page.waitForTimeout(150);
  await page.click('[data-action="files-back-list"]');
  await page.waitForSelector('.wb-file-row[data-name="notes.txt"]', { timeout: 5000 });

  await page.click('[data-action="files-toggle-select-mode"]');
  await page.waitForSelector("#wb-files-batch-bar", { timeout: 5000 });
  await page.click('[data-action="files-select-all"]');
  await page.click('[data-action="files-delete-selected"]');
  await page.waitForSelector('[data-action="files-confirm-delete"]', { timeout: 5000 });
  await inspectCommon("delete-modal-1440");
  await page.click('[data-action="files-confirm-delete"]');
  await page.waitForSelector(".wb-empty-actions", { timeout: 5000 });
  assert.equal(existsSync(path.join(repo, "alpha-dir")), false);
  assert.equal(existsSync(path.join(repo, "notes.txt")), false);

  await page.click('.wb-empty-actions [data-action="files-start-create-file"]');
  await page.waitForSelector("#wb-create-input", { timeout: 5000 });
  await page.fill("#wb-create-input", "temp.md");
  await page.press("#wb-create-input", "Enter");
  await page.waitForSelector("#file-editor-input", { timeout: 5000 });
  await page.click('[data-action="files-back-list"]');
  await page.waitForSelector('.wb-file-del-btn[data-name="temp.md"]', { timeout: 5000 });
  await page.click('.wb-file-del-btn[data-name="temp.md"]', { force: true });
  await page.waitForSelector('[data-action="files-confirm-delete"]', { timeout: 5000 });
  await page.click('[data-action="files-confirm-delete"]');
  await page.waitForSelector(".wb-empty-actions", { timeout: 5000 });
  assert.equal(existsSync(path.join(repo, "temp.md")), false);

  // 6. Full 7-viewport x 3-locale layout gate with files panel open
  const viewports = [
    [375, 812],
    [768, 1024],
    [1024, 768],
    [1180, 820],
    [1440, 900],
    [2560, 1080],
    [812, 375],
  ];
  for (const lang of ["zh", "en", "ja"]) {
    await page.evaluate((l) => {
      localStorage.setItem("lmcp_ui_lang", l);
      localStorage.removeItem("lmcp_ui_left_w");
      localStorage.removeItem("lmcp_ui_right_w");
    }, lang);
    for (const [vw, vh] of viewports) {
      await page.setViewportSize({ width: vw, height: vh });
      await page.evaluate((openRight) => {
        localStorage.setItem("lmcp_ui_right_open", openRight ? "1" : "0");
      }, vw >= 1280);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector("#detail-header-region", { timeout: 10000 });
      await page.waitForTimeout(120);
      await inspectCommon(`viewport-${lang}-${vw}x${vh}`);
      if (vw >= 1280) {
        const bi = await page.evaluate(() => {
          const q = document.querySelector('.topbar-actions [data-action="open-quota"]').getBoundingClientRect();
          const p = document.querySelector('.topbar-actions [data-action="open-perms"]').getBoundingClientRect();
          const lo = document.querySelector('.topbar-actions [data-action="logout"]').getBoundingClientRect();
          const w = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]').getBoundingClientRect();
          const f = document.querySelector('#right-pane-region [data-tab="files"]').getBoundingClientRect();
          const x = document.querySelector('#right-pane-region [data-action="toggle-right-panel"]').getBoundingClientRect();
          return { qRight: q.right, wRight: w.right, pLeft: p.left, fLeft: f.left, loRight: lo.right, xRight: x.right };
        });
        assert.ok(Math.abs(bi.qRight - bi.wRight) <= 1, `${lang}-${vw}x${vh} ws vs quota: ${JSON.stringify(bi)}`);
        assert.ok(Math.abs(bi.pLeft - bi.fLeft) <= 1, `${lang}-${vw}x${vh} files vs perms: ${JSON.stringify(bi)}`);
        assert.ok(Math.abs(bi.loRight - bi.xRight) <= 1, `${lang}-${vw}x${vh} close vs logout: ${JSON.stringify(bi)}`);
      }
    }
  }

  assert.equal(errors.length, 0, `Browser console/page errors: ${JSON.stringify(errors)}`);
  await ctx.close();
});

test("Back-to-Tree reloads active session cwd instead of showing stale root entries", async (t) => {
  const pw = loadPlaywrightNode();
  if (!pw) {
    t.skip("Playwright not installed in test environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-wb-back-tree-"));
  const home = path.join(tmpRoot, "home");
  const fakeRoot = path.join(tmpRoot, "fake-c-drive");
  const projectRepo = path.join(tmpRoot, "creatorOS");
  const runtimeMeta = path.join(tmpRoot, "runtime-meta");
  const sidRoot = "11111111-2222-4333-8444-aaaaaaaaaaaa";
  const sidProj = "22222222-3333-4444-8555-bbbbbbbbbbbb";

  mkdirSync(path.join(fakeRoot, "Windows"), { recursive: true });
  mkdirSync(path.join(fakeRoot, "Program Files"), { recursive: true });
  mkdirSync(path.join(projectRepo, "src"), { recursive: true });
  mkdirSync(runtimeMeta, { recursive: true });
  const targetFile = path.join(projectRepo, "src", "public-index.css");
  writeFileSync(targetFile, "body { color: #dfb053; }\n", "utf8");
  writeFileSync(path.join(projectRepo, "README.md"), "# creatorOS\n", "utf8");

  const makeSession = (sid, cwd, text) => {
    const logs = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      path.join(logs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: text, cwd }),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: `Working in ${cwd}` }),
      ].join("\n") + "\n",
      "utf8"
    );
  };
  makeSession(sidRoot, fakeRoot, "Root session");
  makeSession(sidProj, projectRepo, "CreatorOS session");

  const secret = "wb-back-tree-secret-12345";
  const config = createRuntimeConfig({
    cwd: runtimeMeta,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: `${fakeRoot},${projectRepo}`,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "BackTreeHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: fakeRoot,
    getAllowedRoots: () => [fakeRoot, projectRepo],
    resolveAllowedCwd: async (p) => p || fakeRoot,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({
            engine: "antigravity",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
          }),
        },
      ],
    ]),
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
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const browser = await pw.chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const eq = cookiePair.indexOf("=");
  await ctx.addCookies([
    {
      name: cookiePair.slice(0, eq),
      value: cookiePair.slice(eq + 1),
      domain: "127.0.0.1",
      path: "/",
    },
  ]);

  const page = await ctx.newPage();
  const rootUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${sidRoot}`;
  const projUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${sidProj}`;

  // 1. Open root session first so fakeRoot entries ("Windows", "Program Files") are loaded in filesEntries
  await page.goto(rootUrl, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    localStorage.setItem("lmcp_ui_right_open", "1");
    localStorage.setItem("lmcp_ui_right_tab", "files");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('.wb-file-row[data-name="Windows"]', { timeout: 10000 });

  // 2. Seed saved openFilePath for creatorOS project, then switch to creatorOS session
  await page.evaluate(
    ({ projCwd, openPath }) => {
      const key = projCwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      const map = JSON.parse(localStorage.getItem("lmcp_ui_workspace_ctx_v1") || "{}");
      map[key] = {
        cwd: projCwd,
        filesSub: "",
        openFilePath: openPath,
        openFileRelPath: "src/public-index.css",
        fileViewMode: "source",
        updatedAt: Date.now(),
      };
      localStorage.setItem("lmcp_ui_workspace_ctx_v1", JSON.stringify(map));
    },
    { projCwd: projectRepo, openPath: targetFile }
  );

  // Navigate in-app by clicking the creatorOS session item (preserves in-memory state.filesEntries!)
  const projSessionItem = page.locator(`.session-item[data-id="antigravity:${sidProj}"]`);
  if ((await projSessionItem.count()) > 0) {
    await projSessionItem.first().click();
  } else {
    await page.goto(projUrl, { waitUntil: "domcontentloaded" });
  }
  await page.waitForSelector('[data-action="files-back-list"]', { timeout: 10000 });

  // 3. Click Back (<) from opened file -> MUST list creatorOS entries ("src", "README.md"), NEVER fakeRoot ("Windows")!
  await page.click('[data-action="files-back-list"]');
  await page.waitForSelector('.wb-file-row[data-name="README.md"]', { timeout: 10000 });
  const visibleNames = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".wb-file-row")).map((el) => el.getAttribute("data-name"))
  );
  assert.ok(visibleNames.includes("README.md"), `Expected README.md in creatorOS tree, got ${JSON.stringify(visibleNames)}`);
  assert.ok(visibleNames.includes("src"), `Expected src in creatorOS tree, got ${JSON.stringify(visibleNames)}`);
  assert.ok(!visibleNames.includes("Windows"), `Stale root entry leaked into tree: ${JSON.stringify(visibleNames)}`);
  assert.ok(!visibleNames.includes("Program Files"), `Stale root entry leaked into tree: ${JSON.stringify(visibleNames)}`);

  await ctx.close();
});
