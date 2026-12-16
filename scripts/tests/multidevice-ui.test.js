import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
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
      if (process.platform === "win32" && child.pid) {
        try {
          spawnSync("taskkill.exe", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true, timeout: 3000 });
        } catch {}
      }
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    timer.unref?.();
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

test("Desktop 01 Connect & Peer Collaboration modal Playwright gate (zh/en/ja, zero height jump, AirDrop lease/stop)", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const distDir = path.join(REPO_ROOT, "desktop", "renderer-dist");
  assert.equal(existsSync(path.join(distDir, "index.html")), true, "desktop/renderer-dist/index.html must exist");

  const mimeMap = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".woff2": "font/woff2",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".png": "image/png",
  };
  const srv = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/favicon.ico") {
        res.writeHead(204).end();
        return;
      }
      const rel = u.pathname === "/" ? "index.html" : u.pathname.replace(/^\/+/, "");
      const full = path.resolve(distDir, rel);
      if (!full.startsWith(distDir) || !existsSync(full)) {
        res.writeHead(404).end("Not Found");
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { "content-type": mimeMap[ext] || "application/octet-stream" });
      res.end(await readFile(full));
    } catch (err) {
      res.writeHead(500).end(String(err?.message || err));
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;

  const pyScript = `
import json
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]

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

    expected_titles = {
        "zh": ("+ 添加设备", "2 台设备在线", "设备协同管理"),
        "en": ("+ Add Device", "2 Online", "Device Collaboration"),
        "ja": ("+ デバイス追加", "2 台オンライン", "デバイス連携管理"),
    }

    for lang_code, sys_locale in (("zh", "zh-CN"), ("en", "en-US"), ("ja", "ja-JP")):
        ctx = browser.new_context(viewport={"width": 1060, "height": 740})
        init_js = f"""
        (() => {{
            const stateListeners = new Set();
            const toastListeners = new Set();
            const peerListeners = new Set();
            const calls = {{
                lease: 0,
                stop: 0,
                invite: 0,
                join: [],
                lanRequest: [],
                lanApprove: [],
                update: [],
                remove: [],
                ping: [],
            }};
            let mockState = {{
                phase: "standby",
                appVersion: "0.2.10",
                systemLocale: "{sys_locale}",
                platform: "win32",
                arch: "x64",
                isPackaged: true,
                onboardingDismissed: true,
                tunnelConflict: null,
                permissions: {{
                    ALLOW_READ: true,
                    ALLOW_WRITES: false,
                    ALLOW_SHELL: false,
                    ALLOW_SCREENSHOT: false,
                    ALLOW_GUI: false,
                    ALLOW_APPLESCRIPT: false,
                    ALLOW_OPEN: true,
                    ALLOW_AGENTS: true,
                }},
                allowedRoots: ["C:/repo"],
                detectedDrives: ["C:/"],
                updateState: "idle",
                updateInfo: {{}},
                settings: {{
                    connectionMode: "tunnel",
                    tunnelProvider: "cloudflare_quick",
                    language: "{lang_code}",
                    theme: "dark",
                    deviceName: "Office-Win",
                    deviceId: "win_office",
                    onboardingDismissed: true,
                    allowReads: true,
                    allowWrites: false,
                    allowShell: false,
                    allowGui: false,
                    allowAgents: true,
                    allowedRoots: ["C:/repo"],
                    skillsDirectories: [],
                    skillExposure: {{ enabled: true, mode: "all" }},
                }},
                tsFunnelStatus: {{ installed: true, ready: true, loggedIn: true }},
                tailscaleStatus: {{ installed: true, ready: true, loggedIn: true }},
            }};
            let mockPeersState = {{
                ok: true,
                self: {{
                    deviceId: "win_office",
                    displayName: "Office-Win",
                    platform: "win32",
                    isTemporaryTunnel: true,
                    tunnelKind: "temporary",
                }},
                isTemporaryTunnel: true,
                tunnelKind: "temporary",
                peers: [],
                discovery: {{
                    active: false,
                    nearby: [],
                    pendingRequests: [],
                }},
            }};
            window.__peerCalls = calls;
            window.__setMockPeersState = (next) => {{
                mockPeersState = JSON.parse(JSON.stringify(next));
                for (const cb of peerListeners) cb({{ type: "peer_updated" }});
            }};
            window.__emitPeerEvent = (ev) => {{
                for (const cb of peerListeners) cb(ev);
            }};
            try {{
                Object.defineProperty(navigator, "clipboard", {{
                    value: {{ writeText: async () => undefined }},
                    configurable: true,
                }});
            }} catch {{}}
            window.mcpDesktop = {{
                platform: "win32",
                arch: "x64",
                invoke: async (action, payload = {{}}) => {{
                    if (action === "getState") return JSON.parse(JSON.stringify(mockState));
                    if (action === "getPeersState") return JSON.parse(JSON.stringify(mockPeersState));
                    if (action === "leasePeerDiscovery") {{
                        calls.lease += 1;
                        mockPeersState.discovery = {{
                            active: true,
                            nearby: [
                                {{ deviceId: "mac_lan_1", displayName: "Studio-Mac", hostname: "studio-mac", platform: "darwin", paired: false, directLan: true }},
                            ],
                            pendingRequests: mockPeersState.discovery.pendingRequests || [],
                        }};
                        return {{ ok: true, ...mockPeersState.discovery }};
                    }}
                    if (action === "stopPeerDiscovery") {{
                        calls.stop += 1;
                        mockPeersState.discovery = {{
                            active: false,
                            nearby: [],
                            pendingRequests: mockPeersState.discovery.pendingRequests || [],
                        }};
                        return {{ ok: true, active: false, nearby: [], pendingRequests: mockPeersState.discovery.pendingRequests }};
                    }}
                    if (action === "createPeerInvite") {{
                        calls.invite += 1;
                        return {{ ok: true, uri: "localmcp://join?origin=https%3A%2F%2Ftemp.trycloudflare.com&deviceId=win_office&token=inv_tok_1", isTemporaryTunnel: true }};
                    }}
                    if (action === "joinPeerUri") {{
                        calls.join.push(payload.uri || "");
                        const newPeer = {{
                            deviceId: "peer_joined_1",
                            alias: "Joined-Mac",
                            hostname: "joined-mac",
                            platform: "darwin",
                            permission: "full",
                            online: true,
                            status: "online",
                            transportMode: "relay",
                        }};
                        mockPeersState.peers = [...mockPeersState.peers, newPeer];
                        return {{ ok: true, peer: newPeer }};
                    }}
                    if (action === "requestLanPair") {{
                        calls.lanRequest.push(payload.deviceId);
                        return {{ ok: true, requestId: "lan_req_1", targetDeviceId: payload.deviceId, status: "pending" }};
                    }}
                    if (action === "approveLanPair") {{
                        calls.lanApprove.push(payload);
                        mockPeersState.discovery.pendingRequests = (mockPeersState.discovery.pendingRequests || []).filter(
                            (r) => r.requestId !== payload.requestId
                        );
                        if (payload.approve) {{
                            const added = {{
                                deviceId: "mac_incoming_1",
                                alias: "Home-Mac",
                                hostname: "home-mac",
                                platform: "darwin",
                                permission: "full",
                                online: true,
                                status: "online",
                                transportMode: "direct",
                                directLan: true,
                            }};
                            mockPeersState.peers = [...mockPeersState.peers, added];
                            return {{ ok: true, approved: true, peer: added }};
                        }}
                        return {{ ok: true, approved: false }};
                    }}
                    if (action === "updatePeer") {{
                        calls.update.push(payload);
                        mockPeersState.peers = mockPeersState.peers.map((p) =>
                            p.deviceId === payload.deviceId ? {{ ...p, ...payload }} : p
                        );
                        return {{ ok: true, peer: mockPeersState.peers.find((p) => p.deviceId === payload.deviceId) }};
                    }}
                    if (action === "removePeer") {{
                        calls.remove.push(payload.deviceId);
                        mockPeersState.peers = mockPeersState.peers.filter((p) => p.deviceId !== payload.deviceId);
                        return {{ ok: true, deleted: true, deviceId: payload.deviceId }};
                    }}
                    if (action === "pingPeer") {{
                        calls.ping.push(payload.deviceId);
                        mockPeersState.peers = mockPeersState.peers.map((p) =>
                            p.deviceId === payload.deviceId ? {{ ...p, rttMs: 7, packetLossPct: 0 }} : p
                        );
                        return {{ ok: true, connected: true, rttMs: 7, peer: mockPeersState.peers.find((p) => p.deviceId === payload.deviceId) }};
                    }}
                    if (action === "updateSetting" || action === "updateDesktopSettings") {{
                        mockState.settings = {{ ...mockState.settings, ...payload }};
                        for (const cb of stateListeners) cb(JSON.parse(JSON.stringify(mockState)));
                        return JSON.parse(JSON.stringify(mockState));
                    }}
                    if (action === "getLogs") return {{ records: [], totalCount: 0, truncated: false, omittedCount: 0 }};
                    if (action === "getAgents" || action === "refreshAgentDiscovery") return {{ agents: [], updatedAt: Date.now() }};
                    if (action === "getSkills" || action === "getPinnedSkills") return {{ skills: [], roots: [], dirs: [] }};
                    return {{ ok: true }};
                }},
                onState: (cb) => {{ stateListeners.add(cb); return () => stateListeners.delete(cb); }},
                onAuditEvent: () => () => {{}},
                onLogLine: () => () => {{}},
                onUsage: () => () => {{}},
                onWindowActivity: () => () => {{}},
                onToast: (cb) => {{ toastListeners.add(cb); return () => toastListeners.delete(cb); }},
                onPeerEvent: (cb) => {{ peerListeners.add(cb); return () => peerListeners.delete(cb); }},
            }};
        }})()
        """
        ctx.add_init_script(init_js)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda exc: errors.append(f"pageerror: {exc}"))
        page.on("console", lambda msg: errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None)

        page.goto(origin, wait_until="networkidle")
        page.wait_for_selector("[data-peer-manager-trigger='true']", timeout=10000)

        exp_add, exp_online, exp_modal_title = expected_titles[lang_code]
        trig_text = page.locator("[data-peer-manager-trigger='true']").inner_text().strip()
        assert trig_text == exp_add, f"[{lang_code}] expected trigger '{exp_add}', got '{trig_text}'"

        base_metrics = page.evaluate("""
        () => {
            const panel = document.querySelector('.hg-connect-panel');
            const hatch = panel.querySelector('.hg-hatch');
            const trig = document.querySelector('[data-peer-manager-trigger="true"]');
            const wb = document.querySelector('[data-remote-workbench-trigger="true"]');
            const groupTrig = document.querySelector('[data-group-mesh-trigger="true"]');
            const bar = document.querySelector('.win-dragbar');
            const pb = panel.getBoundingClientRect();
            const hb = hatch.getBoundingClientRect();
            const tb = trig.getBoundingClientRect();
            const wbb = wb ? wb.getBoundingClientRect() : null;
            const gb = groupTrig ? groupTrig.getBoundingClientRect() : null;
            const bb = bar ? bar.getBoundingClientRect() : null;
            const trigSpan = trig.querySelector('span:last-child');
            return {
                panelH: pb.height,
                hatchH: hb.height,
                trigW: tb.width,
                trigH: tb.height,
                trigLeft: tb.left,
                trigRight: tb.right,
                trigTextClipped: Boolean(trigSpan && trigSpan.scrollWidth > trigSpan.clientWidth + 1),
                wbW: wbb ? wbb.width : 0,
                wbLeft: wbb ? wbb.left : 0,
                wbRight: wbb ? wbb.right : 0,
                hatchRight: hb.right,
                hatchOverflow: hatch.scrollWidth - hatch.clientWidth,
                hasGroupInBar: Boolean(gb && bb && gb.left >= bb.left && gb.right <= bb.right),
            };
        }
        """)
        assert abs(base_metrics["trigH"] - 32.0) <= 1.0, f"[{lang_code}] trigger height expected ~32px, got {base_metrics}"
        assert abs(base_metrics["trigW"] - 128.0) <= 1.0, f"[{lang_code}] trigger width expected 2U=128px, got {base_metrics}"
        assert not base_metrics["trigTextClipped"], f"[{lang_code}] peer trigger text clipped inside 128px: {base_metrics}"
        if base_metrics["wbW"] > 0:
            assert abs(base_metrics["wbW"] - 128.0) <= 1.0, f"[{lang_code}] workbench btn expected 2U=128px, got {base_metrics}"
            assert abs(base_metrics["trigLeft"] - base_metrics["wbLeft"]) <= 1.0, f"[{lang_code}] peer trigger & workbench left edges misaligned: {base_metrics}"
            assert abs(base_metrics["trigRight"] - base_metrics["wbRight"]) <= 1.0, f"[{lang_code}] peer trigger & workbench right edges misaligned: {base_metrics}"
        assert base_metrics["trigRight"] <= base_metrics["hatchRight"] - 10.0, f"[{lang_code}] peer trigger clipped at right edge of .hg-hatch: {base_metrics}"
        assert base_metrics["hatchOverflow"] <= 1.0, f"[{lang_code}] .hg-hatch overflowed horizontally: {base_metrics}"
        assert base_metrics["hasGroupInBar"], f"[{lang_code}] group trigger must fit cleanly in topbar: {base_metrics}"

        # Before opening modal, lease & stop must both be 0
        calls_before = page.evaluate("() => window.__peerCalls")
        assert calls_before["lease"] == 0 and calls_before["stop"] == 0, f"[{lang_code}] unexpected idle lease: {calls_before}"

        # Update to 2 online peers (with full live telemetry) -> assert ZERO panel & hatch height jump!
        page.evaluate("""
        () => window.__setMockPeersState({
            ok: true,
            self: { deviceId: "win_office", displayName: "Office-Win", platform: "win32", isTemporaryTunnel: true, tunnelKind: "temporary", endpoints: { lanAddresses: ["192.168.18.6:24892"] } },
            isTemporaryTunnel: true,
            tunnelKind: "temporary",
            peers: [
                { deviceId: "mac_1", alias: "Home-Mac", platform: "darwin", arch: "arm64", osLabel: "macOS (arm64)", version: "0.2.10", permission: "full", online: true, status: "online", transportMode: "direct", tier: "lan", directLan: true, rttMs: 11, remoteAddress: "192.168.18.3", localAddress: "192.168.18.6", connectedAt: Date.now() - 43000, packetLossPct: 0 },
                { deviceId: "lin_2", alias: "Lab-Linux", platform: "linux", arch: "x64", osLabel: "Linux (x64)", version: "0.2.10", permission: "readonly", online: true, status: "online", transportMode: "relay", tier: "relay", rttMs: 48, remoteAddress: "203.0.113.10", localAddress: "192.168.18.6", connectedAt: Date.now() - 120000, packetLossPct: 0.5 },
            ],
            discovery: { active: false, nearby: [], pendingRequests: [] },
        })
        """)
        page.wait_for_function(f"() => document.querySelector('[data-peer-manager-trigger]')?.innerText?.includes('{exp_online}')", timeout=5000)

        after_metrics = page.evaluate("""
        () => {
            const panel = document.querySelector('.hg-connect-panel');
            const hatch = panel.querySelector('.hg-hatch');
            return { panelH: panel.getBoundingClientRect().height, hatchH: hatch.getBoundingClientRect().height };
        }
        """)
        assert abs(after_metrics["panelH"] - base_metrics["panelH"]) <= 0.5, f"[{lang_code}] panel height jumped: {base_metrics} vs {after_metrics}"
        assert abs(after_metrics["hatchH"] - base_metrics["hatchH"]) <= 0.5, f"[{lang_code}] hatch height jumped: {base_metrics} vs {after_metrics}"

        # Hover peer trigger -> UU-Remote-style live telemetry popover appears cleanly inside viewport
        page.hover("[data-peer-manager-trigger='true']")
        page.wait_for_selector("[data-peer-telemetry-popover='true']", timeout=5000)
        pop_gate = page.evaluate("""
        () => {
            const pop = document.querySelector('[data-peer-telemetry-popover="true"]');
            const rect = pop.getBoundingClientRect();
            const txt = pop.innerText || "";
            const badWords = ["STUN", "hole", "UDP", "打洞", "NAT"];
            const jargon = badWords.filter((w) => txt.toLowerCase().includes(w.toLowerCase()));
            const smallFonts = [];
            const bigRadii = [];
            for (const el of pop.querySelectorAll("*")) {
                const st = getComputedStyle(el);
                if (st.display === "none" || st.visibility === "hidden") continue;
                const r = el.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
                if (hasText && parseFloat(st.fontSize) < 12.9) {
                    smallFonts.push({ text: el.textContent.trim().slice(0, 30), fontSize: st.fontSize });
                }
                if (r.width > 12 && r.height > 12) {
                    for (const k of ["borderTopLeftRadius", "borderTopRightRadius"]) {
                        if (parseFloat(st[k]) > 3.2) bigRadii.push({ cls: String(el.className), radius: st[k] });
                    }
                }
            }
            return {
                inViewport: rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight,
                overflowX: pop.scrollWidth - pop.clientWidth,
                rtt: document.querySelector('[data-peer-telemetry-rtt="true"]')?.innerText?.trim() || "",
                uptime: document.querySelector('[data-peer-telemetry-uptime="true"]')?.innerText?.trim() || "",
                hasIps: txt.includes("192.168.18.3") && txt.includes("192.168.18.6"),
                hasVersion: txt.includes("v0.2.10"),
                hasOs: txt.includes("macOS (arm64)"),
                jargon,
                smallFonts,
                bigRadii,
            };
        }
        """)
        assert pop_gate["inViewport"], f"[{lang_code}] telemetry popover out of viewport: {pop_gate}"
        assert pop_gate["overflowX"] <= 1, f"[{lang_code}] telemetry popover overflowed: {pop_gate}"
        assert pop_gate["rtt"] == "11 ms", f"[{lang_code}] unexpected initial RTT: {pop_gate}"
        assert ":" in pop_gate["uptime"], f"[{lang_code}] missing uptime clock: {pop_gate}"
        assert pop_gate["hasIps"] and pop_gate["hasVersion"] and pop_gate["hasOs"], f"[{lang_code}] missing telemetry fields: {pop_gate}"
        assert pop_gate["jargon"] == [], f"[{lang_code}] telemetry jargon leaked: {pop_gate}"
        assert pop_gate["smallFonts"] == [], f"[{lang_code}] telemetry fonts < 13px: {pop_gate}"
        assert pop_gate["bigRadii"] == [], f"[{lang_code}] telemetry radii > 3px: {pop_gate}"

        # Click active latency test button inside popover -> updates RTT to 7 ms
        page.click("[data-peer-telemetry-ping='mac_1']")
        page.wait_for_function("() => document.querySelector('[data-peer-telemetry-rtt]')?.innerText?.trim() === '7 ms'", timeout=5000)
        # Switch peer tab inside popover -> shows second peer telemetry
        page.click("[data-peer-telemetry-tab='lin_2']")
        page.wait_for_function("() => document.querySelector('[data-peer-telemetry-rtt]')?.innerText?.trim() === '48 ms'", timeout=5000)

        # Test top-center incoming confirmation bar when modal closed
        page.evaluate("""
        () => {
            window.__setMockPeersState({
                ok: true,
                self: { deviceId: "win_office", displayName: "Office-Win", platform: "win32", isTemporaryTunnel: true },
                isTemporaryTunnel: true,
                peers: [
                    { deviceId: "mac_1", alias: "Home-Mac", platform: "darwin", permission: "full", online: true, status: "online", transportMode: "direct", directLan: true },
                    { deviceId: "lin_2", alias: "Lab-Linux", platform: "linux", permission: "readonly", online: true, status: "online", transportMode: "relay" },
                ],
                discovery: {
                    active: true,
                    nearby: [],
                    pendingRequests: [{ requestId: "req_top_1", displayName: "Nearby-Mac", platform: "darwin" }],
                },
            });
        }
        """)
        page.wait_for_selector("[data-peer-lan-confirm-bar='true']", timeout=5000)
        page.click("[data-peer-lan-allow='req_top_1']")
        page.wait_for_function("() => !document.querySelector('[data-peer-lan-confirm-bar]')", timeout=5000)

        # Open Device Collaboration modal -> immediately leases discovery
        page.click("[data-peer-manager-trigger='true']")
        page.wait_for_selector("[data-peer-manager-dialog='true']", timeout=5000)
        modal_title = page.locator("[data-peer-manager-dialog='true']").inner_text()
        assert exp_modal_title in modal_title, f"[{lang_code}] missing modal title '{exp_modal_title}'"
        page.wait_for_function("() => window.__peerCalls.lease >= 1", timeout=5000)
        assert page.locator("[data-peer-temp-domain-hint='true']").count() == 1, f"[{lang_code}] expected gentle temp domain hint"

        # Verify zero technical jargon & typography/radius gate inside modal
        modal_gate = page.evaluate("""
        () => {
            const dlg = document.querySelector('[data-peer-manager-dialog="true"]');
            const txt = dlg.innerText || "";
            const badWords = ["STUN", "hole", "UDP", "打洞", "NAT"];
            const jargon = badWords.filter((w) => txt.toLowerCase().includes(w.toLowerCase()));
            const smallFonts = [];
            const bigRadii = [];
            for (const el of dlg.querySelectorAll("*")) {
                const st = getComputedStyle(el);
                if (st.display === "none" || st.visibility === "hidden") continue;
                const rect = el.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) continue;
                const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
                if (hasText && parseFloat(st.fontSize) < 12.9) {
                    smallFonts.push({ text: el.textContent.trim().slice(0, 30), fontSize: st.fontSize });
                }
                if (rect.width > 12 && rect.height > 12) {
                    for (const k of ["borderTopLeftRadius", "borderTopRightRadius"]) {
                        if (parseFloat(st[k]) > 3.2) {
                            bigRadii.push({ cls: String(el.className), radius: st[k] });
                        }
                    }
                }
            }
            const hintStyle = getComputedStyle(dlg.querySelector('[data-peer-temp-domain-hint="true"]'));
            return {
                jargon,
                smallFonts,
                bigRadii,
                overflowX: dlg.scrollWidth - dlg.clientWidth,
                hintColor: hintStyle.color,
            };
        }
        """)
        assert modal_gate["jargon"] == [], f"[{lang_code}] jargon leaked: {modal_gate['jargon']}"
        assert modal_gate["smallFonts"] == [], f"[{lang_code}] fonts < 13px: {modal_gate['smallFonts']}"
        assert modal_gate["bigRadii"] == [], f"[{lang_code}] radii > 3px: {modal_gate['bigRadii']}"
        assert modal_gate["overflowX"] <= 1, f"[{lang_code}] modal horizontal overflow: {modal_gate['overflowX']}"

        # Copy invite, paste join URI, LAN pair, rename, permission toggle, remove, then close & verify stop
        page.click("[data-peer-copy-invite='true']")
        page.fill("[data-peer-join-input='true']", "localmcp://join?origin=https%3A%2F%2Fpeer.example&deviceId=peer_joined_1&token=abc")
        page.click("[data-peer-join-submit='true']")
        page.wait_for_selector("[data-peer-row='peer_joined_1']", timeout=5000)

        page.click("[data-peer-lan-pair='mac_lan_1']")
        page.click("[data-peer-rename='peer_joined_1']")
        page.fill("[data-peer-alias-input='peer_joined_1']", "Studio-Mac-Edited")
        page.click("[data-peer-alias-save='peer_joined_1']")
        page.wait_for_function("() => document.querySelector('[data-peer-row=peer_joined_1]')?.innerText?.includes('Studio-Mac-Edited')", timeout=5000)

        page.click("[data-peer-perm='peer_joined_1:readonly']")
        page.click("[data-peer-remove='peer_joined_1']")
        page.wait_for_function("() => !document.querySelector('[data-peer-row=peer_joined_1]')", timeout=5000)

        # Close modal -> stopPeerDiscovery must fire immediately
        page.click("[data-peer-modal-close='true']")
        page.wait_for_function("() => !document.querySelector('[data-peer-manager-dialog]') && window.__peerCalls.stop >= 1", timeout=5000)

        final_calls = page.evaluate("() => window.__peerCalls")
        assert final_calls["invite"] >= 1
        assert len(final_calls["join"]) == 1
        assert final_calls["lanRequest"] == ["mac_lan_1"]
        assert any(u.get("permission") == "readonly" for u in final_calls["update"])
        assert final_calls["remove"] == ["peer_joined_1"]
        assert "mac_1" in final_calls["ping"]
        assert errors == [], f"[{lang_code}] desktop runtime errors: {errors}"
        ctx.close()

    browser.close()
print("DESKTOP_OK")
`;

  const pyFile = path.join(os.tmpdir(), `lmcp-p5-desktop-${Date.now()}.py`);
  writeFileSync(pyFile, pyScript, "utf8");
  t.after(() => rmSync(pyFile, { force: true }));
  const res = await runPythonAsync(pyBin, [pyFile, origin]);
  assert.equal(res.status, 0, `Desktop Playwright failed: ${res.stderr}\n${res.stdout}`);
  if (String(res.stdout).includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser available for Playwright");
    return;
  }
  assert.match(res.stdout, /DESKTOP_OK/);
});

test("Web /remote/chat Device Selector progressive disclosure, remote device switching, and UI layout gate (zh/en/ja)", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-p5-web-"));
  const hostHome = path.join(tmpRoot, "host-home");
  const macHome = path.join(tmpRoot, "mac-home");
  const hostRepo = path.join(tmpRoot, "host-repo");
  const macRepo = path.join(tmpRoot, "mac-repo");
  mkdirSync(hostRepo, { recursive: true });
  mkdirSync(macRepo, { recursive: true });
  writeFileSync(path.join(hostRepo, "host_readme.md"), "# Host Repo\n", "utf8");
  writeFileSync(path.join(macRepo, "mac_only_file.ts"), "export const remoteMac = true;\n", "utf8");
  writeFileSync(path.join(macRepo, "preview_demo.html"), "<!doctype html><html><body><h1>MAC_HTML_PREVIEW</h1></body></html>", "utf8");

  const hostSessId = "11111111-1111-4111-8111-aaaaaaaaaaaa";
  const macSessId = "22222222-2222-4222-8222-bbbbbbbbbbbb";
  mkdirSync(path.join(hostHome, ".gemini", "antigravity", "brain", hostSessId, ".system_generated", "logs"), { recursive: true });
  writeFileSync(
    path.join(hostHome, ".gemini", "antigravity", "brain", hostSessId, ".system_generated", "logs", "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Host Windows session prompt" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Host Windows session reply" }),
    ].join("\n") + "\n",
    "utf8"
  );
  mkdirSync(path.join(macHome, ".gemini", "antigravity", "brain", macSessId, ".system_generated", "logs"), { recursive: true });
  writeFileSync(
    path.join(macHome, ".gemini", "antigravity", "brain", macSessId, ".system_generated", "logs", "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Remote Mac session prompt" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Remote Mac session reply" }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "multidevice-web-secret-123";
  const createNodeRouter = (name, devId, homeDir, repoDir) => {
    const config = createRuntimeConfig({
      cwd: repoDir,
      env: {
        SECRET_KEY: secret,
        CONNECTION_MODE: "tunnel",
        LOCAL_CONTROL_ROOTS: repoDir,
        ALLOW_AGENTS: "1",
        ALLOW_WRITES: "1",
        ALLOW_SHELL: "1",
        MCP_SERVER_NAME: name,
        DEVICE_ID: devId,
      },
    });
    const auth = createAuthService({ config });
    const audit = createAuditLogger({ auditDir: config.state.auditDir });
    const hub = createAgentHub({
      baseDir: config.state.artifactDir,
      homeDir,
      defaultCwd: repoDir,
      getAllowedRoots: () => [repoDir],
      resolveAllowedCwd: async (p) => p || repoDir,
      audit: async () => {},
      providers: new Map(),
    });
    const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir, dbPath: "" });
    return { router, hub };
  };

  const hostNode = createNodeRouter("Office-Win", "win_host_1", hostHome, hostRepo);
  const macNode = createNodeRouter("Studio-Mac", "mac_peer_2", macHome, macRepo);

  let modeMulti = false;
  let webCalls = { lease: 0, stop: 0, macUiHits: [] };
  const selfInfo = {
    deviceId: "win_host_1",
    alias: "Office-Win",
    name: "Office-Win",
    hostname: "office-win",
    platform: "win32",
    online: true,
    status: "online",
    transportMode: "local",
    permission: "full",
    isSelf: true,
  };
  let remoteDevices = [
    {
      deviceId: "mac_peer_2",
      alias: "Studio-Mac",
      name: "Studio-Mac",
      hostname: "studio-mac",
      platform: "darwin",
      online: true,
      status: "online",
      transportMode: "direct",
      directLan: true,
      permission: "full",
    },
    {
      deviceId: "linux_wait_3",
      alias: "Lab-Server",
      name: "Lab-Server",
      hostname: "lab-server",
      platform: "linux",
      online: false,
      status: "reconnecting",
      transportMode: "relay",
      permission: "readonly",
    },
  ];
  let discoveryState = {
    active: false,
    nearby: [],
    pendingRequests: [],
  };

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/__test/set-mode") {
      modeMulti = u.searchParams.get("multi") === "1";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, modeMulti }));
      return;
    }
    if (u.pathname === "/__test/calls") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(webCalls));
      return;
    }
    if (u.pathname === "/api/ui/peers") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          self: selfInfo,
          count: modeMulti ? remoteDevices.length : 0,
          devices: modeMulti ? remoteDevices : [],
          isTemporaryTunnel: true,
        })
      );
      return;
    }
    if (u.pathname === "/api/peers") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          self: { ...selfInfo, isTemporaryTunnel: true },
          isTemporaryTunnel: true,
          tunnelKind: "temporary",
          peers: modeMulti ? remoteDevices : [],
          discovery: discoveryState,
        })
      );
      return;
    }
    if (u.pathname === "/api/peers/discovery/lease" && req.method === "POST") {
      webCalls.lease += 1;
      discoveryState = { ...discoveryState, active: true };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...discoveryState }));
      return;
    }
    if (u.pathname === "/api/peers/discovery/stop" && req.method === "POST") {
      webCalls.stop += 1;
      discoveryState = { active: false, nearby: [], pendingRequests: [] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...discoveryState }));
      return;
    }
    if (u.pathname.startsWith("/api/peers/mac_peer_2/ui")) {
      const subPath = u.pathname.slice("/api/peers/mac_peer_2/ui".length) || "/";
      const rewritten = `${subPath === "/" ? "/api/ui" : `/api/ui${subPath}`}${u.search}`;
      webCalls.macUiHits.push(subPath);
      const macUrl = new URL(rewritten, "http://127.0.0.1");
      if (subPath === "/shell/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            shells: [{ id: "shell_mac_1", title: "zsh (Studio-Mac)", cwd: macRepo, running: true }],
          })
        );
        return;
      }
      if (subPath === "/shell/output") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, chunks: [{ seq: 1, data: "mac-studio% uname\nDarwin\n" }], seq: 1 }));
        return;
      }
      await macNode.router.handle(req, res, macUrl);
      return;
    }
    if (u.pathname.startsWith("/api/peers/linux_wait_3/ui")) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Device waiting to reconnect" }));
      return;
    }
      const handled = await hostNode.router.handle(req, res, u);
      if (!handled && !res.writableEnded) {
        res.writeHead(204).end();
      }
  });

  const trackedSockets = new Set();
  srv.on("connection", (sock) => {
    trackedSockets.add(sock);
    sock.once("close", () => trackedSockets.delete(sock));
  });
  srv.on("upgrade", (req, socket, head) => {
    trackedSockets.add(socket);
    socket.once("close", () => trackedSockets.delete(socket));
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/api/peers/mac_peer_2/ui/ws") {
      const macUrl = new URL(`/api/ui/ws${u.search}`, "http://127.0.0.1");
      macNode.router.handleUpgrade(req, socket, head, macUrl);
      return;
    }
    hostNode.router.handleUpgrade(req, socket, head, u);
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    hostNode.router.close();
    macNode.router.close();
    await hostNode.hub.close();
    await macNode.hub.close();
    for (const sock of trackedSockets) {
      try {
        sock.destroy();
      } catch {}
    }
    srv.closeAllConnections?.();
    await Promise.race([
      new Promise((r) => srv.close(r)),
      new Promise((r) => setTimeout(r, 800)),
    ]);
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200, "login must succeed");
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  assert.ok(cookiePair.includes("="), "login must return session cookie");

  const pyScript = `
import json
import sys
import urllib.request
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
cookie_pair = sys.argv[2]
ck_name, ck_val = cookie_pair.split("=", 1)

def set_mode(multi):
    urllib.request.urlopen(f"{origin}/__test/set-mode?multi={'1' if multi else '0'}", timeout=5).read()

def get_calls():
    return json.loads(urllib.request.urlopen(f"{origin}/__test/calls", timeout=5).read().decode())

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

    def check_page_gate(page, label):
        rep = page.evaluate("""
        () => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const badFonts = [];
            const badRadii = [];
            const badWords = ["stun", "hole-punch", "打洞"];
            const jargon = badWords.filter((w) => (document.body.innerText || "").toLowerCase().includes(w));
            for (const el of document.querySelectorAll("body *")) {
                const st = getComputedStyle(el);
                if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) continue;
                const rect = el.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) continue;
                const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
                if (hasText && parseFloat(st.fontSize) < 12.9) {
                    badFonts.push({ tag: el.tagName, cls: String(el.className), size: st.fontSize });
                }
                const isDot = el.classList.contains("status-dot") || el.classList.contains("toast-dot");
                if (!isDot && rect.width > 12 && rect.height > 12) {
                    for (const k of ["borderTopLeftRadius", "borderTopRightRadius"]) {
                        if (parseFloat(st[k]) > 3.2) {
                            badRadii.push({ cls: String(el.className), val: st[k] });
                        }
                    }
                }
            }
            return { overflow, badFonts, badRadii, jargon };
        }
        """)
        assert rep["overflow"] <= 1, f"{label}: horizontal overflow={rep['overflow']}"
        assert rep["badFonts"] == [], f"{label}: font < 13px={rep['badFonts']}"
        assert rep["badRadii"] == [], f"{label}: radius > 3px={rep['badRadii']}"
        assert rep["jargon"] == [], f"{label}: jargon={rep['jargon']}"

    # 1. Single-device mode: Device Selector MUST NOT exist in DOM
    set_mode(False)
    ctx_single = browser.new_context(viewport={"width": 1440, "height": 900})
    ctx_single.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    p1 = ctx_single.new_page()
    errs1 = []
    p1.on("pageerror", lambda e: errs1.append(str(e)))
    p1.goto(f"{origin}/remote/chat", wait_until="domcontentloaded")
    p1.wait_for_selector(".session-pane", timeout=10000)
    assert p1.locator("#device-switcher-trigger").count() == 0, "Single device mode must hide #device-switcher-trigger"
    check_page_gate(p1, "single-1440")
    assert errs1 == [], f"single-mode errors: {errs1}"
    ctx_single.close()

    # 2. Multi-device mode across locales and viewports
    set_mode(True)
    for lang_code in ("zh", "en", "ja"):
        for vw, vh, label in ((1440, 900, "desktop"), (1180, 820, "narrow"), (768, 1024, "tablet"), (375, 812, "phone")):
            ctx = browser.new_context(viewport={"width": vw, "height": vh})
            ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
            ctx.add_init_script(f"try{{localStorage.setItem('lmcp_ui_lang','{lang_code}');}}catch{{}}")
            page = ctx.new_page()
            errs = []
            page.on("pageerror", lambda e: errs.append(str(e)))
            page.goto(f"{origin}/remote/chat", wait_until="domcontentloaded")
            page.wait_for_selector(".cockpit-shell", timeout=15000)
            if label == "tablet":
                # Open left drawer on tablet so session-pane & switcher are visible and measurable
                page.wait_for_selector('[data-action="toggle-tablet-drawer"]', timeout=10000)
                page.click('[data-action="toggle-tablet-drawer"]')
            page.wait_for_selector("#device-switcher-trigger", timeout=10000)
            check_page_gate(page, f"{lang_code}-{label}")

            if lang_code == "zh" and label in ("desktop", "phone"):
                # Open switcher dropdown -> verify online/waiting + direct/relay badges
                page.click("#device-switcher-trigger", timeout=5000)
                page.wait_for_selector("#device-switcher-popover", timeout=5000)
                pop_txt = page.locator("#device-switcher-popover").inner_text()
                assert "Studio-Mac" in pop_txt and "直连" in pop_txt and "在线" in pop_txt, f"Unexpected popover text: {pop_txt}"
                assert "Lab-Server" in pop_txt and "中转" in pop_txt and "等待重连" in pop_txt, f"Unexpected offline row: {pop_txt}"

                # Switch to remote Studio-Mac
                page.click('[data-device-id="mac_peer_2"]', timeout=5000)
                page.wait_for_function("() => window.location.pathname.includes('/remote/chat/mac_peer_2')", timeout=10000)
                page.wait_for_function("() => document.body.innerText.includes('Remote Mac session prompt')", timeout=10000)
                assert "/bootstrap" in get_calls()["macUiHits"]

                if label == "desktop":
                    # Open right panel Files -> should load Mac repo file + HTML preview URL prefixed with /api/peers/mac_peer_2/ui/
                    if page.locator(".right-pane .right-tabs").count() == 0:
                        page.click('[data-action="toggle-right-panel"]', timeout=5000)
                    page.wait_for_function("() => document.body.innerText.includes('mac_only_file.ts')", timeout=10000)
                    assert "/workspace/files" in get_calls()["macUiHits"]

                    # Open Shell tab via + Launcher -> should query Mac shell list
                    page.click('#right-pane-region [data-action="open-right-launcher"]', timeout=5000)
                    page.wait_for_selector('#wb-launcher-list [data-action="set-right-tab"][data-tab="shell"]', timeout=5000)
                    page.click('#wb-launcher-list [data-action="set-right-tab"][data-tab="shell"]', timeout=5000)
                    page.wait_for_function("() => document.body.innerText.includes('mac-studio% uname')", timeout=10000)
                    assert "/shell/list" in get_calls()["macUiHits"]

                    # Open + Add Device modal from switcher -> verify AirDrop lease + stop
                    page.click("#device-switcher-trigger", timeout=5000)
                    page.click("#device-switcher-add-btn", timeout=5000)
                    page.wait_for_selector("#web-peer-modal", timeout=5000)
                    page.wait_for_selector("#web-peer-temp-hint", timeout=5000)
                    c_open = page.evaluate('''async () => await (await fetch("/__test/calls")).json()''')
                    assert c_open["lease"] >= 1, f"expected lease>=1, got {c_open}"
                    page.click('#web-peer-modal [data-action="close-modals"]', timeout=5000)
                    page.wait_for_function("() => !document.querySelector('#web-peer-modal')", timeout=5000)
                    c_close = page.evaluate('''async () => await (await fetch("/__test/calls")).json()''')
                    assert c_close["stop"] >= 1, f"expected stop>=1, got {c_close}"

                    # Switch to waiting-to-reconnect Lab-Server -> gentle banner, zero crash
                    page.click("#device-switcher-trigger", timeout=5000)
                    page.click('[data-device-id="linux_wait_3"]', timeout=5000)
                    page.wait_for_selector(".peer-status-banner.is-reconnecting", timeout=10000)

            assert errs == [], f"{lang_code}-{label} page errors: {errs}"
            ctx.close()

    browser.close()
print("WEB_OK")
`;

  const pyFile = path.join(os.tmpdir(), `lmcp-p5-web-${Date.now()}.py`);
  writeFileSync(pyFile, pyScript, "utf8");
  t.after(() => rmSync(pyFile, { force: true }));
  const res = await runPythonAsync(pyBin, [pyFile, origin, cookiePair], 45000);
  assert.equal(res.status, 0, `Web Playwright failed: ${res.stderr}\n${res.stdout}`);
  if (String(res.stdout).includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser available for Playwright");
    return;
  }
  assert.match(res.stdout, /WEB_OK/);
});
