"use strict";

const zlib = require("node:zlib");

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([lenBuf, combined, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function blendPixel(buf, idx, r, g, b, alpha) {
  const a = clamp01(alpha);
  if (a <= 0) return;
  const dstA = buf[idx + 3] / 255;
  const outA = a + dstA * (1 - a);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * a + buf[idx] * dstA * (1 - a)) / outA);
  buf[idx + 1] = Math.round((g * a + buf[idx + 1] * dstA * (1 - a)) / outA);
  buf[idx + 2] = Math.round((b * a + buf[idx + 2] * dstA * (1 - a)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function sdRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - radius;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 0 ? clamp01((wx * vx + wy * vy) / lenSq) : 0;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function sdTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = sdSegment(px, py, ax, ay, bx, by);
  const d2 = sdSegment(px, py, bx, by, cx, cy);
  const d3 = sdSegment(px, py, cx, cy, ax, ay);
  const minD = Math.min(d1, d2, d3);
  const s1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const s2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
  const s3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
  const inside = (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0);
  return inside ? -minD : minD;
}

function createMacDmgBackgroundPng({ width = 540, height = 380 } = {}) {
  const w = Math.max(64, Math.round(width));
  const h = Math.max(64, Math.round(height));
  const sx = w / 540;
  const sy = h / 380;
  const sMin = Math.min(sx, sy);
  const rgba = Buffer.alloc(w * h * 4, 255);

  const gridStep = Math.max(8, Math.round(24 * sMin));
  const topAccentH = Math.max(2, Math.round(3 * sy));
  const borderW = Math.max(1, Math.round(1 * sMin));

  const arrowY = 130 * sy;
  const shaftX1 = 212 * sx;
  const shaftX2 = 304 * sx;
  const shaftHalfThick = 2.4 * sMin;
  const headTipX = 328 * sx;
  const headBackX = 300 * sx;
  const headHalfH = 14 * sy;

  const boxLeft = 40 * sx;
  const boxRight = 500 * sx;
  const boxTop = 235 * sy;
  const boxBottom = 355 * sy;
  const boxCx = (boxLeft + boxRight) * 0.5;
  const boxCy = (boxTop + boxBottom) * 0.5;
  const boxHalfW = (boxRight - boxLeft) * 0.5;
  const boxHalfH = (boxBottom - boxTop) * 0.5;
  const boxRadius = 8 * sMin;
  const boxAccentRight = boxLeft + 56 * sx;
  const boxAccentBottom = boxTop + Math.max(2, 3 * sy);

  const dividerY = 210 * sy;
  const dividerX1 = 40 * sx;
  const dividerX2 = 500 * sx;

  for (let y = 0; y < h; y += 1) {
    const isGridY = y % gridStep === 0;
    const isOuterY = y < borderW || y >= h - borderW;
    const isTopAccent = y < topAccentH;
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      rgba[idx] = 246;
      rgba[idx + 1] = 245;
      rgba[idx + 2] = 241;
      rgba[idx + 3] = 255;

      if (isGridY || x % gridStep === 0) {
        blendPixel(rgba, idx, 22, 21, 19, 0.035);
      }

      if (Math.abs(y - dividerY) <= 0.6 && x >= dividerX1 && x <= dividerX2) {
        const dashPhase = Math.floor((x - dividerX1) / Math.max(3, 6 * sx)) % 2;
        if (dashPhase === 0) {
          blendPixel(rgba, idx, 22, 21, 19, 0.11);
        }
      }

      const dBox = sdRoundedBox(x, y, boxCx, boxCy, boxHalfW, boxHalfH, boxRadius);
      if (dBox < 1.5) {
        const fillAlpha = clamp01(0.5 - dBox);
        if (fillAlpha > 0) {
          blendPixel(rgba, idx, 255, 255, 255, fillAlpha * 0.9);
          if (y >= boxTop && y < boxAccentBottom && x >= boxLeft + 10 * sx && x <= boxAccentRight) {
            blendPixel(rgba, idx, 223, 176, 83, fillAlpha * 0.95);
          }
        }
        const borderAlpha = clamp01(0.8 - Math.abs(dBox));
        if (borderAlpha > 0) {
          blendPixel(rgba, idx, 22, 21, 19, borderAlpha * 0.14);
        }
      }

      if (x >= shaftX1 - 20 * sx && x <= headTipX + 8 * sx && Math.abs(y - arrowY) <= headHalfH + 6 * sy) {
        const dTick1 = sdSegment(x, y, shaftX1 - 12 * sx, arrowY, shaftX1 - 6 * sx, arrowY) - shaftHalfThick;
        const tickAlpha = clamp01(0.7 - dTick1);
        if (tickAlpha > 0) {
          blendPixel(rgba, idx, 223, 176, 83, tickAlpha * 0.9);
        }

        const dShaft = sdSegment(x, y, shaftX1, arrowY, shaftX2, arrowY) - shaftHalfThick;
        const shaftAlpha = clamp01(0.7 - dShaft);
        if (shaftAlpha > 0) {
          blendPixel(rgba, idx, 42, 40, 36, shaftAlpha);
        }

        const dTri = sdTriangle(
          x,
          y,
          headBackX,
          arrowY - headHalfH,
          headTipX,
          arrowY,
          headBackX,
          arrowY + headHalfH
        );
        const triAlpha = clamp01(0.65 - dTri);
        if (triAlpha > 0) {
          blendPixel(rgba, idx, 212, 155, 53, triAlpha);
        }
        const triEdgeAlpha = clamp01(0.7 - Math.abs(dTri));
        if (triEdgeAlpha > 0) {
          blendPixel(rgba, idx, 42, 40, 36, triEdgeAlpha * 0.35);
        }
      }

      if (isTopAccent) {
        blendPixel(rgba, idx, 223, 176, 83, 1);
      } else if (isOuterY || x < borderW || x >= w - borderW) {
        blendPixel(rgba, idx, 22, 21, 19, 0.12);
      }
    }
  }

  return encodePngRgba(w, h, rgba);
}

const INSTALL_CMD =
  'APP=$(ls -td /Volumes/*/LocalMCP.app /Volumes/*/本地智控.app 2>/dev/null | head -n 1); if [ -n "$APP" ]; then VOL="$(dirname "$APP")"; rm -rf "/Applications/LocalMCP.app" "/Applications/本地智控.app" && ditto "$APP" "/Applications/LocalMCP.app" && xattr -cr "/Applications/LocalMCP.app" && hdiutil detach "$VOL" -quiet; else curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash; fi; open "/Applications/LocalMCP.app"';

const REPAIR_CMD =
  'if [ -d "/Applications/本地智控.app" ] && [ ! -d "/Applications/LocalMCP.app" ]; then mv "/Applications/本地智控.app" "/Applications/LocalMCP.app"; fi; xattr -cr "/Applications/LocalMCP.app" && open "/Applications/LocalMCP.app"';

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function createMacDmgInstallHelperHtml({ version = "" } = {}) {
  const cleanVer = String(version || "").trim().replace(/^v/i, "");
  const verBadge = cleanVer ? `v${escapeHtml(cleanVer)}` : "macOS";

  const i18n = {
    zh: {
      docTitle: "本地智控 · macOS 安装",
      brand: "本地智控 · LocalMCP",
      heading: "安装并解锁本地智控",
      lead: "解除 macOS 未签名拦截，自动移入应用程序并推出磁盘。",
      aiBtn: "复制给 AI 助手（安装并解锁）",
      aiCopied: "已复制，直接发给 Codex / Claude 即可",
      cliBtn: "复制终端命令",
      cliCopied: "已复制！请打开终端 Command+V 回车",
      repairSummary: "已拖入应用程序但提示“已损坏”？",
      repairAiBtn: "复制解锁指令给 AI 助手",
      repairCliBtn: "复制解锁命令",
      rawSummary: "查看原始终端命令",
      releasesLabel: "GitHub Releases",
      aiInstallPrompt: `请帮我在 macOS 上安装并解锁 LocalMCP（本地智控 ${verBadge}）：执行以下命令将应用安装到 /Applications/LocalMCP.app、清除 Gatekeeper 隔离属性、推出 DMG 并启动（保留原有配置）：\n\n${INSTALL_CMD}`,
      aiRepairPrompt: `请帮我解锁 macOS 上的 LocalMCP（本地智控 ${verBadge}，解决“已损坏无法打开”提示）：执行以下命令清除 Gatekeeper 隔离属性并启动：\n\n${REPAIR_CMD}`,
    },
    en: {
      docTitle: "LocalMCP · macOS Setup",
      brand: "LocalMCP",
      heading: "Install & Unlock LocalMCP",
      lead: "Clears macOS Gatekeeper quarantine, moves to Applications, and ejects the disk.",
      aiBtn: "Copy for AI Assistant (Install & Unlock)",
      aiCopied: "Copied — paste directly into Codex / Claude",
      cliBtn: "Copy Terminal Command",
      cliCopied: "Copied! Open Terminal, press Command+V & Enter",
      repairSummary: "Already in Applications and seeing \"is damaged\"?",
      repairAiBtn: "Copy Unlock Prompt for AI",
      repairCliBtn: "Copy Unlock Command",
      rawSummary: "Show raw command",
      releasesLabel: "GitHub Releases",
      aiInstallPrompt: `Please install and unlock LocalMCP (${verBadge}) on my Mac by running:\n\n${INSTALL_CMD}`,
      aiRepairPrompt: `Please unlock LocalMCP (${verBadge}) on my Mac to clear the Gatekeeper warning by running:\n\n${REPAIR_CMD}`,
    },
    ja: {
      docTitle: "LocalMCP · macOS 導入",
      brand: "LocalMCP",
      heading: "LocalMCP を導入・解除",
      lead: "macOS の未署名ブロックを解除し、Applications へ配置して DMG を取り出します。",
      aiBtn: "AI 助手へコピー（導入・解除）",
      aiCopied: "コピー完了 — Codex / Claude にそのまま送信",
      cliBtn: "端末コマンドをコピー",
      cliCopied: "コピー完了！ターミナルで Command+V → Enter",
      repairSummary: "既に配置済みで「壊れている」と表示される場合",
      repairAiBtn: "解除指示を AI 助手へコピー",
      repairCliBtn: "解除コマンドをコピー",
      rawSummary: "コマンドを表示",
      releasesLabel: "GitHub Releases",
      aiInstallPrompt: `macOS で LocalMCP（${verBadge}）を導入して Gatekeeper の警告を解除してください：\n\n${INSTALL_CMD}`,
      aiRepairPrompt: `macOS で LocalMCP（${verBadge}）の隔離属性を解除して起動してください：\n\n${REPAIR_CMD}`,
    },
  };

  const i18nJson = JSON.stringify(i18n).replace(/</g, "\\u003c");
  const cmdsJson = JSON.stringify({ install: INSTALL_CMD, repair: REPAIR_CMD }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(i18n.zh.docTitle)}</title>
  <style>
    :root {
      --bg: #f6f5f2;
      --fg: #161513;
      --muted: #6e6960;
      --line: rgba(22, 21, 19, 0.12);
      --gold: #dfb053;
      --gold-ink: #16130d;
      --ok: #1b8a5a;
      --code-bg: rgba(22, 21, 19, 0.045);
      --mono: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans", "Segoe UI", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111110;
        --fg: #f2efe9;
        --muted: #9a948a;
        --line: rgba(242, 239, 233, 0.12);
        --code-bg: rgba(242, 239, 233, 0.05);
      }
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; }
    body {
      background: var(--bg);
      color: var(--fg);
      font-family: var(--sans);
      -webkit-font-smoothing: antialiased;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 32px 24px;
    }
    .shell { width: 100%; max-width: 520px; }
    .top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 24px;
      border-bottom: 1px solid var(--line);
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 14px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    .mark {
      width: 20px;
      height: 20px;
      border-radius: 2px;
      background: var(--gold);
      color: var(--gold-ink);
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .ver { font-family: var(--mono); font-size: 12px; color: var(--muted); font-weight: 500; }
    .lang { display: inline-flex; gap: 12px; }
    .lang-btn {
      border: 0;
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-size: 13px;
      padding: 2px 0;
      cursor: pointer;
      border-bottom: 1.5px solid transparent;
    }
    .lang-btn:hover { color: var(--fg); }
    .lang-btn.active { color: var(--fg); font-weight: 600; border-bottom-color: var(--gold); }
    .hero { padding: 48px 0 40px; }
    h1 { margin: 0; font-size: 28px; font-weight: 700; letter-spacing: -0.025em; line-height: 1.25; }
    .lead { margin: 12px 0 0; font-size: 15px; line-height: 1.65; color: var(--muted); }
    .actions { margin-top: 30px; display: flex; flex-wrap: wrap; gap: 10px; }
    .btn {
      height: 40px;
      padding: 0 18px;
      border-radius: 2px;
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: opacity 120ms ease, border-color 120ms ease;
    }
    .btn-primary { border: 1px solid var(--gold); background: var(--gold); color: var(--gold-ink); }
    .btn-primary:hover { opacity: 0.9; }
    .btn-ghost { border: 1px solid var(--line); background: transparent; color: var(--fg); font-weight: 500; }
    .btn-ghost:hover { border-color: var(--fg); }
    .btn-sm { height: 32px; padding: 0 12px; font-size: 13px; }
    .btn.copied { border-color: var(--ok) !important; background: var(--ok) !important; color: #ffffff !important; }
    .extras { border-top: 1px solid var(--line); padding-top: 20px; display: flex; flex-direction: column; gap: 12px; }
    details summary { cursor: pointer; font-size: 13px; color: var(--muted); list-style: none; user-select: none; }
    details summary::-webkit-details-marker { display: none; }
    details summary::before { content: "+ "; font-family: var(--mono); opacity: 0.7; }
    details[open] summary::before { content: "- "; }
    details summary:hover { color: var(--fg); }
    .sub-actions { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 8px; }
    .cmd-box {
      margin: 10px 0 0;
      padding: 12px;
      border-radius: 2px;
      background: var(--code-bg);
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.55;
      color: var(--muted);
      white-space: pre-wrap;
      word-break: break-all;
      user-select: all;
    }
    .foot { margin-top: 36px; display: flex; justify-content: space-between; font-size: 12.5px; color: var(--muted); }
    .foot a { color: inherit; text-decoration: none; border-bottom: 1px solid var(--line); }
    .foot a:hover { color: var(--fg); border-bottom-color: var(--fg); }
  </style>
</head>
<body>
  <main class="shell">
    <header class="top">
      <div class="brand">
        <span class="mark">&gt;_</span>
        <span data-i18n="brand">${escapeHtml(i18n.zh.brand)}</span>
        <span class="ver">${verBadge}</span>
      </div>
      <nav class="lang" aria-label="Language">
        <button type="button" class="lang-btn" data-lang="zh">简体中文</button>
        <button type="button" class="lang-btn" data-lang="en">English</button>
        <button type="button" class="lang-btn" data-lang="ja">日本語</button>
      </nav>
    </header>

    <section class="hero">
      <h1 data-i18n="heading">${escapeHtml(i18n.zh.heading)}</h1>
      <p class="lead" data-i18n="lead">${escapeHtml(i18n.zh.lead)}</p>
      <div class="actions">
        <button type="button" class="btn btn-primary copy-btn" data-ai="install" data-i18n="aiBtn">${escapeHtml(i18n.zh.aiBtn)}</button>
        <button type="button" class="btn btn-ghost copy-btn" data-copy="install" data-i18n="cliBtn">${escapeHtml(i18n.zh.cliBtn)}</button>
      </div>
    </section>

    <section class="extras">
      <details>
        <summary data-i18n="repairSummary">${escapeHtml(i18n.zh.repairSummary)}</summary>
        <div class="sub-actions">
          <button type="button" class="btn btn-ghost btn-sm copy-btn" data-ai="repair" data-i18n="repairAiBtn">${escapeHtml(i18n.zh.repairAiBtn)}</button>
          <button type="button" class="btn btn-ghost btn-sm copy-btn" data-copy="repair" data-i18n="repairCliBtn">${escapeHtml(i18n.zh.repairCliBtn)}</button>
        </div>
      </details>
      <details>
        <summary data-i18n="rawSummary">${escapeHtml(i18n.zh.rawSummary)}</summary>
        <pre class="cmd-box" id="cmd-install">${escapeHtml(INSTALL_CMD)}</pre>
        <pre class="cmd-box" id="cmd-repair">${escapeHtml(REPAIR_CMD)}</pre>
      </details>
    </section>

    <footer class="foot">
      <span>LocalMCP ${verBadge}</span>
      <a href="https://github.com/dlaq/local-mcp/releases/latest" target="_blank" rel="noopener noreferrer" data-i18n="releasesLabel">${escapeHtml(i18n.zh.releasesLabel)}</a>
    </footer>
  </main>

  <script>
    (function () {
      var I18N = ${i18nJson};
      var CMDS = ${cmdsJson};
      var currentLang = "zh";

      function detectLang() {
        var raw = (navigator.language || navigator.userLanguage || "zh").toLowerCase();
        if (raw.indexOf("zh") === 0) return "zh";
        if (raw.indexOf("ja") === 0) return "ja";
        return "en";
      }

      function applyLang(lang) {
        currentLang = I18N[lang] ? lang : "en";
        var dict = I18N[currentLang];
        document.title = dict.docTitle;
        document.documentElement.lang = currentLang === "zh" ? "zh-CN" : currentLang;
        var nodes = document.querySelectorAll("[data-i18n]");
        for (var i = 0; i < nodes.length; i += 1) {
          var key = nodes[i].getAttribute("data-i18n");
          if (dict[key] && !nodes[i].classList.contains("copied")) {
            nodes[i].textContent = dict[key];
          }
        }
        var btns = document.querySelectorAll(".lang-btn");
        for (var j = 0; j < btns.length; j += 1) {
          btns[j].classList.toggle("active", btns[j].getAttribute("data-lang") === currentLang);
        }
      }

      function fallbackCopy(text) {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        return ok;
      }

      function copyText(text, btn, isAi) {
        var origKey = btn.getAttribute("data-i18n") || "cliBtn";
        var finish = function () {
          var dict = I18N[currentLang] || I18N.zh;
          btn.classList.add("copied");
          btn.textContent = isAi ? dict.aiCopied : dict.cliCopied;
          clearTimeout(btn._resetTimer);
          btn._resetTimer = setTimeout(function () {
            btn.classList.remove("copied");
            var latest = I18N[currentLang] || I18N.zh;
            btn.textContent = latest[origKey] || latest.cliBtn;
          }, 3000);
        };
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(text).then(finish, function () {
            if (fallbackCopy(text)) finish();
          });
        } else if (fallbackCopy(text)) {
          finish();
        }
      }

      var langButtons = document.querySelectorAll(".lang-btn");
      for (var i = 0; i < langButtons.length; i += 1) {
        langButtons[i].addEventListener("click", function () {
          applyLang(this.getAttribute("data-lang"));
        });
      }

      var copyButtons = document.querySelectorAll(".copy-btn");
      for (var k = 0; k < copyButtons.length; k += 1) {
        copyButtons[k].addEventListener("click", function () {
          var aiKey = this.getAttribute("data-ai");
          if (aiKey) {
            var dict = I18N[currentLang] || I18N.zh;
            var prompt = aiKey === "repair" ? dict.aiRepairPrompt : dict.aiInstallPrompt;
            if (prompt) copyText(prompt, this, true);
            return;
          }
          var key = this.getAttribute("data-copy");
          if (CMDS[key]) copyText(CMDS[key], this, false);
        });
      }

      applyLang(detectLang());
    })();
  </script>
</body>
</html>
`;
}

module.exports = {
  INSTALL_CMD,
  REPAIR_CMD,
  createMacDmgBackgroundPng,
  createMacDmgInstallHelperHtml,
};
