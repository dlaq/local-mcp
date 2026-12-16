(() => {
  try {
    var raw = localStorage.getItem("lmcp_ui_theme");
    var mode = raw === "auto" || raw === "light" || raw === "dark" ? raw : "auto";
    var mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    var isDark = mode === "dark" || (mode === "auto" && Boolean(mq && mq.matches));
    var root = document.documentElement;
    root.classList.toggle("dark", isDark);
    root.dataset.themeMode = mode;
    root.style.colorScheme = isDark ? "dark" : "light";
    root.style.backgroundColor = isDark ? "#111110" : "#f5f4f1";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", isDark ? "#111110" : "#f5f4f1");
    }
    if (window.mcpMobile && typeof window.mcpMobile.syncTheme === "function") {
      window.mcpMobile.syncTheme(mode, isDark, isDark ? "#111110" : "#f5f4f1");
    }
    if (window.mcpMobile && typeof window.mcpMobile.getSafeInsetsJson === "function") {
      var insetsRaw = window.mcpMobile.getSafeInsetsJson();
      if (insetsRaw) {
        var ins = JSON.parse(insetsRaw);
        if (ins && typeof ins === "object") {
          if (typeof ins.top === "number") root.style.setProperty("--safe-top", ins.top + "px");
          if (typeof ins.bottom === "number") root.style.setProperty("--safe-bottom", ins.bottom + "px");
          if (typeof ins.left === "number") root.style.setProperty("--safe-left", ins.left + "px");
          if (typeof ins.right === "number") root.style.setProperty("--safe-right", ins.right + "px");
          if (typeof ins.imeBottom === "number") root.style.setProperty("--ime-bottom", ins.imeBottom + "px");
        }
      }
    }
  } catch {}
  try {
    if (typeof window === "undefined" || typeof fetch !== "function" || window.__lmcpEarlyBoot) return;
    var loc = window.location;
    if (String(loc.pathname || "").indexOf("/s/") === 0) {
      return;
    }
    if (
      window.mcpMobile ||
      window.__lmcpMobileBridge ||
      /localmcp-android/i.test(navigator.userAgent || "") ||
      loc.hostname === "appassets.androidplatform.net"
    ) {
      return;
    }
    var sp = new URLSearchParams(loc.search || "");
    var hp = loc.hash && loc.hash.charAt(0) === "#" ? new URLSearchParams(loc.hash.slice(1)) : null;
    if (
      sp.get("secret-key") ||
      sp.get("secret_key") ||
      sp.get("key") ||
      (hp && (hp.get("k") || hp.get("secret-key") || hp.get("key")))
    ) {
      return;
    }
    var viewRaw = "projects";
    try {
      viewRaw = localStorage.getItem("lmcp_ui_session_view") || "projects";
    } catch {}
    var effectiveView = viewRaw === "projects" ? "projects" : "recent";
    var bootParams = new URLSearchParams();
    bootParams.set("view", effectiveView);
    if (effectiveView === "recent") {
      bootParams.set("limit", "30");
    } else {
      bootParams.set("perProject", "5");
      bootParams.set("recentDays", "7");
      bootParams.set("ungroupedLimit", "20");
    }
    var cleanPath = String(loc.pathname || "").replace(/\/+$/, "");
    var m =
      cleanPath.match(/^\/remote\/chat\/([^/]+)\/([^/]+)\/session\/([^/]+)$/i) ||
      cleanPath.match(/^\/remote\/chat\/([^/]+)\/session\/([^/]+)$/i);
    var detailId = "";
    if (m) {
      var eng = decodeURIComponent(m.length === 4 ? m[2] : m[1]).toLowerCase();
      var sid = decodeURIComponent(m.length === 4 ? m[3] : m[2]);
      if (eng && sid) detailId = eng + ":" + sid;
    }
    var isPhone = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 639px)").matches;
    if (detailId) {
      bootParams.set("detailId", detailId);
      bootParams.set("detailLimit", "15");
    } else if (!isPhone) {
      bootParams.set("autoDetail", "1");
      bootParams.set("detailLimit", "15");
    }
    var bootUrl = "/api/ui/bootstrap?" + bootParams.toString();
    var bootCtrl = typeof AbortController === "function" ? new AbortController() : null;
    if (bootCtrl) {
      setTimeout(function () {
        try {
          bootCtrl.abort();
        } catch {}
      }, 8000);
    }
    window.__lmcpEarlyBoot = {
      url: bootUrl,
      startedAt: Date.now(),
      controller: bootCtrl,
      promise: fetch(bootUrl, {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: bootCtrl ? bootCtrl.signal : undefined,
      }),
    };
    var rightOpen = false;
    try {
      rightOpen = localStorage.getItem("lmcp_ui_right_open") === "1";
    } catch {}
    if (!isPhone && rightOpen && document.head) {
      var cur = document.currentScript;
      var assetAttr = cur && cur.getAttribute("data-lmcp-asset");
      var verMatch = assetAttr ? assetAttr.match(/[?&]v=([0-9a-f]+)/i) : null;
      var kitHref = verMatch ? "/assets/workspace-kit.js?v=" + verMatch[1] : "/assets/workspace-kit.js";
      var pre = document.createElement("link");
      pre.rel = "modulepreload";
      pre.href = kitHref;
      document.head.appendChild(pre);
    }
  } catch {}
})();
