import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import {
  canElementScrollInWheelDelta,
  evaluateGestureAxisLock,
  evaluateSwipeDirectionLock,
  isSwipeBlockedTarget,
  shouldContainOverlayWheel,
  SWIPE_DIR_LOCK_RATIO,
  SWIPE_START_SLOP_PX,
} from "../../src/ui/public/mobile-nav-helpers.js";
import {
  captureTimelineReadingAnchor,
  restoreTimelineReadingPosition,
} from "../../src/ui/public/session-context-helpers.js";

const VALID_1X1_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2c4AAAAASUVORK5CYII=";

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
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

function runPythonAsync(bin, args, timeoutMs = 110000) {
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

test("Strict axis lock (1.35x / |dy|>=|dx|), horizontal child boundary yielding, wheel containment & hidden-safe anchor capture", () => {
  assert.ok(SWIPE_START_SLOP_PX >= 10 && SWIPE_START_SLOP_PX <= 14, `Expected slop in 10..14px, got ${SWIPE_START_SLOP_PX}`);
  assert.equal(SWIPE_DIR_LOCK_RATIO, 1.35);

  // Strict mutually-exclusive axis lock
  assert.equal(evaluateGestureAxisLock(8, 3), "pending");
  assert.equal(evaluateGestureAxisLock(10, 10), "vertical");
  assert.equal(evaluateGestureAxisLock(12, 18), "vertical");
  assert.equal(evaluateGestureAxisLock(-14, 15), "vertical");
  assert.equal(evaluateGestureAxisLock(13, 10), "vertical"); // 13 <= 1.35 * 10
  assert.equal(evaluateGestureAxisLock(14, 10), "right"); // 14 > 13.5
  assert.equal(evaluateGestureAxisLock(-14, 10), "left");
  assert.equal(evaluateSwipeDirectionLock(13, 10), "rejected");
  assert.equal(evaluateSwipeDirectionLock(14, 10), "right");

  // Boundary-aware horizontal child scroller inside right drawer
  const makeScroller = ({ scrollWidth = 800, clientWidth = 320, scrollLeft = 0, insideRight = true } = {}) => {
    const node = {
      tagName: "DIV",
      classList: { contains: () => false },
      closest: (sel) => (insideRight && sel.includes("right-pane") ? node : null),
      parentElement: null,
      scrollWidth,
      clientWidth,
      scrollLeft,
      style: { overflowX: "auto" },
    };
    return node;
  };

  const midScroller = makeScroller({ scrollLeft: 120 });
  assert.equal(isSwipeBlockedTarget(midScroller, { direction: "right" }), true, "Must yield to child scroll when scrollLeft > 1");
  assert.equal(isSwipeBlockedTarget(midScroller, { direction: "left" }), true, "Must yield to child scroll when room remains on right");

  const leftEdgeScroller = makeScroller({ scrollLeft: 0 });
  assert.equal(isSwipeBlockedTarget(leftEdgeScroller, { direction: "right" }), false, "At left boundary, right swipe should close drawer");
  assert.equal(isSwipeBlockedTarget(leftEdgeScroller, { direction: "left" }), true, "At left boundary, left swipe still scrolls child right");

  const rightEdgeScroller = makeScroller({ scrollLeft: 480 });
  assert.equal(isSwipeBlockedTarget(rightEdgeScroller, { direction: "left" }), false, "At right boundary, left swipe yields to pane");
  assert.equal(isSwipeBlockedTarget(rightEdgeScroller, { direction: "right" }), true, "At right boundary, right swipe scrolls child left");

  // Overlay wheel containment (prevents scroll chaining on non-scrollable & boundary-hit containers)
  const boundaryEl = {
    tagName: "ASIDE",
    scrollHeight: 600,
    clientHeight: 600,
    scrollTop: 0,
    scrollWidth: 360,
    clientWidth: 360,
    scrollLeft: 0,
    style: { overflowY: "hidden", overflowX: "hidden" },
    parentElement: null,
  };
  const innerList = {
    tagName: "DIV",
    scrollHeight: 900,
    clientHeight: 400,
    scrollTop: 200,
    scrollWidth: 360,
    clientWidth: 360,
    scrollLeft: 0,
    style: { overflowY: "auto", overflowX: "hidden" },
    parentElement: boundaryEl,
  };
  const leaf = {
    tagName: "SPAN",
    scrollHeight: 20,
    clientHeight: 20,
    scrollTop: 0,
    scrollWidth: 100,
    clientWidth: 100,
    scrollLeft: 0,
    style: { overflowY: "visible", overflowX: "visible" },
    parentElement: innerList,
  };

  assert.equal(canElementScrollInWheelDelta(innerList, 0, 120), true);
  assert.equal(shouldContainOverlayWheel(leaf, 0, 120, { boundaryEl }), false, "Room left below -> allow native scroll");
  innerList.scrollTop = 500;
  assert.equal(shouldContainOverlayWheel(leaf, 0, 120, { boundaryEl }), true, "At bottom edge -> contain wheel");
  assert.equal(shouldContainOverlayWheel(leaf, 0, -120, { boundaryEl }), false, "At bottom edge scrolling up -> allow");
  innerList.scrollTop = 0;
  assert.equal(shouldContainOverlayWheel(leaf, 0, -120, { boundaryEl }), true, "At top edge scrolling up -> contain wheel");
  assert.equal(shouldContainOverlayWheel(boundaryEl, 0, 120, { boundaryEl }), true, "Non-scrollable overlay surface -> contain wheel");

  // Hidden-safe anchor capture + forceAnchor restore
  const hiddenTl = { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
  assert.equal(captureTimelineReadingAnchor(hiddenTl, { stickyBottom: false, rejectHidden: true }), null);

  let topShift = 0;
  const tl = {
    scrollTop: 2400,
    scrollHeight: 3000,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, height: 600 }),
    querySelector: () => ({ children }),
  };
  const makeChild = (seq, baseTop, height) => ({
    dataset: { turnSeq: String(seq) },
    getBoundingClientRect: () => ({
      top: baseTop + topShift - tl.scrollTop,
      bottom: baseTop + height + topShift - tl.scrollTop,
      height,
    }),
  });
  const children = [makeChild(1, 0, 1800), makeChild(2, 1800, 700), makeChild(3, 2500, 500)];
  const snap = captureTimelineReadingAnchor(tl, { stickyBottom: true, includeAnchor: true, rejectHidden: true });
  assert.equal(snap.anchorKey, "seq:2");
  assert.equal(snap.scrollTop, 2400);

  // Background appends new turn (+320px) below while drawer is open -> forceAnchor keeps exact pre-drawer position
  tl.scrollHeight = 3320;
  tl.scrollTop = 0; // simulate accidental reset attempt
  restoreTimelineReadingPosition(tl, snap, { forceAnchor: true });
  assert.equal(tl.scrollTop, 2400, "forceAnchor must restore exact pre-drawer scrollTop even when stickyBottom was true");
});

test("Playwright E2E verifies zero-jump drawer return after background update, strict axis lock, child scroll yield, 3-pane scroll memory & zero wheel chaining", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-pane-scroll-gesture-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "demo-repo");
  mkdirSync(repo, { recursive: true });

  const stopPngPath = path.join(repo, "stop-2.png");
  writeFileSync(stopPngPath, Buffer.from(VALID_1X1_PNG_B64, "base64"));

  const wideLines = Array.from(
    { length: 60 },
    (_, i) =>
      `export const veryLongHorizontalScrollVerificationLine_${String(i + 1).padStart(2, "0")} = "${"0123456789abcdef".repeat(12)}";`
  ).join("\n");
  const wideFilePath = path.join(repo, "wide-sample.js");
  writeFileSync(wideFilePath, wideLines + "\n", "utf8");

  for (let i = 1; i <= 32; i += 1) {
    writeFileSync(path.join(repo, `file-${String(i).padStart(2, "0")}.txt`), `Sample workspace file ${i}\n`, "utf8");
  }

  // Initialize a real git repo with a long diff so Right Drawer Diff tab is scrollable
  try {
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repo, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["config", "user.email", "test@localmcp.test"], { cwd: repo, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore", windowsHide: true });
    const diffTarget = Array.from({ length: 120 }, (_, i) => `updated diff line ${i + 1} with extra text`).join("\n");
    writeFileSync(path.join(repo, "file-01.txt"), diffTarget + "\n", "utf8");
  } catch {}

  const sid1 = "aaaaaaaa-1111-4111-8111-111111111111";
  const primaryTranscript = path.join(home, ".gemini", "antigravity", "brain", sid1, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(path.dirname(primaryTranscript), { recursive: true });

  const giantHistoryPrompt = [
    "HISTORICAL_PROMPT_MARKER: Long multi-section specification prompt at the very top of this session.",
    ...Array.from(
      { length: 24 },
      (_, i) =>
        `Section ${i + 1}: Detailed historical requirement paragraph explaining architecture constraints, edge cases, and verification matrices for mobile workbench stability.`
    ),
  ].join("\n\n");

  const entries = [
    { type: "USER_INPUT", source: "USER", status: "DONE", content: giantHistoryPrompt },
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Acknowledged the full historical specification. Proceeding step by step.",
    },
  ];
  for (let turn = 1; turn <= 12; turn += 1) {
    entries.push({
      type: "USER_INPUT",
      source: "USER",
      status: "DONE",
      content: `Follow-up verification step #${turn}: inspect logs, compare screenshots, and keep reading anchor stable.`,
    });
    entries.push({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: [
        `### Step ${turn} Analysis`,
        `Completed verification round #${turn}. Checked rendering pipeline, layout frames, touch gestures, and viewport sizing across breakpoints.`,
        `- Item ${turn}.A: verified scroll container sizing and zero layout collapse.`,
        `- Item ${turn}.B: verified event latency and incremental DOM patch stability.`,
      ].join("\n\n"),
    });
  }
  entries.push({
    type: "USER_INPUT",
    source: "USER",
    status: "DONE",
    content: "Please read stop-2.png and wide-sample.js so I can preview them on mobile.",
  });
  entries.push({
    type: "PLANNER_RESPONSE",
    status: "DONE",
    content: "",
    tool_calls: [
      { id: "tc_read_stop2", name: "read_file", args: { Path: stopPngPath } },
      { id: "tc_read_wide", name: "read_file", args: { Path: wideFilePath } },
    ],
  });
  entries.push({
    type: "TOOL_RESPONSE",
    status: "DONE",
    tool_call_id: "tc_read_stop2",
    name: "read_file",
    content: "Read stop-2.png (1x1 PNG)",
  });
  entries.push({
    type: "TOOL_RESPONSE",
    status: "DONE",
    tool_call_id: "tc_read_wide",
    name: "read_file",
    content: "Read wide-sample.js (60 lines)",
  });
  writeFileSync(primaryTranscript, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

  // Populate 22 additional sessions so Left Session List is > 2 screens tall
  for (let idx = 2; idx <= 23; idx += 1) {
    const sid = `bbbbbbbb-2222-4222-8222-${String(idx).padStart(12, "0")}`;
    const logDir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: `Background session #${idx}` }),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: `Reply for session #${idx}` }),
      ].join("\n") + "\n",
      "utf8"
    );
  }

  const secret = "pane-scroll-gesture-anchor-secret";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "ScrollGestureHost",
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
    if (u.pathname === "/__test/push-bg-turn" && req.method === "POST") {
      const label = u.searchParams.get("tag") || "bg";
      appendFileSync(
        primaryTranscript,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: `Background streaming update (${label}): new status block pushed while drawer was open.\n\n- Line 1\n- Line 2\n- Line 3`,
        }) + "\n",
        "utf8"
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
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
import sys, time
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
cookie_pair = sys.argv[2]
sid1_full = sys.argv[3]
ck_name, ck_val = cookie_pair.split("=", 1)

def touch_path(cdp, points, step_delay=0.012):
    assert len(points) >= 2
    cdp.send("Input.dispatchTouchEvent", {
        "type": "touchStart",
        "touchPoints": [{"x": round(points[0][0]), "y": round(points[0][1]), "id": 1}]
    })
    for x, y in points[1:]:
        cdp.send("Input.dispatchTouchEvent", {
            "type": "touchMove",
            "touchPoints": [{"x": round(x), "y": round(y), "id": 1}]
        })
        time.sleep(step_delay)
    cdp.send("Input.dispatchTouchEvent", {
        "type": "touchEnd",
        "touchPoints": []
    })

def touch_swipe(cdp, x1, y1, x2, y2, steps=12):
    pts = []
    for i in range(steps + 1):
        t = i / steps
        pts.append((x1 + (x2 - x1) * t, y1 + (y2 - y1) * t))
    touch_path(cdp, pts)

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

    errors = []

    # ---- PART A: PHONE (390x844) FULL RECORDING REPRO + AXIS LOCK + 3-PANE SCROLL ----
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    cdp = ctx.new_cdp_session(page)
    page.on("pageerror", lambda e: errors.append(f"phone-pageerror: {e}"))
    page.on("console", lambda m: errors.append(f"phone-console: {m.text}") if m.type == "error" else None)

    page.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_session_view', 'recent'); localStorage.setItem('lmcp_ui_right_open', '0'); }")
    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.wait_for_selector(f'.session-item[data-id="{sid1_full}"]', timeout=10000)

    # Scroll left session list first and record scrollTop
    list_info = page.evaluate("""() => {
        const el = document.getElementById('session-list-region');
        if (!el) return null;
        el.scrollTop = Math.min(320, Math.max(0, el.scrollHeight - el.clientHeight));
        return { top: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight };
    }""")
    assert list_info and list_info["sh"] > list_info["ch"] + 200, f"Expected scrollable session list: {list_info}"
    page.wait_for_timeout(80)
    saved_list_top = list_info["top"]

    # Click primary long session (scroll it back into view via JS click so list scrollTop stays at saved_list_top)
    page.locator(f'.session-item[data-id="{sid1_full}"]').evaluate("el => el.click()")
    page.wait_for_selector('#timeline-region .timeline-inner', timeout=10000)
    page.wait_for_function(
        "() => { const tl = document.getElementById('timeline-region'); return Boolean(tl && tl.clientHeight > 0 && tl.scrollHeight > tl.clientHeight * 4); }",
        timeout=10000,
    )
    page.wait_for_timeout(120)

    # Ensure > 4 screens height and scroll to bottom
    tl_metrics = page.evaluate("""() => {
        const tl = document.getElementById('timeline-region');
        tl.scrollTop = tl.scrollHeight;
        return { top: tl.scrollTop, sh: tl.scrollHeight, ch: tl.clientHeight };
    }""")
    assert tl_metrics["sh"] > tl_metrics["ch"] * 4, f"Expected > 4 screens timeline height: {tl_metrics}"
    page.wait_for_timeout(180)
    before_bottom_top = page.evaluate("() => document.getElementById('timeline-region').scrollTop")
    assert before_bottom_top > 1800, f"Expected deep bottom scrollTop, got {before_bottom_top}"

    # Expand process group if collapsed and click stop-2.png tool file row
    if page.locator('#timeline-region [data-action="open-tool-file"]').count() == 0:
        page.locator('#timeline-region [data-action="toggle-process"]').last.click()
        page.wait_for_timeout(120)
    page.evaluate("() => { const tl = document.getElementById('timeline-region'); tl.scrollTop = tl.scrollHeight; }")
    page.wait_for_timeout(180)
    before_bottom_top = page.evaluate("() => document.getElementById('timeline-region').scrollTop")

    stop_btn = page.locator('#timeline-region [data-action="open-tool-file"]').filter(has_text="stop-2.png").first
    assert stop_btn.count() == 1, "Expected stop-2.png open-tool-file button"
    stop_btn.click()
    page.wait_for_selector('#cockpit-body.right-panel-open', timeout=5000)
    page.wait_for_selector('#right-pane-region .wb-image-wrap, #right-pane-region .wb-media-stage', timeout=8000)
    page.wait_for_timeout(220)

    # Push a REAL background session update while the right drawer is open!
    page.evaluate("""async (o) => {
        await fetch(o + '/__test/push-bg-turn?tag=while-drawer-open', { method: 'POST' });
    }""", origin)
    # Wait for live WS/SSE or polling push to arrive and patch the timeline behind the drawer
    page.wait_for_function(
        "() => (document.getElementById('timeline-region')?.textContent || '').includes('while-drawer-open')",
        timeout=10000
    )
    page.wait_for_timeout(180)

    # Swipe RIGHT (with slight natural diagonal wobble dx=+230, dy=+42) across the image preview to close right drawer!
    touch_swipe(cdp, 60, 420, 290, 462, steps=14)
    page.wait_for_timeout(280)

    after_drawer_state = page.evaluate("""() => ({
        rightOpen: document.getElementById('cockpit-body').classList.contains('right-panel-open'),
        detailOpen: document.getElementById('cockpit-shell').classList.contains('is-mobile-detail'),
        scrollTop: document.getElementById('timeline-region').scrollTop,
    })""")
    assert not after_drawer_state["rightOpen"], f"Right swipe on image preview should close drawer: {after_drawer_state}"
    assert after_drawer_state["detailOpen"], f"Closing right drawer must keep detail open: {after_drawer_state}"
    drift_bottom = abs(after_drawer_state["scrollTop"] - before_bottom_top)
    assert drift_bottom <= 2, f"BUG REPRO: timeline scrollTop jumped from {before_bottom_top} to {after_drawer_state['scrollTop']} (drift={drift_bottom}px)"

    # Also verify mid-conversation non-sticky reading anchor across drawer + background update + swipe return
    mid_target = round(before_bottom_top * 0.62)
    page.evaluate("(t) => { const tl = document.getElementById('timeline-region'); tl.scrollTop = t; }", mid_target)
    page.wait_for_timeout(200)
    mid_before = page.evaluate("() => document.getElementById('timeline-region').scrollTop")
    # Swipe left slightly diagonally to open right drawer -> verify zero vertical drift during swipe
    touch_swipe(cdp, 320, 420, 100, 462, steps=14)
    page.wait_for_timeout(260)
    assert page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "Diagonal-tolerant horizontal left swipe (ratio > 1.35) should open right panel"
    page.evaluate("""async (o) => {
        await fetch(o + '/__test/push-bg-turn?tag=mid-anchor-bg', { method: 'POST' });
    }""", origin)
    page.wait_for_function(
        "() => (document.getElementById('timeline-region')?.textContent || '').includes('mid-anchor-bg')",
        timeout=10000
    )
    page.wait_for_timeout(160)
    touch_swipe(cdp, 60, 420, 290, 464, steps=14)
    page.wait_for_timeout(280)
    mid_after = page.evaluate("() => document.getElementById('timeline-region').scrollTop")
    assert abs(mid_after - mid_before) <= 2, f"Mid reading anchor drifted across drawer+bg update: before={mid_before}, after={mid_after}"

    # ---- STRICT AXIS LOCK: vertical first then curve right must stay vertical & never exit detail ----
    pre_vert_top = page.evaluate("() => document.getElementById('timeline-region').scrollTop")
    touch_path(cdp, [
        (195, 560),
        (196, 548),
        (197, 520),
        (215, 495),
        (260, 475),
        (320, 460),
        (355, 452),
    ])
    page.wait_for_timeout(240)
    after_vert = page.evaluate("""() => ({
        detailOpen: document.getElementById('cockpit-shell').classList.contains('is-mobile-detail'),
        rightOpen: document.getElementById('cockpit-body').classList.contains('right-panel-open'),
        scrollTop: document.getElementById('timeline-region').scrollTop,
    })""")
    assert after_vert["detailOpen"] and not after_vert["rightOpen"], f"Vertical-locked curved gesture must never hijack pane nav: {after_vert}"
    assert after_vert["scrollTop"] != pre_vert_top, f"Vertical-locked gesture should scroll timeline vertically: before={pre_vert_top}, after={after_vert}"

    # ---- CHILD HORIZONTAL SCROLL BOUNDARY YIELDING INSIDE RIGHT DRAWER (wide-sample.js) ----
    page.evaluate("() => { const tl = document.getElementById('timeline-region'); tl.scrollTop = tl.scrollHeight; }")
    page.wait_for_timeout(120)
    wide_btn = page.locator('#timeline-region [data-action="open-tool-file"]').filter(has_text="wide-sample.js").first
    if wide_btn.count() == 0:
        page.locator('#timeline-region [data-action="toggle-process"]').last.click()
        page.wait_for_timeout(140)
        wide_btn = page.locator('#timeline-region [data-action="open-tool-file"]').filter(has_text="wide-sample.js").first
    assert wide_btn.count() == 1, "Expected wide-sample.js open-tool-file button"
    wide_btn.click()
    page.wait_for_selector('#cockpit-body.right-panel-open', timeout=5000)
    page.wait_for_selector('#right-pane-region .wb-file-preview', timeout=8000)
    page.wait_for_timeout(160)

    wide_box = page.evaluate("""() => {
        const el = document.querySelector('#right-pane-region .wb-file-preview');
        if (!el) return null;
        el.scrollLeft = 140;
        const r = el.getBoundingClientRect();
        return { sw: el.scrollWidth, cw: el.clientWidth, sl: el.scrollLeft, x: r.x, y: r.y, w: r.width, h: r.height };
    }""")
    assert wide_box and wide_box["sw"] > wide_box["cw"] + 100 and wide_box["sl"] > 50, f"Expected wide horizontal file preview: {wide_box}"

    # Swipe right while scrollLeft > 50 -> must yield to horizontal child scroll, NOT close drawer!
    touch_swipe(cdp, wide_box["x"] + 60, wide_box["y"] + 100, wide_box["x"] + 260, wide_box["y"] + 104, steps=12)
    page.wait_for_timeout(240)
    assert page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "Swipe right inside wide code preview with scrollLeft > 0 must yield to child scroll"

    # Now reset scrollLeft to 0 (left boundary) -> swipe right MUST smoothly close right drawer!
    page.evaluate("() => { const el = document.querySelector('#right-pane-region .wb-file-preview'); if (el) el.scrollLeft = 0; }")
    page.wait_for_timeout(60)
    touch_swipe(cdp, wide_box["x"] + 60, wide_box["y"] + 100, wide_box["x"] + 260, wide_box["y"] + 104, steps=12)
    page.wait_for_timeout(260)
    assert not page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "At left boundary (scrollLeft=0), right swipe must close right drawer"

    # ---- RIGHT DRAWER MULTI-TAB INDEPENDENT SCROLL (Files list vs Diff tab) ----
    page.click('.detail-header-actions [data-action="toggle-right-panel"]')
    page.wait_for_selector('#cockpit-body.right-panel-open', timeout=5000)
    page.wait_for_timeout(120)
    # Go back to files list from wide-sample.js
    if page.locator('#right-pane-region [data-action="files-back-list"]').count() > 0:
        page.click('#right-pane-region [data-action="files-back-list"]')
        page.wait_for_selector('#right-pane-region .wb-file-row', timeout=8000)
        page.wait_for_timeout(140)
    files_scroll_top = page.evaluate("""() => {
        const el = document.querySelector('#right-pane-region .wb-scroll');
        if (!el) return 0;
        el.scrollTop = Math.min(260, Math.max(0, el.scrollHeight - el.clientHeight));
        return el.scrollTop;
    }""")
    assert files_scroll_top > 80, f"Expected scrollable files list: {files_scroll_top}"
    page.wait_for_timeout(150)

    # Open Diff tab via + Launcher -> scroll Diff independently
    page.click('#right-pane-region [data-action="open-right-launcher"]')
    page.wait_for_selector('#wb-launcher-list [data-action="set-right-tab"][data-tab="diff"]', timeout=5000)
    page.click('#wb-launcher-list [data-action="set-right-tab"][data-tab="diff"]')
    page.wait_for_selector('#right-pane-region .wb-scroll', timeout=8000)
    page.wait_for_timeout(260)
    diff_scroll_top = page.evaluate("""() => {
        const el = document.querySelector('#right-pane-region .wb-scroll');
        if (!el) return 0;
        el.scrollTop = Math.min(220, Math.max(0, el.scrollHeight - el.clientHeight));
        return el.scrollTop;
    }""")
    page.wait_for_timeout(120)

    # Switch back to Files -> Files scrollTop must be preserved!
    page.click('#right-pane-region [data-tab="files"]')
    page.wait_for_timeout(200)
    files_restored = page.evaluate("() => document.querySelector('#right-pane-region .wb-scroll')?.scrollTop || 0")
    assert abs(files_restored - files_scroll_top) <= 2, f"Files tab scroll lost: expected {files_scroll_top}, got {files_restored}"

    # Switch back to Diff -> Diff scrollTop must be preserved!
    if diff_scroll_top > 20:
        page.click('#right-pane-region [data-tab="diff"]')
        page.wait_for_timeout(200)
        diff_restored = page.evaluate("() => document.querySelector('#right-pane-region .wb-scroll')?.scrollTop || 0")
        assert abs(diff_restored - diff_scroll_top) <= 2, f"Diff tab scroll lost: expected {diff_scroll_top}, got {diff_restored}"

    # Close right panel via X button
    page.click('#right-pane-region [data-action="toggle-right-panel"]')
    page.wait_for_timeout(200)

    # ---- MASTER-DETAIL 3-PANE INDEPENDENT SCROLL (detail <-> list) ----
    mid_detail_for_list = round(before_bottom_top * 0.5)
    page.evaluate("(t) => { const tl = document.getElementById('timeline-region'); tl.scrollTop = t; }", mid_detail_for_list)
    page.wait_for_timeout(180)
    detail_before_exit = page.evaluate("() => document.getElementById('timeline-region').scrollTop")

    # Swipe right on detail -> return to session list -> session list scrollTop MUST stay at saved_list_top!
    touch_swipe(cdp, 60, 320, 290, 325, steps=12)
    page.wait_for_timeout(280)
    assert not page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')")
    after_exit_diag = page.evaluate("""() => ({
        listTop: document.getElementById('session-list-region')?.scrollTop,
        tlTop: document.getElementById('timeline-region')?.scrollTop,
        tlH: document.getElementById('timeline-region')?.scrollHeight,
        tlCh: document.getElementById('timeline-region')?.clientHeight,
        anchors: sessionStorage.getItem('lmcp_ui_reading_anchors'),
    })""")
    restored_list_top = after_exit_diag["listTop"]
    assert abs(restored_list_top - saved_list_top) <= 2, f"Left session list scroll lost: expected {saved_list_top}, got {restored_list_top}"

    # Swipe left on list -> return to detail -> detail scrollTop MUST stay at detail_before_exit!
    touch_swipe(cdp, 310, 320, 100, 324, steps=12)
    page.wait_for_timeout(280)
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')")
    after_ret_diag = page.evaluate("""() => ({
        tlTop: document.getElementById('timeline-region')?.scrollTop,
        tlH: document.getElementById('timeline-region')?.scrollHeight,
        tlCh: document.getElementById('timeline-region')?.clientHeight,
        anchors: sessionStorage.getItem('lmcp_ui_reading_anchors'),
    })""")
    detail_after_return = after_ret_diag["tlTop"]
    assert abs(detail_after_return - detail_before_exit) <= 2, f"Detail scroll lost across list round-trip: expected {detail_before_exit}, got {detail_after_return} | after_exit={after_exit_diag} | after_ret={after_ret_diag}"

    phone_overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert phone_overflow <= 1, f"Phone overflow {phone_overflow}px"
    ctx.close()

    # ---- PART B: OVERLAY DRAWER WHEEL ZERO SCROLL CHAINING + SCROLL-TO-BOTTOM (1024x768) ----
    dctx = browser.new_context(viewport={"width": 1024, "height": 768})
    dctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    dpage = dctx.new_page()
    dpage.on("pageerror", lambda e: errors.append(f"desk-pageerror: {e}"))
    dpage.on("console", lambda m: errors.append(f"desk-console: {m.text}") if m.type == "error" else None)

    dpage.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    dpage.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_session_view', 'recent'); localStorage.setItem('lmcp_ui_right_open', '0'); }")
    dpage.goto(origin + "/remote/chat", wait_until="networkidle")
    dpage.wait_for_selector(f'.session-item[data-id="{sid1_full}"]', timeout=10000)
    dpage.locator(f'.session-item[data-id="{sid1_full}"]').click()
    dpage.wait_for_selector('#timeline-region .timeline-inner', timeout=10000)
    dpage.wait_for_timeout(160)

    # Scroll timeline to middle so both upward & downward wheel chaining would be immediately observable
    d_mid = dpage.evaluate("""() => {
        const tl = document.getElementById('timeline-region');
        const target = Math.round((tl.scrollHeight - tl.clientHeight) * 0.5);
        tl.scrollTop = target;
        return tl.scrollTop;
    }""")
    assert d_mid > 400, f"Expected mid desktop scrollTop > 400, got {d_mid}"
    dpage.wait_for_timeout(160)

    # Open stop-2.png in overlay right drawer (1024x768 uses overlay drawer)
    if dpage.locator('#timeline-region [data-action="open-tool-file"]').filter(has_text="stop-2.png").count() == 0:
        dpage.locator('#timeline-region [data-action="toggle-process"]').last.evaluate("el => el.click()")
        dpage.wait_for_timeout(120)
    dpage.evaluate("(t) => { const tl = document.getElementById('timeline-region'); tl.scrollTop = t; }", d_mid)
    dpage.wait_for_timeout(120)
    dpage.locator('#timeline-region [data-action="open-tool-file"]').filter(has_text="stop-2.png").first.evaluate("el => el.click()")
    dpage.wait_for_selector('#cockpit-body.right-panel-open', timeout=5000)
    dpage.wait_for_selector('#right-pane-region .wb-image-wrap, #right-pane-region .wb-media-stage', timeout=8000)
    dpage.wait_for_timeout(160)

    # Dispatch mouse wheel over fitted non-scrollable image preview inside right drawer & over backdrop
    rp_box = dpage.locator('#right-pane-region').bounding_box()
    assert rp_box is not None
    dpage.mouse.move(rp_box["x"] + rp_box["width"] / 2, rp_box["y"] + rp_box["height"] / 2)
    dpage.mouse.wheel(0, 720)
    dpage.wait_for_timeout(80)
    dpage.mouse.wheel(0, -720)
    dpage.wait_for_timeout(80)
    dpage.mouse.move(rp_box["x"] - 40, rp_box["y"] + 200)
    dpage.mouse.wheel(0, 720)
    dpage.wait_for_timeout(100)

    tl_after_wheel = dpage.evaluate("() => document.getElementById('timeline-region').scrollTop")
    assert abs(tl_after_wheel - d_mid) <= 1, f"Wheel scroll chained through overlay drawer/backdrop! before={d_mid}, after={tl_after_wheel}"

    # Close overlay drawer by clicking backdrop -> timeline must remain pinned at d_mid
    dpage.mouse.click(rp_box["x"] - 40, rp_box["y"] + 200)
    dpage.wait_for_timeout(200)
    tl_after_close = dpage.evaluate("() => document.getElementById('timeline-region').scrollTop")
    assert abs(tl_after_close - d_mid) <= 2, f"Overlay close shifted timeline: before={d_mid}, after={tl_after_close}"

    # Scroll-to-bottom pill must be visible and land smoothly right at bottom
    pill_visible = dpage.evaluate("() => !document.getElementById('scroll-bottom-pill')?.hidden")
    assert pill_visible, "Expected scroll-bottom-pill to be visible while reading mid-history"
    dpage.click('#scroll-bottom-pill')
    dpage.wait_for_function("""() => {
        const tl = document.getElementById('timeline-region');
        const pill = document.getElementById('scroll-bottom-pill');
        return tl && pill && pill.hidden && (tl.scrollHeight - tl.scrollTop - tl.clientHeight) <= 2;
    }""", timeout=5000)

    desk_overflow = dpage.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert desk_overflow <= 1, f"1024x768 overflow {desk_overflow}px"
    assert not errors, f"Console/page errors: {errors}"
    print("PANE_SCROLL_GESTURE_ANCHOR_E2E_OK")
    dctx.close()
    browser.close()
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair, `antigravity:${sid1}`], 95000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(pyRes.status, 0, `Pane scroll & gesture anchor E2E failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.match(pyRes.stdout, /PANE_SCROLL_GESTURE_ANCHOR_E2E_OK/);
});
