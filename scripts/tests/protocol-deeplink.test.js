import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { renderJoinPageHtml, resolveJoinPagePayload } from "../../src/core/join-page.js";
import {
  buildLocalMcpJoinUri,
  buildPairingUri,
  buildPeerJoinRequestBody,
  extractLocalMcpMatchesFromText,
  extractLocalMcpUriFromText,
  isSafeLocalMcpOrigin,
  parseLocalMcpUri,
  parsePairingUri,
  toLocalMcpProtocolUri,
  toLocalMcpWebUrl,
} from "../../src/peers/uri.js";
import { createUiRouter } from "../../src/ui/api.js";
import {
  detectProtocolJoinInText,
  dispatchProtocolJoinRequest,
  installProtocolPasteInterceptor,
} from "../../src/ui/public/protocol-paste.js";

const require = createRequire(import.meta.url);
const protocolHandler = require("../../desktop/protocol-handler.cjs");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function createFakeDomEnvironment() {
  const listenersByTarget = new WeakMap();

  class FakeElement {
    constructor(tagName, ownerDocument, attrs = {}) {
      this.tagName = String(tagName || "DIV").toUpperCase();
      this.ownerDocument = ownerDocument;
      this.attributes = new Map();
      this.dataset = {};
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this.value = "";
      this.textContent = "";
      this._innerHTML = "";
      this.disabled = false;
      this.readOnly = false;
      this.hidden = false;
      this.id = "";
      this.className = "";
      this.type = "";
      for (const [k, v] of Object.entries(attrs)) {
        this.setAttribute(k, v);
      }
    }

    set innerHTML(val) {
      this._innerHTML = String(val || "");
      this.children = [];
      const tagRe = /<([a-z0-9-]+)([^>]*)>/gi;
      let m;
      while ((m = tagRe.exec(this._innerHTML))) {
        const tag = m[1];
        const attrText = m[2] || "";
        if (tag.startsWith("/") || tag === "svg" || tag === "path" || tag === "line" || tag === "polyline") continue;
        const attrs = {};
        for (const am of attrText.matchAll(/([a-z0-9-]+)="([^"]*)"/gi)) {
          attrs[am[1]] = am[2];
        }
        const child = new FakeElement(tag, this.ownerDocument, attrs);
        child.parentNode = this;
        this.children.push(child);
      }
    }

    get innerHTML() {
      return this._innerHTML;
    }

    setAttribute(name, val) {
      const k = String(name);
      const v = String(val);
      this.attributes.set(k, v);
      if (k === "id") this.id = v;
      if (k === "class") this.className = v;
      if (k === "type") this.type = v;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = v;
      }
    }

    getAttribute(name) {
      if (name === "id" && this.id) return this.id;
      if (name === "type" && this.type) return this.type;
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }

    contains(node) {
      if (node === this) return true;
      for (const child of this.children) {
        if (child.contains(node)) return true;
      }
      return false;
    }

    focus() {}

    closest(selector) {
      let cur = this;
      while (cur && cur instanceof FakeElement) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSimpleSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    addEventListener(type, fn, useCapture = false) {
      let map = listenersByTarget.get(this);
      if (!map) {
        map = new Map();
        listenersByTarget.set(this, map);
      }
      const list = map.get(type) || [];
      list.push({ fn, capture: Boolean(useCapture) });
      map.set(type, list);
    }

    removeEventListener(type, fn, useCapture = false) {
      const map = listenersByTarget.get(this);
      if (!map) return;
      const list = map.get(type) || [];
      map.set(
        type,
        list.filter((item) => item.fn !== fn || item.capture !== Boolean(useCapture))
      );
    }

    dispatchEvent(event) {
      event.target = event.target || this;
      const chain = [];
      let cur = this;
      while (cur) {
        chain.unshift(cur);
        cur = cur.parentNode;
      }
      // Capture phase (root -> target)
      for (const node of chain) {
        const list = listenersByTarget.get(node)?.get(event.type) || [];
        for (const entry of [...list]) {
          if (!entry.capture) continue;
          event.currentTarget = node;
          entry.fn(event);
          if (event._immediateStopped) return !event.defaultPrevented;
        }
        if (event._stopped) return !event.defaultPrevented;
      }
      // Bubble phase (target -> root)
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const node = chain[i];
        const list = listenersByTarget.get(node)?.get(event.type) || [];
        for (const entry of [...list]) {
          if (entry.capture) continue;
          event.currentTarget = node;
          entry.fn(event);
          if (event._immediateStopped) return !event.defaultPrevented;
        }
        if (event._stopped && event.bubbles !== false) return !event.defaultPrevented;
      }
      return !event.defaultPrevented;
    }
  }

  function matchesSimpleSelector(el, selector) {
    const parts = String(selector || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.some((sel) => {
      if (sel.startsWith("#")) return el.id === sel.slice(1);
      const attrMatch = sel.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
      if (attrMatch) {
        const val = el.getAttribute(attrMatch[1]);
        if (attrMatch[2] !== undefined) return val === attrMatch[2];
        return val !== null;
      }
      return el.tagName === sel.toUpperCase();
    });
  }

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = init.bubbles !== false;
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
      this._stopped = false;
      this._immediateStopped = false;
      this.target = null;
      this.currentTarget = null;
      Object.assign(this, init);
    }

    preventDefault() {
      this.defaultPrevented = true;
    }

    stopPropagation() {
      this._stopped = true;
    }

    stopImmediatePropagation() {
      this._stopped = true;
      this._immediateStopped = true;
    }
  }

  const doc = new FakeElement("DOCUMENT", null);
  doc.ownerDocument = doc;
  doc.head = new FakeElement("HEAD", doc);
  doc.body = new FakeElement("BODY", doc);
  doc.appendChild(doc.head);
  doc.appendChild(doc.body);
  doc.createElement = (tag) => new FakeElement(tag, doc);
  doc.getElementById = (id) => doc.querySelector(`#${id}`);

  const winListeners = new Map();
  const win = {
    Event: FakeEvent,
    CustomEvent: class extends FakeEvent {
      constructor(type, init = {}) {
        super(type, init);
        this.detail = init.detail;
      }
    },
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      winListeners.set(type, list.filter((f) => f !== fn));
    },
    dispatchEvent(evt) {
      const list = winListeners.get(evt.type) || [];
      for (const fn of [...list]) {
        fn(evt);
        if (evt._immediateStopped) break;
      }
      return !evt.defaultPrevented;
    },
  };

  return { doc, win, FakeEvent };
}

test("CI workflow enables automated checks on both main and preview branches", () => {
  const ciYaml = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ciYaml, /push:\s*\r?\n\s*branches:\s*\[main,\s*preview\]/);
  assert.match(ciYaml, /pull_request:\s*\r?\n\s*branches:\s*\[main,\s*preview\]/);
});

test("src/peers/uri.js supports dual-format encoding, extraction, and strict anti-injection validation", () => {
  // 1. String code round-trip
  const codeUri = buildLocalMcpJoinUri("PAIR-ABCD-1234");
  assert.equal(codeUri, "localmcp://join/PAIR-ABCD-1234");
  const parsedCode = parseLocalMcpUri(codeUri);
  assert.equal(parsedCode.ok, true);
  assert.equal(parsedCode.code, "PAIR-ABCD-1234");
  assert.equal(parsedCode.protocolUri, "localmcp://join/PAIR-ABCD-1234");

  // 2. Query object and HTTPS webUrl conversion
  const objUri = buildLocalMcpJoinUri({
    code: "JOIN-7788",
    origin: "https://peer-a.trycloudflare.com",
    deviceId: "dev_mac_01",
    name: "Mac Studio",
  });
  assert.ok(objUri.startsWith("localmcp://join?"));
  const parsedObj = parseLocalMcpUri(objUri);
  assert.equal(parsedObj.ok, true);
  assert.equal(parsedObj.code, "JOIN-7788");
  assert.equal(parsedObj.origin, "https://peer-a.trycloudflare.com");
  assert.equal(parsedObj.host, "peer-a.trycloudflare.com");
  assert.equal(parsedObj.deviceId, "dev_mac_01");
  assert.equal(parsedObj.name, "Mac Studio");
  assert.ok(parsedObj.webUrl.startsWith("https://peer-a.trycloudflare.com/join/"));

  // 3. Compact base64url token format round-trip
  const compactUri = buildLocalMcpJoinUri(
    {
      code: "COMPACT-99",
      origin: "https://node.quietphoenix.top",
      deviceId: "win_01",
      name: "Workstation",
    },
    { compact: true }
  );
  assert.match(compactUri, /^localmcp:\/\/join\/[A-Za-z0-9_-]+$/);
  const parsedCompact = parseLocalMcpUri(compactUri);
  assert.equal(parsedCompact.ok, true);
  assert.equal(parsedCompact.code, "COMPACT-99");
  assert.equal(parsedCompact.origin, "https://node.quietphoenix.top");
  assert.equal(parsedCompact.deviceId, "win_01");
  assert.equal(parsedCompact.name, "Workstation");

  // 4. Dual-format conversion: https://<host>/join/<codeOrPayload> <-> localmcp://...
  const webUrl = toLocalMcpWebUrl(compactUri);
  assert.match(webUrl, /^https:\/\/node\.quietphoenix\.top\/join\/[A-Za-z0-9_-]+$/);
  const backToProto = toLocalMcpProtocolUri(webUrl);
  assert.equal(backToProto, compactUri);

  const webShortUrl = "https://box.example.com/join/SHORT-42";
  const parsedWebShort = parseLocalMcpUri(webShortUrl);
  assert.equal(parsedWebShort.ok, true);
  assert.equal(parsedWebShort.code, "SHORT-42");
  assert.equal(parsedWebShort.origin, "https://box.example.com");
  assert.equal(
    parsedWebShort.protocolUri,
    "localmcp://join/SHORT-42?origin=https%3A%2F%2Fbox.example.com"
  );
  assert.equal(parseLocalMcpUri(parsedWebShort.protocolUri).origin, "https://box.example.com");

  // 5. Extraction from noisy mixed text
  const mixedText = "请帮我配对设备：(localmcp://join/PAIR-TXT-1?origin=https%3A%2F%2Frelay.example.com)，谢谢！";
  assert.equal(
    extractLocalMcpUriFromText(mixedText),
    "localmcp://join/PAIR-TXT-1?origin=https%3A%2F%2Frelay.example.com"
  );
  const mixedWeb = "打开 https://relay.example.com/join/PAIR-WEB-2。然后连接";
  assert.equal(
    extractLocalMcpUriFromText(mixedWeb),
    "localmcp://join/PAIR-WEB-2?origin=https%3A%2F%2Frelay.example.com"
  );
  assert.equal(extractLocalMcpMatchesFromText(`${mixedText} ${mixedWeb}`).length, 2);

  // 5b. Multi-line prose extraction still extracts valid URI on its own line
  assert.equal(
    extractLocalMcpUriFromText("请连接设备：\nlocalmcp://join/MULTI-LINE-1\n备注信息"),
    "localmcp://join/MULTI-LINE-1"
  );

  // 6. Strict anti-XSS / anti-command-injection / anti-abuse checks
  const xssJsonToken = Buffer.from(
    JSON.stringify({ code: "OK123", name: "<img src=x onerror=alert(1)>" }),
    "utf8"
  ).toString("base64url");
  assert.equal(parseLocalMcpUri("localmcp://join/abc\r\nSet-Cookie: evil=1").ok, false);
  const badInputs = [
    "",
    "localmcp://join",
    "localmcp://exec/rm-rf",
    "localmcp://join/<script>alert(1)</script>",
    "localmcp://join/%3Cscript%3Ealert(1)%3C%2Fscript%3E",
    "localmcp://join/abc;rm%20-rf%20%2F",
    "localmcp://join?code=abc$(whoami)",
    "localmcp://join?code=abc&origin=javascript:alert(1)",
    "localmcp://join?code=abc&origin=http://evil.example.com",
    "localmcp://join?code=abc&origin=https://user:pass@evil.example.com",
    `localmcp://join/${xssJsonToken}`,
    "https://evil.example.com/remote/chat",
    "http://evil.example.com/join/PAIR-1",
    "localmcp://join/abc%0d%0aSet-Cookie:%20evil=1",
  ];
  for (const bad of badInputs) {
    const res = parseLocalMcpUri(bad);
    assert.equal(res.ok, false, `Expected rejection for ${bad}`);
    assert.equal(extractLocalMcpUriFromText(`prefix ${bad} suffix`), null, `Expected null extraction for ${bad}`);
  }
  assert.throws(() => buildLocalMcpJoinUri({ code: "a;rm -rf /" }));
  assert.throws(() => buildLocalMcpJoinUri({ code: "ok", origin: "javascript:alert(1)" }));
  assert.equal(isSafeLocalMcpOrigin("https://demo.example"), true);
  assert.equal(isSafeLocalMcpOrigin("http://127.0.0.1:8787"), true);
  assert.equal(isSafeLocalMcpOrigin("http://demo.example"), false);
});

test("GET /join and /join/:payload render dark industrial springboard and bypass quickTunnel 401 gate", async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "lmcp-join-page-"));
  const allowedRoot = path.join(tmpRoot, "repo");
  const config = createRuntimeConfig({
    cwd: allowedRoot,
    env: {
      SECRET_KEY: "join-test-secret-xyz",
      CONNECTION_MODE: "tunnel",
      PUBLIC_MCP_URL: "https://peer-demo.trycloudflare.com",
      LOCAL_CONTROL_ROOTS: allowedRoot,
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      ALLOW_AGENTS: "0",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: tmpRoot,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => [allowedRoot],
    resolveAllowedCwd: async (p) => p || allowedRoot,
    providers: new Map(),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: tmpRoot });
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

  const origin = `http://127.0.0.1:${srv.address().port}`;

  // 1. Bare /join
  const resBare = await fetch(`${origin}/join`);
  assert.equal(resBare.status, 200);
  assert.equal(resBare.headers.get("referrer-policy"), "no-referrer");
  assert.equal(resBare.headers.get("cache-control"), "no-store");
  const htmlBare = await resBare.text();
  assert.ok(htmlBare.includes('class="dark"'));
  assert.ok(htmlBare.includes("js-manual-join-form"));
  assert.doesNotMatch(htmlBare, /font-size:\s*(?:[0-9]|1[0-2])(?:\.[0-9]+)?px/i);

  // 2. /join/:code
  const resCode = await fetch(`${origin}/join/PAIR-CODE-88`);
  assert.equal(resCode.status, 200);
  const htmlCode = await resCode.text();
  assert.ok(htmlCode.includes("PAIR-CODE-88"));
  assert.ok(htmlCode.includes("localmcp://join/PAIR-CODE-88"));
  assert.ok(htmlCode.includes('id="js-open-desktop"'));
  assert.ok(htmlCode.includes('id="js-open-web"'));
  assert.ok(htmlCode.includes('id="js-copy-uri"'));
  assert.ok(htmlCode.includes("/remote/chat?join="));

  // 3. /join/:compactBase64url
  const compactTok = Buffer.from(
    JSON.stringify({ code: "TOK-77", origin: "https://peer-demo.trycloudflare.com", deviceId: "mac_99" }),
    "utf8"
  ).toString("base64url");
  const resCompact = await fetch(`${origin}/join/${compactTok}`);
  assert.equal(resCompact.status, 200);
  const htmlCompact = await resCompact.text();
  assert.ok(htmlCompact.includes(`localmcp://join/${compactTok}`));
  assert.ok(htmlCompact.includes("mac_99"));

  // 4. Malicious XSS payload in /join path returns 400 and does NOT inject unescaped script or localmcp://
  const resBad = await fetch(`${origin}/join/%3Cscript%3Ealert(1)%3C%2Fscript%3E`);
  assert.equal(resBad.status, 400);
  const htmlBad = await resBad.text();
  assert.equal(htmlBad.includes("<script>alert(1)</script>"), false);
  assert.equal(htmlBad.includes("localmcp://join/<script>"), false);
  assert.equal(htmlBad.includes('id="js-open-desktop"'), false);

  // 5. Direct unit test of resolveJoinPagePayload & renderJoinPageHtml
  const resolved = resolveJoinPagePayload({
    requestOrigin: "https://peer-a.example",
    pathname: "/join/ABC-123",
  });
  assert.equal(resolved.valid, true);
  assert.equal(resolved.parsed.protocolUri, "localmcp://join/ABC-123?origin=https%3A%2F%2Fpeer-a.example");
  const renderedDirect = renderJoinPageHtml({
    lang: "en",
    requestOrigin: "https://peer-a.example",
    pathname: "/join/ABC-123",
  });
  assert.equal(renderedDirect.statusCode, 200);
  assert.ok(renderedDirect.html.includes("Open LocalMCP Desktop"));
  assert.ok(renderedDirect.html.includes("Connect in Web Workbench"));
});

test("real src/server.js serves /join/:payload publicly without 401 in quickTunnel mode", async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "lmcp-srv-join-"));
  const port = await getFreePort();
  const serverEntry = path.join(REPO_ROOT, "src", "server.js");
  const child = spawn(process.execPath, [serverEntry], {
    cwd: tmpRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      CONNECTION_MODE: "tunnel",
      QUICK_TUNNEL: "1",
      SECRET_KEY: "srv-join-quick-tunnel-secret",
      LOCAL_CONTROL_ROOTS: tmpRoot,
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      ALLOW_AGENTS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  t.after(async () => {
    try { child.kill("SIGTERM"); } catch {}
    await new Promise((r) => setTimeout(r, 200));
    try { if (child.exitCode === null) child.kill("SIGKILL"); } catch {}
    await rm(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const h = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(800) });
      if (h.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(ready, true, "Temp server should become healthy");

  // Unauthenticated /join/PAIR-SRV-1 succeeds in tunnel mode
  const joinRes = await fetch(`${origin}/join/PAIR-SRV-1`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(joinRes.status, 200);
  const joinHtml = await joinRes.text();
  assert.ok(joinHtml.includes("localmcp://join/PAIR-SRV-1"));
});

test("protocol-paste.js intercepts search, composer, and command inputs and dispatches localmcp:join-uri + /api/peers/join", async () => {
  const { doc, win, FakeEvent } = createFakeDomEnvironment();
  const searchInput = doc.createElement("input", { id: "session-search-input", type: "search" });
  const composerForm = doc.createElement("form", { id: "composer-form" });
  const composerInput = doc.createElement("textarea", { id: "composer-input" });
  composerForm.appendChild(composerInput);
  const shellCmdInput = doc.createElement("textarea", { id: "shell-cmd-input" });
  doc.body.appendChild(searchInput);
  doc.body.appendChild(composerForm);
  doc.body.appendChild(shellCmdInput);

  let normalFormSubmitted = 0;
  let normalPasteRan = 0;
  composerForm.addEventListener("submit", () => {
    normalFormSubmitted += 1;
  });
  shellCmdInput.addEventListener("paste", () => {
    normalPasteRan += 1;
  });

  const joinEvents = [];
  win.addEventListener("localmcp:join-uri", (ev) => {
    joinEvents.push(ev.detail);
  });

  const apiCalls = [];
  const toasts = [];
  let nextApiStatus = 404; // Test graceful 404 fallback when Subagent 2 is not yet merged
  const fakeFetch = async (url, init) => {
    apiCalls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: nextApiStatus >= 200 && nextApiStatus < 300,
      status: nextApiStatus,
      json: async () => ({ ok: nextApiStatus < 300 }),
    };
  };

  const ctrl = installProtocolPasteInterceptor({
    root: doc,
    doc,
    win,
    fetchImpl: fakeFetch,
    onToast: (msg, isErr) => toasts.push({ msg, isErr }),
  });

  // 1. Pasting localmcp:// into session search box intercepts & opens confirm dialog
  const pasteSearchEvt = new FakeEvent("paste", {
    clipboardData: { getData: () => "localmcp://join/SEARCH-11" },
  });
  searchInput.dispatchEvent(pasteSearchEvt);
  assert.equal(pasteSearchEvt.defaultPrevented, true);
  let modal = doc.getElementById("lmcp-protocol-join-modal");
  assert.ok(modal, "Modal should open on search paste");
  assert.ok(modal.innerHTML.includes("检测到设备配对口令，是否立即关联该设备？"));

  // Confirm with 404 backend fallback
  const confirmSearchBtn = modal.querySelector('[data-proto-action="confirm"]');
  confirmSearchBtn.dispatchEvent(new FakeEvent("click", { bubbles: true }));
  // Wait microtasks
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(joinEvents.length >= 1, true);
  assert.equal(joinEvents[0].uri, "localmcp://join/SEARCH-11");
  assert.equal(apiCalls.some((c) => c.url === "/api/peers/join" && c.body.code === "SEARCH-11"), true);
  assert.equal(toasts.some((t) => !t.isErr), true);

  // 2. Pasting localmcp:// into terminal command input intercepts before shell handler
  const pasteShellEvt = new FakeEvent("paste", {
    clipboardData: { getData: () => "localmcp://join/CMD-22" },
  });
  shellCmdInput.dispatchEvent(pasteShellEvt);
  assert.equal(pasteShellEvt.defaultPrevented, true);
  assert.equal(normalPasteRan, 0);

  // Cancel modal
  modal = doc.getElementById("lmcp-protocol-join-modal");
  assert.ok(modal);
  const cancelEvt = new FakeEvent("click");
  cancelEvt.target = modal.querySelector('[data-proto-action="cancel"]');
  modal.dispatchEvent(cancelEvt);
  assert.equal(doc.getElementById("lmcp-protocol-join-modal"), null);

  // 3. Submitting composer form with localmcp:// in textarea blocks sending to AI
  nextApiStatus = 200;
  composerInput.value = "请帮忙连接 localmcp://join/CHAT-33";
  const submitEvt = new FakeEvent("submit", { cancelable: true });
  composerForm.dispatchEvent(submitEvt);
  assert.equal(submitEvt.defaultPrevented, true);
  assert.equal(normalFormSubmitted, 0, "Must never forward pairing URI as AI prompt");

  modal = doc.getElementById("lmcp-protocol-join-modal");
  assert.ok(modal);
  const confirmComposerEvt = new FakeEvent("click");
  confirmComposerEvt.target = modal.querySelector('[data-proto-action="confirm"]');
  modal.dispatchEvent(confirmComposerEvt);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(composerInput.value, "", "Confirmed submit should clear intercepted input");
  assert.equal(apiCalls.some((c) => c.body.code === "CHAT-33"), true);

  // 4. Normal message or malicious XSS paste is NOT intercepted as pairing
  const normalPaste = new FakeEvent("paste", {
    clipboardData: { getData: () => "https://github.com/dlaq/local-mcp" },
  });
  shellCmdInput.dispatchEvent(normalPaste);
  assert.equal(normalPaste.defaultPrevented, false);
  assert.equal(normalPasteRan, 1);

  const xssPaste = new FakeEvent("paste", {
    clipboardData: { getData: () => "localmcp://join/<script>alert(1)</script>" },
  });
  composerInput.dispatchEvent(xssPaste);
  assert.equal(xssPaste.defaultPrevented, false);
  assert.equal(detectProtocolJoinInText("localmcp://join/<script>"), null);

  // Direct dispatch helper check
  const directRes = await dispatchProtocolJoinRequest(parseLocalMcpUri("localmcp://join/DIRECT-44"), {
    win,
    fetchImpl: fakeFetch,
  });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.mode, "api");

  ctrl.dispose();
});

test("desktop/protocol-handler.cjs handles cold-start, second-instance, open-url, pending queue, and packaging configs", async () => {
  // 1. Argv extraction
  const hit = protocolHandler.extractProtocolUriFromArgv([
    "LocalMCP.exe",
    "--allow-file-access-from-files",
    "localmcp://join/ARG-101?origin=https%3A%2F%2Fpeer.example.com",
  ]);
  assert.ok(hit);
  assert.equal(hit.parsed.code, "ARG-101");
  assert.equal(
    protocolHandler.extractProtocolUriFromArgv(["LocalMCP.exe", "localmcp://join/<script>"]),
    null
  );

  // 2. Protocol registration (dev defaultApp vs packaged vs skipped smoke)
  const calls = [];
  const fakeApp = {
    setAsDefaultProtocolClient(scheme, exe, args) {
      calls.push({ scheme, exe, args });
      return true;
    },
  };
  assert.equal(
    protocolHandler.registerProtocolClient({ app: fakeApp, isSmokeTest: true }).registered,
    false
  );
  assert.equal(calls.length, 0);

  const devReg = protocolHandler.registerProtocolClient({
    app: fakeApp,
    env: {},
    processObj: {
      platform: "win32",
      defaultApp: true,
      execPath: "C:\\electron.exe",
      argv: ["C:\\electron.exe", "desktop/main.cjs"],
    },
  });
  assert.equal(devReg.registered, true);
  assert.equal(devReg.mode, "dev");
  assert.equal(calls[0].scheme, "localmcp");
  assert.equal(calls[0].exe, "C:\\electron.exe");
  assert.ok(calls[0].args[0].endsWith(path.join("desktop", "main.cjs")));

  const pkgReg = protocolHandler.registerProtocolClient({
    app: fakeApp,
    env: {},
    processObj: {
      platform: "darwin",
      defaultApp: false,
      execPath: "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP",
      argv: ["/Applications/LocalMCP.app/Contents/MacOS/LocalMCP"],
    },
  });
  assert.equal(pkgReg.registered, true);
  assert.equal(pkgReg.mode, "packaged");
  assert.equal(calls[1].exe, undefined);

  // 3. Pending queue buffering before window load + second-instance + open-url routing
  let windowShowCount = 0;
  const delivered = [];
  let fakeNow = 1000;
  const router = protocolHandler.createProtocolRouter({
    onShowWindow: () => {
      windowShowCount += 1;
    },
    onDeliverToRenderer: (item) => {
      delivered.push(item);
      return true;
    },
    nowFn: () => fakeNow,
  });

  // Cold-start argv before renderer ready -> queued
  const cold = router.handleArgv(["LocalMCP.exe", "localmcp://join/COLD-1"], { source: "cold-start" });
  assert.equal(cold.accepted, true);
  assert.equal(cold.queued, true);
  assert.equal(router.hasPending(), true);
  assert.equal(delivered.length, 0);

  // macOS early open-url before renderer ready -> queued & window shown
  fakeNow += 1200;
  const macOpen = router.handleProtocolUrl("localmcp://join/MAC-2", { source: "open-url" });
  assert.equal(macOpen.accepted, true);
  assert.equal(macOpen.queued, true);
  assert.equal(windowShowCount, 2);

  // Renderer mounts -> consumePending flushes queue and marks ready
  const flushed = router.consumePending();
  assert.equal(flushed.length, 2);
  assert.equal(flushed[0].parsed.code, "COLD-1");
  assert.equal(flushed[1].parsed.code, "MAC-2");
  assert.equal(router.hasPending(), false);
  assert.equal(router.isRendererReady(), true);

  // Windows second-instance while renderer ready -> delivered immediately
  fakeNow += 1200;
  const secondInst = router.handleArgv(["LocalMCP.exe", "localmcp://join/WIN-3"], {
    source: "second-instance",
  });
  assert.equal(secondInst.delivered, true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].parsed.code, "WIN-3");

  // Window closed to tray -> markRendererNotReady -> next URI buffers again
  router.markRendererNotReady();
  fakeNow += 1200;
  const trayWake = router.handleProtocolUrl("localmcp://join/TRAY-4", { source: "open-url" });
  assert.equal(trayWake.queued, true);
  assert.equal(router.markRendererReady().length, 1);
  assert.equal(delivered[1].parsed.code, "TRAY-4");

  // 4. Backend join forwarding helper
  const okForward = await protocolHandler.forwardProtocolJoinToBackend({
    port: 19999,
    secret: "sec-123",
    parsedOrUri: "localmcp://join/FWD-5",
    fetchImpl: async (url, init) => {
      assert.equal(url, "http://127.0.0.1:19999/api/peers/join");
      assert.equal(init.headers["x-secret-key"], "sec-123");
      return { ok: true, status: 200, json: async () => ({ ok: true, peerId: "p1" }) };
    },
  });
  assert.equal(okForward.ok, true);
  assert.equal(okForward.data.peerId, "p1");

  const pending404 = await protocolHandler.forwardProtocolJoinToBackend({
    port: 19999,
    parsedOrUri: "localmcp://join/FWD-6",
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  assert.equal(pending404.ok, true);
  assert.equal(pending404.pendingBackend, true);

  // 5. Verify packaging configs include protocol-handler.cjs and macOS CFBundleURLTypes
  const macBuildSrc = readFileSync(path.join(REPO_ROOT, "desktop", "build", "build-release-mac.cjs"), "utf8");
  assert.ok(macBuildSrc.includes('"desktop/protocol-handler.cjs"'));
  assert.ok(macBuildSrc.includes("CFBundleURLTypes"));
  assert.ok(macBuildSrc.includes('"localmcp"'));

  const winBuildSrc = readFileSync(path.join(REPO_ROOT, "desktop", "build", "build-release.cjs"), "utf8");
  assert.ok(winBuildSrc.includes('"desktop/protocol-handler.cjs"'));
  assert.ok(winBuildSrc.includes("registerProtocol"));
});

test("src/peers/uri.js interoperates with P2P store fields (IPv6, publicWsUrl, hubId) and buildPeerJoinRequestBody", async () => {
  const { createPeerStore } = await import("../../src/peers/store.js");
  const fullPayload = {
    hubId: "hub_mac_99887766",
    name: "MacBook Pro",
    platform: "darwin",
    port: 18787,
    publicWsUrl: "wss://swift-fox.trycloudflare.com",
    lanAddresses: ["192.168.50.12:18787"],
    ipv6Addresses: ["[2001:db8::2]:18787"],
    token: "lmcp_inv_interop_abc123",
    expiresAt: Date.now() + 120_000,
    isTemporaryTunnel: true,
  };

  const builtUri = buildPairingUri(fullPayload);
  assert.ok(builtUri.startsWith("localmcp://join?"));
  const parsedFull = parseLocalMcpUri(builtUri);
  assert.equal(parsedFull.ok, true);
  assert.equal(parsedFull.deviceId, "hub_mac_99887766");
  assert.equal(parsedFull.name, "MacBook Pro");
  assert.equal(parsedFull.origin, "https://swift-fox.trycloudflare.com");
  assert.equal(parsedFull.host, "swift-fox.trycloudflare.com");
  assert.equal(parsedFull.payload.ipv6, "[2001:db8::2]:18787");
  assert.equal(parsedFull.payload.lan, "192.168.50.12:18787");
  assert.equal(parsedFull.payload.temp, "1");

  // Mixed prose extraction preserves IPv6 brackets and full P2P URI
  const extractedFull = extractLocalMcpUriFromText(`配对口令：(${builtUri})，请关联`);
  assert.equal(extractedFull, builtUri);

  // Convert full P2P invite <-> https://<host>/join/<compact>
  const webUrl = toLocalMcpWebUrl(builtUri);
  assert.match(webUrl, /^https:\/\/swift-fox\.trycloudflare\.com\/join\/[A-Za-z0-9_-]+$/);
  const decodedStoreShape = parsePairingUri(webUrl);
  assert.equal(decodedStoreShape.hubId, "hub_mac_99887766");
  assert.deepEqual(decodedStoreShape.lanAddresses, ["192.168.50.12:18787"]);
  assert.deepEqual(decodedStoreShape.ipv6Addresses, ["[2001:db8::2]:18787"]);
  assert.equal(decodedStoreShape.isTemporaryTunnel, true);

  // Store fallback/dynamic module interoperability check
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-uri-store-"));
  try {
    const store = createPeerStore({ stateDir: tmpDir, port: 18787 });
    const parsedByStore = store.parsePairingInput(builtUri);
    assert.equal(parsedByStore.hubId, "hub_mac_99887766");
    assert.deepEqual(parsedByStore.endpoints.ipv6Addresses, ["[2001:db8::2]:18787"]);
    const parsedWebByStore = store.parsePairingInput(toLocalMcpProtocolUri(webUrl));
    assert.equal(parsedWebByStore.hubId, "hub_mac_99887766");
    assert.equal(parsedWebByStore.endpoints.publicWsUrl, "wss://swift-fox.trycloudflare.com");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // Request body adaptation for /api/peers/join
  const fullReqBody = buildPeerJoinRequestBody(parsedFull);
  assert.equal(fullReqBody.uri, parsedFull.protocolUri);
  assert.equal(fullReqBody.targetOrigin, "");

  const shortWebParsed = parseLocalMcpUri("https://peer-a.example/join/ABCD-2345");
  const shortReqBody = buildPeerJoinRequestBody(shortWebParsed);
  assert.equal(shortReqBody.uri, "ABCD-2345");
  assert.equal(shortReqBody.code, "ABCD-2345");
  assert.equal(shortReqBody.targetOrigin, "https://peer-a.example");
});
