import { randomUUID } from "node:crypto";
import { pickLocalizedNotes } from "../ui/copy.js";

const DEFAULT_UPDATE_SOURCES = [
  "https://cdn.jsdelivr.net/gh/dlaq/local-mcp@main/version.json",
  "https://raw.githubusercontent.com/dlaq/local-mcp/main/version.json",
  "https://api.github.com/repos/dlaq/local-mcp/releases/latest",
];

function parseReleaseBodyNotes(rawBody) {
  const clean = String(rawBody || "").split(/(?:###|<summary[^>]*>(?:<b>)?)\s*SHA-256/i)[0];
  const lines = clean.split(/\r?\n/);
  const notesI18n = {};
  let currentLang = "";
  const flat = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("```") || line.startsWith("|")) continue;
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(简体中文|中文)/i.test(line)) {
      currentLang = "zh";
      notesI18n.zh = notesI18n.zh || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*English\b/i.test(line)) {
      currentLang = "en";
      notesI18n.en = notesI18n.en || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(日本語|Japanese)/i.test(line)) {
      currentLang = "ja";
      notesI18n.ja = notesI18n.ja || [];
      continue;
    }
    if (/^<\/details>/i.test(line) || /^#{1,3}\s+/.test(line)) {
      currentLang = "";
      continue;
    }
    if (/^<\/?[a-z][^>]*>$/i.test(line)) continue;
    const item = line.replace(/^[-*]\s*/, "").trim();
    if (!item) continue;
    if (currentLang) {
      notesI18n[currentLang].push(item);
    } else {
      flat.push(item);
    }
  }
  const primary = notesI18n.zh?.length ? notesI18n.zh : flat.slice(0, 6);
  return { notes: primary, notesI18n };
}

export function compareSemver(a, b) {
  const pa = String(a || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) {
      return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
    }
  }
  return 0;
}

export async function checkRemoteVersion(currentVersion, { sources = DEFAULT_UPDATE_SOURCES } = {}) {
  let lastErr = "";
  for (const url of sources) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(6000),
        headers: {
          Accept: "application/json",
          "User-Agent": `LocalMCP/${currentVersion}`,
        },
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`;
        continue;
      }
      const data = await res.json();
      let latestVersion = "";
      let notes = [];
      let notesI18n = {};
      let releasePage = "https://github.com/dlaq/local-mcp/releases/latest";
      let patchUrl = "";
      let patchManifestUrl = "";

      if (data?.version) {
        latestVersion = String(data.version).replace(/^v/i, "").trim();
        if (data.notesI18n && typeof data.notesI18n === "object") {
          for (const k of ["zh", "en", "ja"]) {
            if (Array.isArray(data.notesI18n[k]) && data.notesI18n[k].length > 0) {
              notesI18n[k] = data.notesI18n[k].map(String);
            }
          }
        }
        notes = Array.isArray(data.notes) ? data.notes.map(String) : notesI18n.zh || [];
        releasePage = data.releasePage || releasePage;
        patchUrl =
          data.downloads?.patch ||
          `https://github.com/dlaq/local-mcp/releases/download/v${latestVersion}/patch-LocalMCP-${latestVersion}-app-patch.zip`;
        patchManifestUrl =
          data.downloads?.patchManifest ||
          `https://github.com/dlaq/local-mcp/releases/download/v${latestVersion}/patch-manifest.json`;
      } else if (data?.tag_name) {
        latestVersion = String(data.tag_name).replace(/^v/i, "").trim();
        const parsed = parseReleaseBodyNotes(data.body);
        notes = parsed.notes;
        notesI18n = parsed.notesI18n;
        releasePage = data.html_url || releasePage;
        const patchAsset = Array.isArray(data.assets)
          ? data.assets.find((a) => String(a?.name || "").endsWith("-app-patch.zip"))
          : null;
        patchUrl =
          String(patchAsset?.browser_download_url || "") ||
          `https://github.com/dlaq/local-mcp/releases/download/v${latestVersion}/patch-LocalMCP-${latestVersion}-app-patch.zip`;
        patchManifestUrl = `https://github.com/dlaq/local-mcp/releases/download/v${latestVersion}/patch-manifest.json`;
      }

      if (!latestVersion) continue;
      const sysLocale = process.env.UI_LANGUAGE || process.env.LC_ALL || process.env.LANG || "zh";
      const localizedNotes = pickLocalizedNotes({ notes, notesI18n }, sysLocale, sysLocale);
      return {
        ok: true,
        currentVersion,
        latestVersion,
        hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
        notes: localizedNotes.length > 0 ? localizedNotes : notes,
        notesI18n,
        releasePage,
        patchUrl,
        patchManifestUrl,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    ok: false,
    currentVersion,
    latestVersion: currentVersion,
    hasUpdate: false,
    error: `检查更新失败: ${lastErr || "网络不可达"}`,
  };
}

export async function invokeSelfUpdate(action = "check", { currentVersion, force = false, timeoutMs = 45000 } = {}) {
  if (typeof process.send === "function") {
    return await new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        process.off("message", onMessage);
        reject(new Error(`Desktop supervisor self_update timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      function onMessage(msg) {
        if (!msg || msg.type !== "mcp-supervisor-res" || msg.requestId !== requestId) return;
        clearTimeout(timer);
        process.off("message", onMessage);
        if (msg.ok === false && msg.error) {
          reject(new Error(String(msg.error)));
          return;
        }
        resolve(msg.result);
      }

      process.on("message", onMessage);
      try {
        process.send({
          type: "mcp-supervisor-req",
          requestId,
          action,
          force: Boolean(force),
        });
      } catch (err) {
        clearTimeout(timer);
        process.off("message", onMessage);
        reject(err);
      }
    });
  }

  const remote = await checkRemoteVersion(currentVersion);
  if (action === "check") {
    return {
      ...remote,
      mode: "standalone",
      liveHotSwapSupported: false,
    };
  }

  if (!remote.ok) {
    return remote;
  }
  if (!remote.hasUpdate && !force) {
    return {
      ok: true,
      updated: false,
      alreadyLatest: true,
      mode: "standalone",
      currentVersion,
      latestVersion: remote.latestVersion,
    };
  }

  return {
    ok: false,
    updated: false,
    mode: "standalone_or_legacy_supervisor",
    currentVersion,
    latestVersion: remote.latestVersion,
    releasePage: remote.releasePage,
    notes: remote.notes,
    message:
      "当前后端运行在独立命令行或旧版桌面壳下（未挂载 IPC 热切换通道）。请先升级一次桌面端至 v0.0.10+，后续即可直接通过 MCP 全自动无感自更新。",
  };
}
