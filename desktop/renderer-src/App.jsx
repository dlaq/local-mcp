import React, { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useMotionValue, useSpring } from "framer-motion";
import {
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  Folder,
  FolderOpen,
  Minus,
  Monitor,
  Moon,
  Package,
  Power,
  QrCode,
  Shield,
  SlidersHorizontal,
  Square,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import qqGroupQr from "./assets/qq-group-qr.webp";
import { getUiCopy, pickLocalizedNotes, resolveUiLocale } from "../../src/ui/copy.js";
import { renderQrSvg } from "../../src/ui/qr.js";

const VERNIER_TICKS = Array.from({ length: 60 }, (_, i) => i);
const AUTHOR_WECHAT = "Quiet_Phoenix";
const AUTHOR_QQ_GROUP = "801123215";
const getAuthorEmail = () => ["tongfeng5861", String.fromCharCode(64), "foxmail.com"].join("");

const api = typeof window !== "undefined" ? window.mcpDesktop : null;
const SNAP = { type: "spring", stiffness: 520, damping: 38, mass: 0.65 };

function deriveCfPrefix(settings) {
  const host = String(settings?.cfAuthHostname || "").trim().toLowerCase();
  const zone = String(settings?.cfAuthZoneName || "").trim().toLowerCase();
  if (host && zone) {
    if (host === zone) return "";
    if (host.endsWith(`.${zone}`)) {
      return host.slice(0, -(zone.length + 1));
    }
  }
  if (settings?.cfAuthPrefix !== undefined && settings?.cfAuthPrefix !== null) {
    return String(settings.cfAuthPrefix);
  }
  return settings?.defaultCfAuthPrefix || "";
}

const CF_PREFIX_MAX_LENGTH = 32;

function sanitizeCfPrefixInput(raw, maxLength = CF_PREFIX_MAX_LENGTH) {
  const limit = Math.max(1, Math.min(63, Number(maxLength) || CF_PREFIX_MAX_LENGTH));
  const normalized = String(raw ?? "")
    .trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!normalized) return "";
  return normalized.slice(0, limit).replace(/-+$/g, "");
}

function formatDuration(isoStart) {
  if (!isoStart) return "00:00";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(isoStart).getTime()) / 1000));
  const hrs = Math.floor(diffSec / 3600);
  const mins = String(Math.floor((diffSec % 3600) / 60)).padStart(2, "0");
  const secs = String(diffSec % 60).padStart(2, "0");
  return hrs > 0 ? `${String(hrs).padStart(2, "0")}:${mins}:${secs}` : `${mins}:${secs}`;
}

function formatShortTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19);
  return d.toTimeString().slice(0, 8);
}

function formatUpdateMbValue(bytes) {
  const mb = Math.max(0, Number(bytes) || 0) / (1024 * 1024);
  return mb < 1 ? mb.toFixed(2) : mb.toFixed(1);
}

function formatUpdateBadgeMb(bytes) {
  const num = Number(bytes) || 0;
  if (num <= 0) return "";
  const mb = num / (1024 * 1024);
  if (mb < 1) return `${mb.toFixed(2)} MB`;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}

function formatFreedBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAuditEntry(rec, idx = 0, logsCopy, toolNames) {
  if (!rec || typeof rec !== "object") return rec;
  if (rec.raw && String(rec.raw).trim().startsWith("{")) {
    try {
      const obj = JSON.parse(rec.raw);
      if (obj && obj.tool) {
        const isError =
          obj.ok === false ||
          obj.status === "error" ||
          (typeof obj.exitCode === "number" && obj.exitCode !== 0);
        const authText = obj.authKind
          ? obj.authKind === "secret-key"
            ? logsCopy?.authSecret || "密钥鉴权"
            : obj.authKind === "ui-session"
            ? logsCopy?.authCockpit || "远程工作台"
            : obj.authKind === "oauth"
            ? "OAuth"
            : String(obj.authKind)
          : "";
        const durationText = typeof obj.durationMs === "number" ? `${obj.durationMs}ms` : "";
        const parts = [];
        if (isError) parts.push(logsCopy?.auditFailed || "调用失败");
        if (durationText) parts.push(durationText);
        if (authText) parts.push(authText);
        const label = toolNames?.[obj.tool] || "";
        const head = label && label !== obj.tool ? `${label} [${obj.tool}]` : `[${obj.tool}]`;
        return {
          ...rec,
          id: rec.id || `${obj.time || idx}-${idx}`,
          time: obj.time || rec.time || "",
          level: isError ? "error" : "info",
          tool: obj.tool,
          message: parts.length > 0 ? `${head}  ${parts.join(" · ")}` : head,
          auditMeta: {
            label: label || obj.tool,
            tool: obj.tool,
            durationText,
            authText,
          },
        };
      }
    } catch {}
  }
  return rec;
}

function getPermDefs(platform, permsCopy) {
  const p = permsCopy || {};
  const list = [
    { key: "ALLOW_WRITES", code: "FS.WRITE", title: p.writes || "文件写入" },
    { key: "ALLOW_SHELL", code: "SH.EXEC", title: p.shell || "命令执行" },
    { key: "ALLOW_SCREENSHOT", code: "UI.SNAP", title: p.screenshot || "屏幕截图" },
    { key: "ALLOW_OPEN", code: "OS.OPEN", title: p.open || "打开应用与链接" },
    { key: "ALLOW_GUI", code: "UI.CTRL", title: p.gui || "后台桌面与键鼠控制" },
  ];
  if (platform === "darwin") {
    list.push({ key: "ALLOW_APPLESCRIPT", code: "OS.ASCR", title: p.applescript || "AppleScript 自动化" });
  }
  list.push({ key: "ALLOW_AGENTS", code: "AG.HUB", title: p.agents || "智能体调度与通知" });
  return list;
}

const TUNNEL_PROVIDER_IDS = [
  "auto",
  "tunnl_gg",
  "localhost_run",
  "cloudflare_quick",
  "cloudflare_auth",
  "frp_custom",
];

function compactHomePath(rawPath) {
  const str = String(rawPath || "");
  if (!str) return "";
  return str
    .replace(/^[A-Za-z]:\\Users\\[^\\/]+/i, "~")
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^\/home\/[^/]+/, "~");
}

function formatToolLocation(row) {
  const compactSkill = compactHomePath(row?.skillDir);
  if (row?.executable) {
    const exeBase = String(row.executable).split(/[\\/]/).pop() || row.executable;
    return compactSkill ? `${exeBase} · ${compactSkill}` : exeBase;
  }
  return compactSkill || "—";
}

function getPathBasename(rawPath) {
  const parts = String(rawPath || "")
    .split(/[\\/]/)
    .filter(Boolean);
  return parts[parts.length - 1] || "";
}

function applyOptimisticExposure(prevLibrary, targetNames, exposed) {
  if (!prevLibrary) return prevLibrary;
  const targets = new Set(
    (Array.isArray(targetNames) ? targetNames : [])
      .map((s) => String(s || "").trim().toLowerCase())
      .filter(Boolean)
  );
  if (targets.size === 0) return prevLibrary;
  const patchList = (list) =>
    Array.isArray(list)
      ? list.map((item) =>
          targets.has(String(item?.name || "").trim().toLowerCase())
            ? { ...item, exposed }
            : item
        )
      : list;
  return {
    ...prevLibrary,
    skills: patchList(prevLibrary.skills),
    directories: Array.isArray(prevLibrary.directories)
      ? prevLibrary.directories.map((dir) => ({
          ...dir,
          skills: patchList(dir.skills),
        }))
      : prevLibrary.directories,
    catalogRows: Array.isArray(prevLibrary.catalogRows)
      ? prevLibrary.catalogRows.map((row) => ({
          ...row,
          dirSkills: patchList(row.dirSkills),
        }))
      : prevLibrary.catalogRows,
  };
}

function LibraryPage({
  libCopy,
  uiLocale,
  pushToast,
  section = "agents",
  initialScope = "",
  onJumpToSkills,
  onRefreshGuidePreview,
}) {
  const [library, setLibrary] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [showMissing, setShowMissing] = useState(false);
  const [skillQuery, setSkillQuery] = useState("");
  const [selectedScope, setSelectedScope] = useState(initialScope || "");
  const [dirPickerOpen, setDirPickerOpen] = useState(false);
  const mutationSeqRef = useRef(0);

  useEffect(() => {
    if (initialScope) {
      setSelectedScope(initialScope);
    }
  }, [initialScope]);

  useEffect(() => {
    if (!api) return undefined;
    let active = true;
    api
      .invoke("discoverLocalTools")
      .then((data) => {
        if (active) setLibrary(data);
      })
      .catch((err) => {
        if (active) setError(err.message);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [uiLocale]);

  async function refresh(action, payload) {
    setBusy(true);
    setError("");
    try {
      if (action) await api.invoke(action, payload);
      setLibrary(await api.invoke("discoverLocalTools"));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleAutoInject(checked) {
    setBusy(true);
    setError("");
    try {
      const next = await api.invoke("setAutoInjectMesh", { enabled: checked });
      setLibrary(next);
      pushToast?.(checked ? libCopy.autoInjectOnToast : libCopy.autoInjectOffToast);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSkillPack(pack, checked) {
    setBusy(true);
    setError("");
    try {
      const next = await api.invoke("toggleSkillPack", { id: pack.id, enabled: checked });
      setLibrary(next);
      const tpl = checked ? libCopy.packEnabledToast : libCopy.packDisabledToast;
      pushToast?.(tpl.replace("{name}", pack.skillName));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSessionEngine(row, checked) {
    if (!row.engine) return;
    setBusy(true);
    setError("");
    try {
      const next = await api.invoke("setSessionEngineEnabled", { engine: row.engine, enabled: checked });
      setLibrary(next);
      const tpl = checked ? libCopy.sessionEnabledToast : libCopy.sessionDisabledToast;
      pushToast?.((tpl || "{name}").replace("{name}", row.label));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLockDefaultDir(targetDir, label) {
    if (!targetDir) return;
    setBusy(true);
    setError("");
    setDirPickerOpen(false);
    try {
      await api.invoke("setPrimarySkillDir", { dir: targetDir });
      const next = await api.invoke("discoverLocalTools");
      setLibrary(next);
      setSelectedScope(next?.activeDirectory?.id || "all");
      onRefreshGuidePreview?.();
      pushToast?.((libCopy.defaultDirUpdatedToast || "{name}").replace("{name}", label || targetDir));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePrimaryDir() {
    setBusy(true);
    setError("");
    try {
      const res = await api.invoke("setPrimarySkillDir", { reset: false });
      if (res?.canceled) return;
      const next = await api.invoke("discoverLocalTools");
      setLibrary(next);
      setSelectedScope(next?.activeDirectory?.id || "all");
      onRefreshGuidePreview?.();
      const nextName =
        next?.activeDirectory?.id === "custom"
          ? getPathBasename(next?.activeDirectory?.path) || next?.activeDirectory?.label
          : next?.activeDirectory?.label || next?.activeDirectory?.path || "";
      if (nextName) {
        pushToast?.((libCopy.defaultDirUpdatedToast || "{name}").replace("{name}", nextName));
      }
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleResetPrimaryDir() {
    setBusy(true);
    setError("");
    try {
      await api.invoke("setPrimarySkillDir", { reset: true });
      const next = await api.invoke("discoverLocalTools");
      setLibrary(next);
      setSelectedScope(next?.activeDirectory?.id || "all");
      onRefreshGuidePreview?.();
      const nextName = next?.activeDirectory?.label || next?.activeDirectory?.path || "";
      if (nextName) {
        pushToast?.((libCopy.defaultDirUpdatedToast || "{name}").replace("{name}", nextName));
      }
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSkillExposed(skill, exposed) {
    if (!skill?.name) return;
    const prevLibrary = library;
    const seq = ++mutationSeqRef.current;
    setError("");
    setLibrary((curr) => applyOptimisticExposure(curr, [skill.name], exposed));
    try {
      const next = await api.invoke("setSkillExposed", { name: skill.name, exposed });
      if (seq === mutationSeqRef.current) {
        setLibrary(next);
      }
      onRefreshGuidePreview?.();
      const tpl = exposed ? libCopy.skillExposedToast : libCopy.skillHiddenToast;
      pushToast?.((tpl || "{name}").replace("{name}", skill.name));
    } catch (err) {
      if (seq === mutationSeqRef.current) {
        setLibrary(prevLibrary);
      }
      setError(err.message || String(err));
    }
  }

  async function handleToggleSkillsBatch(exposed) {
    const names = filteredSkills.map((s) => s.name).filter(Boolean);
    if (names.length === 0) return;
    const prevLibrary = library;
    const seq = ++mutationSeqRef.current;
    setBusy(true);
    setError("");
    setLibrary((curr) => applyOptimisticExposure(curr, names, exposed));
    try {
      const next = await api.invoke("setSkillsExposedBatch", { names, exposed });
      if (seq === mutationSeqRef.current) {
        setLibrary(next);
      }
      onRefreshGuidePreview?.();
      const tpl = exposed ? libCopy.skillsBatchExposedToast : libCopy.skillsBatchHiddenToast;
      pushToast?.((tpl || "{n}").replace("{n}", String(names.length)));
    } catch (err) {
      if (seq === mutationSeqRef.current) {
        setLibrary(prevLibrary);
      }
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  const skillPacks = library?.skillPacks || [];
  const discoveredDirs = library?.directories || [];
  const catalogRows = library?.catalogRows || [];
  const agentRows = catalogRows.filter((r) => Boolean(r.engine));
  const installedAgentRows = agentRows.filter((r) => r.installedProgram);
  const detectedAgentRows = agentRows.filter((r) => r.status !== "missing");
  const missingAgentRows = agentRows.filter((r) => r.status === "missing");
  const visibleAgentRows =
    showMissing || detectedAgentRows.length === 0 ? agentRows : detectedAgentRows;

  const primarySkillNameSet = useMemo(() => {
    const primaryDir = (library?.directories || []).find((d) => d.id === library?.activeDirectory?.id);
    return new Set((primaryDir?.skills || []).map((s) => s.name));
  }, [library?.directories, library?.activeDirectory?.id]);

  const activeDirDisplayName = useMemo(() => {
    const ad = library?.activeDirectory;
    if (!ad) return "";
    if (ad.id === "custom") {
      return getPathBasename(ad.path) || ad.label || "";
    }
    return ad.label || "";
  }, [library?.activeDirectory]);

  const scopeRows = useMemo(
    () =>
      catalogRows.filter(
        (r) => r.status !== "missing" && (r.isPrimary || r.skillCount > 0 || Boolean(r.engine))
      ),
    [catalogRows]
  );

  const getScopeDisplayName = (row) => {
    if (!row) return "";
    if (row.id === "custom") {
      return getPathBasename(row.skillDir) || row.label;
    }
    return row.label;
  };

  const scopeTabs = useMemo(() => {
    const tabs = [
      {
        id: "all",
        label: (libCopy.allSkillsTab || "全部 ({n})").replace("{n}", String(library?.skills?.length || 0)),
        isDefault: false,
      },
    ];
    for (const row of scopeRows) {
      tabs.push({
        id: row.id,
        label: `${getScopeDisplayName(row)} (${row.skillCount})`,
        isDefault: Boolean(row.isPrimary),
      });
    }
    return tabs;
  }, [scopeRows, library?.skills?.length, libCopy.allSkillsTab]);

  useEffect(() => {
    if (!library) return;
    const defaultScope = library.activeDirectory?.id || "all";
    if (!selectedScope) {
      setSelectedScope(defaultScope);
      return;
    }
    if (selectedScope !== "all" && !scopeTabs.some((t) => t.id === selectedScope)) {
      setSelectedScope(defaultScope);
    }
  }, [library, selectedScope, scopeTabs]);

  const activeScopeRow = useMemo(
    () =>
      selectedScope && selectedScope !== "all"
        ? catalogRows.find((r) => r.id === selectedScope) || null
        : null,
    [catalogRows, selectedScope]
  );

  const statusTextMap = {
    primary: libCopy.statusPrimary,
    running: libCopy.statusRunning,
    ready: libCopy.statusReady,
    session: libCopy.statusSession,
    linked: libCopy.onlyLinkedTag || libCopy.statusLinked,
    detected: libCopy.onlyLinkedTag || libCopy.statusDetected,
    missing: libCopy.statusMissing,
  };

  const filteredSkills = useMemo(() => {
    const base = activeScopeRow ? activeScopeRow.dirSkills || [] : library?.skills || [];
    const kw = skillQuery.trim().toLowerCase();
    if (!kw) return base;
    return base.filter(
      (s) =>
        String(s.name || "").toLowerCase().includes(kw) ||
        String(s.description || "").toLowerCase().includes(kw)
    );
  }, [activeScopeRow, library?.skills, skillQuery]);

  const exposedCount = useMemo(
    () => filteredSkills.filter((s) => s.exposed !== false).length,
    [filteredSkills]
  );

  const isAgentsPage = section === "agents";
  const isSkillsPage = section === "skills";

  return (
    <motion.section
      key={section}
      className="flex h-full flex-col gap-4 overflow-y-auto p-6"
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.14 }}
      aria-busy={busy}
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border pb-2.5">
        <div className="flex items-baseline gap-2.5">
          <span className="font-mono text-[13px] text-muted-foreground">
            {isAgentsPage ? "[ 04 // AGENTS ]" : "[ 05 // SKILLS ]"}
          </span>
          <h2 className="text-[16px] font-semibold">
            {isAgentsPage ? libCopy.agentsHeading : libCopy.skillsPageHeading || libCopy.skillsHeading}
          </h2>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => refresh()}>
          {libCopy.rescanBtn}
        </Button>
      </div>

      {error && (
        <p role="alert" className="text-[13.5px] text-destructive">
          {error}
        </p>
      )}

      {isAgentsPage && (
        <section className="flex shrink-0 flex-col gap-2">
          <div className="flex items-baseline gap-2.5">
            <span className="font-mono text-[13px] text-muted-foreground">
              [ AGENTS // {installedAgentRows.length} ]
            </span>
            <h3 className="text-[14.5px] font-semibold text-foreground">
              {(libCopy.installedAgentsHeading || "本机智能体（已安装 {n} 个）").replace(
                "{n}",
                String(installedAgentRows.length)
              )}
            </h3>
          </div>
          <div className="hg-panel shrink-0 overflow-hidden rounded-[3px]">
            <div className="hg-hatch grid grid-cols-[152px_88px_minmax(0,1fr)_52px_118px_68px] items-center gap-2.5 border-b border-border px-4 py-2 font-mono text-[13px] text-muted-foreground">
              <span>{libCopy.colName}</span>
              <span>{libCopy.colProgram || "程序"}</span>
              <span>{libCopy.colSkillDir || libCopy.colLocation}</span>
              <span className="text-right">{libCopy.openDirBtn}</span>
              <span className="text-right">{libCopy.colSkillStatus}</span>
              <span className="text-right">{libCopy.colSessionAccess || "接入会话"}</span>
            </div>
            <div className="divide-y divide-border">
              {visibleAgentRows.map((row) => {
                const exeName = row.executable
                  ? String(row.executable).split(/[\\/]/).pop() || row.executable
                  : "—";
                const compactDir = compactHomePath(row.skillDir) || "—";
                const countText = libCopy.skillUnit.replace("{n}", String(row.skillCount));
                const statusText = statusTextMap[row.status] || libCopy.statusDetected;
                const isRunning = row.status === "running";
                const isMissing = row.status === "missing";
                return (
                  <div
                    key={row.id}
                    onClick={() => onJumpToSkills?.(row.id)}
                    className="grid min-h-11 cursor-pointer grid-cols-[152px_88px_minmax(0,1fr)_52px_118px_68px] items-center gap-2.5 px-4 py-2 text-[14px] transition-colors hover:bg-muted/30"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`truncate font-medium ${
                          isMissing ? "text-muted-foreground" : "text-foreground"
                        }`}
                      >
                        {row.label}
                      </span>
                      {row.isPrimary ? (
                        <span className="shrink-0 rounded-[2px] border border-[#e0ac42]/60 bg-[#e0ac42]/10 px-1.5 py-0.5 font-mono text-[13px] text-[#b8821e] dark:border-[#dfb053]/50 dark:bg-[#dfb053]/12 dark:text-[#dfb053]">
                          {libCopy.badgePrimary}
                        </span>
                      ) : row.installedProgram && row.hasMesh ? (
                        <span className="shrink-0 rounded-[2px] border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[13px] text-muted-foreground">
                          {libCopy.badgeMesh}
                        </span>
                      ) : null}
                    </div>

                    <span
                      className={`truncate font-mono text-[13px] ${
                        row.executable ? "text-foreground" : "text-muted-foreground"
                      }`}
                      title={row.executable || ""}
                    >
                      {exeName}
                    </span>

                    <span
                      className="min-w-0 truncate font-mono text-[13px] text-muted-foreground select-text"
                      title={row.skillDir || ""}
                    >
                      {compactDir}
                    </span>

                    <div
                      className="flex justify-end"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {row.openTargetPath ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => api.invoke("openPath", { path: row.openTargetPath })}
                        >
                          {libCopy.openDirBtn}
                        </Button>
                      ) : (
                        <span className="font-mono text-[13px] text-muted-foreground">—</span>
                      )}
                    </div>

                    <span
                      className={`shrink-0 text-right font-mono text-[13.5px] tabular-nums ${
                        isRunning
                          ? "font-semibold text-[#b8821e] dark:text-[#dfb053]"
                          : !row.installedProgram
                          ? "text-muted-foreground"
                          : "text-foreground"
                      }`}
                    >
                      {countText} / {statusText}
                    </span>

                    <div
                      className="flex justify-end"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Switch
                        checked={Boolean(row.sessionEnabled)}
                        disabled={busy || !row.engine}
                        onCheckedChange={(checked) => handleToggleSessionEngine(row, checked)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            {missingAgentRows.length > 0 && detectedAgentRows.length > 0 && (
              <button
                type="button"
                className="flex w-full cursor-pointer items-center justify-center gap-1.5 border-t border-border bg-muted/20 py-2 font-mono text-[13px] text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
                onClick={() => setShowMissing((v) => !v)}
              >
                <span>
                  {showMissing
                    ? libCopy.hideMissingBtn
                    : libCopy.showMissingBtn.replace("{n}", String(missingAgentRows.length))}
                </span>
                <ChevronDown
                  size={14}
                  strokeWidth={1.8}
                  className={`transition-transform ${showMissing ? "rotate-180" : ""}`}
                />
              </button>
            )}
          </div>
        </section>
      )}

      {isSkillsPage && (
        <>
          <div className="hg-panel flex shrink-0 flex-col divide-y divide-border rounded-[3px] px-4">
            <div className="flex min-h-11 items-center justify-between gap-3 py-2">
              <span className="text-[14px] text-foreground">{libCopy.autoInjectLabel}</span>
              <Switch
                checked={Boolean(library?.autoInjectMesh ?? true)}
                disabled={busy || !library}
                onCheckedChange={handleToggleAutoInject}
              />
            </div>
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="shrink-0 text-[14px] font-medium text-foreground">
                  {libCopy.skillsHeading}
                </span>
                <span className="shrink-0 rounded-[2px] border border-[#e0ac42]/60 bg-[#e0ac42]/10 px-1.5 py-0.5 font-mono text-[13px] text-[#b8821e] dark:border-[#dfb053]/50 dark:bg-[#dfb053]/12 dark:text-[#dfb053]">
                  {(libCopy.defaultSourceBadge || "默认 · {name}").replace(
                    "{name}",
                    activeDirDisplayName || "—"
                  )}
                </span>
                <span
                  className="min-w-0 truncate font-mono text-[13.5px] text-muted-foreground select-text"
                  title={library?.activeDirectory?.path || ""}
                >
                  {library?.activeDirectory?.path || ""}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 min-w-8 gap-1.5 px-2.5"
                  disabled={busy || !library?.activeDirectory?.path}
                  title={library?.activeDirectory?.path || ""}
                  aria-label={libCopy.openDirBtn}
                  onClick={() => api.invoke("openPath", { path: library.activeDirectory.path })}
                >
                  <FolderOpen size={14} strokeWidth={1.8} />
                  <span>{libCopy.openDirBtn}</span>
                </Button>
                {discoveredDirs.length > 0 && (
                  <Popover open={dirPickerOpen} onOpenChange={setDirPickerOpen}>
                    <PopoverTrigger asChild>
                      <Button size="sm" variant="outline" disabled={busy} className="gap-1 font-mono">
                        <span>
                          {(libCopy.foundDirsBtn || "已发现 {n} 个").replace(
                            "{n}",
                            String(discoveredDirs.length)
                          )}
                        </span>
                        <ChevronDown size={13} strokeWidth={1.8} />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-96 p-1.5">
                      <div className="max-h-72 divide-y divide-border overflow-y-auto">
                        {discoveredDirs.map((dirItem) => {
                          const isCurrent = dirItem.id === library?.activeDirectory?.id;
                          const dirTitle =
                            dirItem.id === "custom"
                              ? getPathBasename(dirItem.path) || dirItem.label
                              : dirItem.label;
                          return (
                            <button
                              key={dirItem.id}
                              type="button"
                              onClick={() => handleLockDefaultDir(dirItem.path, dirTitle)}
                              className="flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-[2px] px-2.5 py-2 text-left text-[13.5px] transition-colors hover:bg-muted/50"
                            >
                              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <div className="flex items-center gap-2">
                                  <span className="font-medium text-foreground">{dirTitle}</span>
                                  <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                                    {libCopy.skillUnit.replace("{n}", String(dirItem.skillCount || 0))}
                                  </span>
                                </div>
                                <span className="truncate font-mono text-[13px] text-muted-foreground">
                                  {compactHomePath(dirItem.path)}
                                </span>
                              </div>
                              {isCurrent && (
                                <Check
                                  size={15}
                                  strokeWidth={2.2}
                                  className="shrink-0 text-[#b8821e] dark:text-[#dfb053]"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </PopoverContent>
                  </Popover>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={handleChangePrimaryDir}
                >
                  {libCopy.changeDirBtn}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={handleResetPrimaryDir}
                >
                  {libCopy.resetDirBtn}
                </Button>
              </div>
            </div>
          </div>

          {skillPacks.length > 0 && (
            <section className="flex shrink-0 flex-col gap-2">
              <div className="flex items-baseline gap-2.5">
                <span className="font-mono text-[13px] text-muted-foreground">
                  [ PACKS // {skillPacks.length} ]
                </span>
                <h3 className="text-[14.5px] font-semibold text-foreground">
                  {libCopy.packsHeading}
                </h3>
              </div>
              <div className="hg-panel divide-y divide-border rounded-[3px] px-4">
                {skillPacks.map((pack) => (
                  <div
                    key={pack.id}
                    className="flex min-h-12 items-center justify-between gap-4 py-2.5"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14px] font-medium text-foreground">
                          {pack.title}
                        </span>
                        <span className="rounded-[2px] border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[13px] text-muted-foreground">
                          {pack.skillName}
                        </span>
                        {pack.platformBadge && (
                          <span className="rounded-[2px] border border-[#e0ac42]/50 bg-[#e0ac42]/10 px-1.5 py-0.5 font-mono text-[13px] text-[#b8821e] dark:border-[#dfb053]/45 dark:bg-[#dfb053]/12 dark:text-[#dfb053]">
                            {pack.platformBadge}
                          </span>
                        )}
                      </div>
                      <span className="truncate text-[13px] text-muted-foreground" title={pack.summary}>
                        {pack.summary}
                      </span>
                    </div>
                    <Switch
                      checked={Boolean(pack.installed)}
                      disabled={busy}
                      onCheckedChange={(checked) => handleToggleSkillPack(pack, checked)}
                    />
                  </div>
                ))}
              </div>
            </section>
          )}

          {library && (
            <section className="flex shrink-0 flex-col gap-2.5 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2.5">
                <div className="flex flex-wrap items-baseline gap-2.5">
                  <span className="font-mono text-[13px] text-muted-foreground">
                    [ INDEX // {filteredSkills.length} ]
                  </span>
                  <h2 className="text-[16px] font-semibold">
                    {activeScopeRow
                      ? `${getScopeDisplayName(activeScopeRow)}（${filteredSkills.length}）`
                      : libCopy.indexHeading.replace("{n}", String(library.skills.length))}
                  </h2>
                  <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                    {(libCopy.exposedCountMeta || "已暴露 {x} / {y}")
                      .replace("{x}", String(exposedCount))
                      .replace("{y}", String(filteredSkills.length))}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || filteredSkills.length === 0 || exposedCount === filteredSkills.length}
                    onClick={() => handleToggleSkillsBatch(true)}
                  >
                    {libCopy.exposeAllBtn || "全开"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || filteredSkills.length === 0 || exposedCount === 0}
                    onClick={() => handleToggleSkillsBatch(false)}
                  >
                    {libCopy.hideAllBtn || "全关"}
                  </Button>
                  <Input
                    type="text"
                    className="h-8 w-48 text-[13.5px]"
                    placeholder={libCopy.searchSkillsPlaceholder}
                    value={skillQuery}
                    onChange={(e) => setSkillQuery(e.target.value)}
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {scopeTabs.map((tab) => {
                  const active = selectedScope === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setSelectedScope(tab.id)}
                      className={`inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-[2px] border px-2.5 py-1 font-mono text-[13px] transition-colors ${
                        active
                          ? "border-[#e0ac42] bg-[#e0ac42]/15 font-semibold text-[#b8821e] dark:border-[#dfb053] dark:bg-[#dfb053]/15 dark:text-[#dfb053]"
                          : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40 hover:text-foreground"
                      }`}
                    >
                      {tab.isDefault && (
                        <span className="size-1.5 shrink-0 rounded-full bg-[#e0ac42] dark:bg-[#dfb053]" />
                      )}
                      <span>{tab.label}</span>
                      {tab.isDefault && (
                        <span className="text-[13px] opacity-85">
                          · {libCopy.defaultTag || "默认"}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              <div className="hg-panel divide-y divide-border rounded-[3px] px-4">
                {filteredSkills.map((skill) => {
                  const isShared = activeScopeRow && primarySkillNameSet.has(skill.name);
                  const isExposed = skill.exposed !== false;
                  const openTarget = skill.dirPath || skill.path || "";
                  return (
                    <div
                      key={skill.name}
                      className="flex min-h-11 items-center justify-between gap-3 py-2 text-[14px]"
                    >
                      <div className="flex w-[220px] min-w-0 shrink-0 items-center gap-2">
                        <span
                          className={`min-w-0 truncate font-mono text-[13.5px] font-medium ${
                            isExposed ? "text-foreground" : "text-muted-foreground/70"
                          }`}
                          title={skill.name}
                        >
                          {skill.name}
                        </span>
                        {activeScopeRow && (
                          <span className="shrink-0 rounded-[2px] border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[13px] text-muted-foreground">
                            {isShared
                              ? libCopy.skillSourceShared || "主目录"
                              : libCopy.skillSourceLocal || "独立"}
                          </span>
                        )}
                      </div>
                      <span
                        className={`min-w-0 max-w-[460px] flex-1 truncate text-[13.5px] ${
                          isExposed ? "text-muted-foreground" : "text-muted-foreground/60"
                        }`}
                        title={skill.description || ""}
                      >
                        {skill.description || "—"}
                      </span>
                      <div className="flex shrink-0 items-center justify-end gap-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 shrink-0 text-muted-foreground hover:text-foreground"
                          disabled={!openTarget}
                          title={openTarget}
                          aria-label={libCopy.openSkillDirAria || libCopy.openDirBtn}
                          onClick={() =>
                            api.invoke(
                              "openPath",
                              skill.dirPath
                                ? { path: skill.dirPath }
                                : { path: skill.path, reveal: true }
                            )
                          }
                        >
                          <FolderOpen size={15} strokeWidth={1.8} />
                        </Button>
                        <Switch
                          className="before:absolute before:inset-x-0 before:-inset-y-1.5 before:content-['']"
                          checked={isExposed}
                          disabled={busy}
                          aria-label={skill.name}
                          onCheckedChange={(checked) => handleToggleSkillExposed(skill, checked)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}
    </motion.section>
  );
}

export default function App() {
  const [state, setState] = useState(null);
  const [view, setView] = useState("connect");
  const [skillScopeJump, setSkillScopeJump] = useState("");
  const [isDark, setIsDark] = useState(false);
  const [clockText, setClockText] = useState("00:00");
  const [guideText, setGuideText] = useState("");
  const [guidePreview, setGuidePreview] = useState({ instructions: "", length: 0 });
  const [guidePreviewOpen, setGuidePreviewOpen] = useState(false);
  const [deviceNameDraft, setDeviceNameDraft] = useState("");
  const [cfHostDraft, setCfHostDraft] = useState("");
  const [cfPrefixDraft, setCfPrefixDraft] = useState("");
  const [secretDraft, setSecretDraft] = useState("");
  const [frpTesting, setFrpTesting] = useState(false);
  const [frpDraft, setFrpDraft] = useState({
    frpServerAddr: "",
    frpServerPort: "7000",
    frpAuthToken: "",
    frpProxyType: "http",
    frpRemotePort: "",
    frpCustomDomain: "",
    frpSubdomain: "",
    frpPublicUrl: "",
  });
  const [showFrpToken, setShowFrpToken] = useState(false);
  const [cfAuthorizing, setCfAuthorizing] = useState(false);
  const [copiedFlag, setCopiedFlag] = useState(false);
  const [copiedUiFlag, setCopiedUiFlag] = useState(false);
  const [showUrlSecret, setShowUrlSecret] = useState(false);
  const [showKeyInput, setShowKeyInput] = useState(false);
  const [providerOpen, setProviderOpen] = useState(false);
  const [manualCommunityOpen, setManualCommunityOpen] = useState(false);
  const [remoteQrOpen, setRemoteQrOpen] = useState(false);
  const [agentsOnly, setAgentsOnly] = useState(false);

  const [cleaningCache, setCleaningCache] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [resetClearGuide, setResetClearGuide] = useState(false);
  const [resettingFactory, setResettingFactory] = useState(false);
  const [uninstallConfirmOpen, setUninstallConfirmOpen] = useState(false);
  const [uninstallPurgeAll, setUninstallPurgeAll] = useState(false);
  const [uninstallingApp, setUninstallingApp] = useState(false);

  const [logSource, setLogSource] = useState("audit");
  const [logRecords, setLogRecords] = useState([]);
  const [logKeyword, setLogKeyword] = useState("");
  const [followTail, setFollowTail] = useState(true);
  const logBodyRef = useRef(null);

  const [toasts, setToasts] = useState([]);
  const lastPhaseRef = useRef("idle");
  const stageRef = useRef(null);
  const panelRef = useRef(null);
  const coreFrameRef = useRef(null);
  const coordRef = useRef(null);
  const lastAngleRef = useRef(-45);

  const coreXRaw = useMotionValue(0);
  const coreYRaw = useMotionValue(0);
  const coreRotXRaw = useMotionValue(0);
  const coreRotYRaw = useMotionValue(0);
  const gimbalAngleRaw = useMotionValue(-45);
  const coreSpring = { stiffness: 320, damping: 28, mass: 0.55 };
  const coreX = useSpring(coreXRaw, coreSpring);
  const coreY = useSpring(coreYRaw, coreSpring);
  const coreRotX = useSpring(coreRotXRaw, coreSpring);
  const coreRotY = useSpring(coreRotYRaw, coreSpring);
  const gimbalAngle = useSpring(gimbalAngleRaw, { stiffness: 170, damping: 24, mass: 0.8 });

  const rippleCanvasRef = useRef(null);
  const signalPulsesRef = useRef([]);
  const lastSignalKickRef = useRef(0);
  const [recentSignal, setRecentSignal] = useState(null);
  const recentSignalTimerRef = useRef(null);

  useEffect(() => {
    if (view !== "connect") return undefined;
    const canvas = rippleCanvasRef.current;
    const stageEl = stageRef.current;
    const coreEl = coreFrameRef.current;
    if (!canvas || !stageEl || !coreEl) return undefined;

    const isActive = state?.phase === "connected" || state?.phase === "connecting";
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return undefined;

    if (!isActive || reducedMotion) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return undefined;
    }

    let width = 0;
    let height = 0;
    let cx = 0;
    let cy = 0;
    let maxR = 960;
    const startR = 96;

    const syncGeometry = () => {
      const canvasRect = canvas.getBoundingClientRect();
      const cRect = coreEl.getBoundingClientRect();
      if (!canvasRect.width || !canvasRect.height || !cRect.width) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.ceil(canvasRect.width);
      height = Math.ceil(canvasRect.height);
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cx = cRect.left + cRect.width / 2 - canvasRect.left;
      cy = cRect.top + cRect.height / 2 - canvasRect.top;
      const maxDx = Math.max(cx, width - cx);
      const maxDy = Math.max(cy, height - cy);
      maxR = Math.max(460, Math.ceil(Math.hypot(maxDx, maxDy)) + 32);
    };

    syncGeometry();
    const settleTimer = setTimeout(syncGeometry, 200);
    const ro = new ResizeObserver(syncGeometry);
    ro.observe(canvas);
    ro.observe(coreEl);
    window.addEventListener("resize", syncGeometry);

    const isConnecting = state?.phase === "connecting";
    const periodMs = isConnecting ? 2200 : 6000;
    const waveCount = isConnecting ? 2 : 3;
    const beatMs = periodMs / waveCount; // 2000ms per connected pulse beat
    const dipEnd = 0.13; // 260ms soft press-down accumulation
    const settleEnd = 0.56; // 860ms underdamped spring rebound & settle
    const burstDurationMs = 1500;
    const startTime = performance.now();
    let rafId = 0;

    const discEl = coreEl.querySelector(".hg-core-disc");

    // Gentle water ease-out curve
    const easeWater = (t) => 1 - Math.pow(1 - t, 2.35);

    const drawRing = (r, lineWidth, rgba) => {
      if (r <= 1 || lineWidth <= 0.15) return;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.lineWidth = lineWidth;
      ctx.strokeStyle = rgba;
      ctx.stroke();
    };

    const resetDiscStyle = () => {
      if (!discEl) return;
      discEl.style.removeProperty("scale");
      discEl.style.removeProperty("--hg-dip");
    };

    const render = (now) => {
      if (document.hidden) {
        rafId = requestAnimationFrame(render);
        return;
      }
      ctx.clearRect(0, 0, width, height);
      const elapsed = now - startTime;
      const rgb = isDark ? "238, 198, 114" : "186, 134, 34";
      const glowRgb = isDark ? "223, 176, 83" : "218, 162, 52";
      const span = (isConnecting ? maxR * 0.42 : maxR) - startR;

      // Connecting: inward converging rings gathering toward the dial core
      if (isConnecting) {
        resetDiscStyle();
        const gatherSpan = 148;
        for (let i = 0; i < 2; i += 1) {
          const phase = ((elapsed + (i * periodMs) / 2) % periodMs) / periodMs;
          const p = easeWater(phase);
          const r = startR + gatherSpan * (1 - p);
          const alpha = Math.sin(phase * Math.PI) * 0.72;
          const w = 1.1 + p * 1.4;
          drawRing(r, w * 2.8, `rgba(${glowRgb}, ${(alpha * 0.14).toFixed(4)})`);
          drawRing(r, w, `rgba(${rgb}, ${(alpha * (isDark ? 0.62 : 0.56)).toFixed(4)})`);
        }
      } else {
        // Connected: physics-synced core disc dip + underdamped spring rebound
        if (discEl) {
          const beatPhase = (elapsed % beatMs) / beatMs;
          let dipAmount = 0; // 1 = max press down, negative = slight spring overshoot
          if (beatPhase < dipEnd) {
            const u = beatPhase / dipEnd;
            // Soft weighted press-in (easeInOutSine)
            dipAmount = 0.5 - 0.5 * Math.cos(Math.PI * u);
          } else if (beatPhase < settleEnd) {
            const u = (beatPhase - dipEnd) / (settleEnd - dipEnd);
            // Underdamped spring: crisp rebound with gentle overshoot & micro-settle
            dipAmount = Math.exp(-5.8 * u) * Math.cos(13.2 * u);
          }

          // Overlay crisp tactile spring kick when a real MCP tool call arrives
          const kickAge = now - lastSignalKickRef.current;
          if (kickAge >= 0 && kickAge < 760) {
            const kt = kickAge / 760;
            let kickDip = 0;
            if (kt < 0.16) {
              kickDip = 0.5 - 0.5 * Math.cos(Math.PI * (kt / 0.16));
            } else {
              const ku = (kt - 0.16) / 0.84;
              kickDip = Math.exp(-6.2 * ku) * Math.cos(14.0 * ku);
            }
            if (Math.abs(kickDip * 1.15) > Math.abs(dipAmount)) {
              dipAmount = kickDip * 1.15;
            }
          }

          const scaleVal = 1 - dipAmount * 0.032; // dips to 0.968, overshoots to ~1.011
          const ringBoost = Math.max(0, dipAmount);
          discEl.style.scale = scaleVal.toFixed(4);
          discEl.style.setProperty("--hg-dip", ringBoost.toFixed(3));
        }

        // Connected: ambient outward full-screen water ripples released at exact rebound moment (dipEnd)
        const releaseShiftMs = dipEnd * beatMs;
        for (let i = 0; i < waveCount; i += 1) {
          const shifted = elapsed - releaseShiftMs + i * beatMs;
          if (shifted < 0) continue;
          const phase = (shifted % periodMs) / periodMs;
          const p = easeWater(phase);
          const r = startR + span * p;

          const fadeIn = Math.min(1, phase / 0.07);
          const fadeOut = Math.pow(1 - phase, 1.35);
          const alpha = fadeIn * fadeOut;

          const coreW = 2.6 * (1 - p * 0.78);
          const haloW = coreW * 3.4;

          drawRing(r, haloW, `rgba(${glowRgb}, ${(alpha * (isDark ? 0.11 : 0.1)).toFixed(4)})`);
          drawRing(r, coreW, `rgba(${rgb}, ${(alpha * (isDark ? 0.56 : 0.52)).toFixed(4)})`);

          if (r > startR + 22) {
            const echoR = r - 18 - p * 18;
            const echoW = Math.max(0.35, coreW * 0.45);
            drawRing(echoR, echoW, `rgba(${rgb}, ${(alpha * 0.28).toFixed(4)})`);
          }
        }

        // Real MCP tool-call signal pulses (distinct hue + crisp full-screen sweep)
        const activeSignals = signalPulsesRef.current;
        if (activeSignals.length > 0) {
          const sigDurMs = 2100;
          let writeIdx = 0;
          for (let i = 0; i < activeSignals.length; i += 1) {
            const sig = activeSignals[i];
            const age = now - sig.bornAt;
            if (age < 0 || age >= sigDurMs) continue;
            activeSignals[writeIdx++] = sig;
            const st = age / sigDurMs;
            const sp = easeWater(st);
            const sr = startR + (maxR - startR) * sp;
            const sFadeIn = Math.min(1, st / 0.06);
            const sFadeOut = Math.pow(1 - st, 1.25);
            const sAlpha = sFadeIn * sFadeOut;
            const sCoreW = 3.4 * (1 - sp * 0.76);
            const sRgb =
              sig.kind === "error"
                ? isDark
                  ? "248, 113, 113"
                  : "212, 62, 54"
                : sig.kind === "agent"
                ? isDark
                  ? "167, 139, 250"
                  : "109, 74, 255"
                : sig.kind === "write"
                ? isDark
                  ? "251, 166, 72"
                  : "216, 112, 18"
                : isDark
                ? "94, 234, 212"
                : "16, 148, 136";
            drawRing(sr, sCoreW * 3.6, `rgba(${sRgb}, ${(sAlpha * 0.18).toFixed(4)})`);
            drawRing(sr, sCoreW, `rgba(${sRgb}, ${(sAlpha * 0.82).toFixed(4)})`);
            if (sr > startR + 26) {
              drawRing(sr - 20 - sp * 16, Math.max(0.45, sCoreW * 0.48), `rgba(${sRgb}, ${(sAlpha * 0.42).toFixed(4)})`);
            }
          }
          activeSignals.length = writeIdx;
        }

        // Single crisp ignition ripple synced with the first rebound
        const burstElapsed = elapsed - releaseShiftMs;
        if (burstElapsed >= 0 && burstElapsed < burstDurationMs) {
          const bt = burstElapsed / burstDurationMs;
          const bp = easeWater(bt);
          const br = startR + (maxR - startR) * bp;
          const bAlpha = Math.pow(1 - bt, 1.45);
          const bW = 3.6 * (1 - bp * 0.8);
          drawRing(br, bW * 3.2, `rgba(${glowRgb}, ${(bAlpha * 0.14).toFixed(4)})`);
          drawRing(br, bW, `rgba(${rgb}, ${(bAlpha * 0.68).toFixed(4)})`);
        }
      }

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(settleTimer);
      ro.disconnect();
      window.removeEventListener("resize", syncGeometry);
      resetDiscStyle();
    };
  }, [view, state?.phase, isDark]);

  const handleStageMouseMove = (e) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = Math.round(e.clientX - rect.left);
    const y = Math.round(e.clientY - rect.top);
    el.style.setProperty("--sx", `${x}px`);
    el.style.setProperty("--sy", `${y}px`);
    if (coordRef.current) {
      coordRef.current.textContent = `X:${String(x).padStart(3, "0")} Y:${String(y).padStart(3, "0")} // MCP.LOCAL`;
    }
    const coreEl = coreFrameRef.current;
    if (coreEl) {
      const cRect = coreEl.getBoundingClientRect();
      const cx = cRect.left + cRect.width / 2;
      const cy = cRect.top + cRect.height / 2;
      const deg = (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI + 90;
      const delta = ((deg - lastAngleRef.current + 540) % 360) - 180;
      const nextAngle = lastAngleRef.current + delta;
      lastAngleRef.current = nextAngle;
      gimbalAngleRaw.set(nextAngle);
    }
  };

  const handlePanelMouseMove = (e) => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    el.style.setProperty("--px", `${e.clientX - rect.left}px`);
    el.style.setProperty("--py", `${e.clientY - rect.top}px`);
  };

  const handleCoreMouseMove = (e) => {
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const rx = e.clientX - rect.left;
    const ry = e.clientY - rect.top;
    el.style.setProperty("--mx", `${rx}px`);
    el.style.setProperty("--my", `${ry}px`);
    const nx = (rx / rect.width - 0.5) * 2;
    const ny = (ry / rect.height - 0.5) * 2;
    coreXRaw.set(nx * 4.5);
    coreYRaw.set(ny * 4.5);
    coreRotXRaw.set(-ny * 6);
    coreRotYRaw.set(nx * 6);
  };

  const handleCoreMouseLeave = () => {
    coreXRaw.set(0);
    coreYRaw.set(0);
    coreRotXRaw.set(0);
    coreRotYRaw.set(0);
  };

  const pushToast = (message, isError = false) => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, message, isError }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 2200);
  };

  const langPref = state?.settings?.language || "auto";
  const resolvedLang = useMemo(() => resolveUiLocale(langPref), [langPref]);
  const UI_COPY = useMemo(() => getUiCopy(langPref), [langPref]);
  const dCopy = UI_COPY.desktop;

  useEffect(() => {
    document.documentElement.lang = resolvedLang === "zh" ? "zh-CN" : resolvedLang;
  }, [resolvedLang]);

  useEffect(() => {
    if (!api) return undefined;
    let mounted = true;
    api
      .invoke("getState")
      .then((initState) => {
        if (!mounted || !initState) return;
        setState(initState);
        lastPhaseRef.current = initState.phase;
        setDeviceNameDraft(initState.settings?.deviceName || "");
        setCfHostDraft(initState.settings?.cfAuthHostname || "");
        setCfPrefixDraft(deriveCfPrefix(initState.settings));
        setSecretDraft(initState.settings?.customSecretKey || "");
        setFrpDraft({
          frpServerAddr: initState.settings?.frpServerAddr || "",
          frpServerPort: String(initState.settings?.frpServerPort || 7000),
          frpAuthToken: initState.settings?.frpAuthToken || "",
          frpProxyType: initState.settings?.frpProxyType || "http",
          frpRemotePort: initState.settings?.frpRemotePort || "",
          frpCustomDomain: initState.settings?.frpCustomDomain || "",
          frpSubdomain: initState.settings?.frpSubdomain || "",
          frpPublicUrl: initState.settings?.frpPublicUrl || "",
        });
      })
      .catch(() => {});

    api
      .invoke("getGuide")
      .then((guideResp) => {
        if (!mounted || !guideResp) return;
        setGuideText(guideResp.content || "");
        if (guideResp.preview) {
          setGuidePreview(guideResp.preview);
        }
      })
      .catch(() => {});

    const offState = api.onState((next) => {
      const becameConnected =
        lastPhaseRef.current !== "connected" && next.phase === "connected";
      lastPhaseRef.current = next.phase;
      setState(next);
      if (next.phase !== "connected") setRemoteQrOpen(false);
      if (becameConnected) {
        const nextCopy = getUiCopy(next?.settings?.language || "auto");
        api
          .invoke("copyConnectorUrl")
          .then(() => pushToast(nextCopy.desktop.connect.autoCopiedToast))
          .catch(() => {});
      }
    });

    return () => {
      mounted = false;
      offState?.();
    };
  }, []);

  useEffect(() => {
    if (!api) return undefined;
    const offAudit = api.onAuditEvent((entry) => {
      if (view === "logs" && logSource === "audit") {
        void loadLogs("audit");
      }
      const toolName = String(entry?.tool || entry?.name || "mcp").trim();
      const isErr =
        entry?.ok === false ||
        entry?.status === "error" ||
        (typeof entry?.exitCode === "number" && entry.exitCode !== 0);
      const isAgent = /^(?:agent_|ui_session_)/.test(toolName);
      const isWrite =
        /^(?:write_file|edit_file|apply_patch|run_shell|run_command|run_powershell|run_applescript|desktop_act|move_mouse|mouse_click|press_keys|type_text|gui_|open_target|open_|transfer_file|expose_port|self_update)/.test(
          toolName
        );
      const kind = isErr ? "error" : isAgent ? "agent" : isWrite ? "write" : "read";
      const now = performance.now();
      if (now - lastSignalKickRef.current >= 260) {
        lastSignalKickRef.current = now;
        const list = signalPulsesRef.current;
        list.push({ bornAt: now + 110, kind });
        if (list.length > 4) list.shift();
      }
      setRecentSignal({ tool: toolName, kind, id: Date.now() });
      if (recentSignalTimerRef.current) clearTimeout(recentSignalTimerRef.current);
      recentSignalTimerRef.current = setTimeout(() => {
        setRecentSignal(null);
      }, 2800);
    });

    const offLog = api.onLogLine((entry) => {
      if (view === "logs" && entry.source === logSource) {
        setLogRecords((prev) => [
          ...prev.slice(-399),
          {
            id: `${Date.now()}-${Math.random()}`,
            time: new Date().toISOString(),
            level: /\b(ERR|ERROR|FTL)\b/i.test(entry.line) ? "error" : "info",
            message: entry.line,
            raw: entry.line,
          },
        ]);
      }
    });

    return () => {
      offAudit?.();
      offLog?.();
    };
  }, [view, logSource]);

  useEffect(() => {
    const mode = state?.settings?.theme || "auto";
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      const dark = mode === "dark" || (mode === "auto" && mq.matches);
      document.documentElement.classList.toggle("dark", dark);
      setIsDark(dark);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [state?.settings?.theme]);

  useEffect(() => {
    if (state?.phase !== "connected" || !state.connectedAt) return;
    setClockText(formatDuration(state.connectedAt));
    const timer = setInterval(() => {
      setClockText(formatDuration(state.connectedAt));
    }, 1000);
    return () => clearInterval(timer);
  }, [state?.phase, state?.connectedAt]);

  const loadLogs = async (src = logSource) => {
    try {
      const { records } = await api.invoke("getLogs", { source: src, limit: 300 });
      const list = Array.isArray(records) ? records : [];
      setLogRecords(
        src === "audit"
          ? list.map((r, i) => formatAuditEntry(r, i, dCopy.logs, dCopy.toolNames))
          : list
      );
    } catch (err) {
      pushToast(err.message || String(err), true);
    }
  };

  useEffect(() => {
    if (view === "logs") {
      setFollowTail(true);
      void loadLogs(logSource);
    }
  }, [view, logSource]);

  const refreshGuidePreview = () => {
    if (!api) return;
    api
      .invoke("previewGuide", { content: guideText })
      .then((res) => {
        if (res) setGuidePreview(res);
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (view !== "guide" || !api) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      api
        .invoke("previewGuide", { content: guideText })
        .then((res) => {
          if (active && res) setGuidePreview(res);
        })
        .catch(() => {});
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    view,
    guideText,
    state?.settings?.deviceName,
    state?.allowedRoots?.length,
    state?.settings?.primarySkillDir,
    JSON.stringify(state?.settings?.disabledSkills || []),
  ]);

  useEffect(() => {
    if (view !== "settings" || !state) return;
    if (state.settings.autoUpdate === false) return;
    if (state.updateInfo?.checking) return;
    const lastTs = state.updateInfo?.checkedAt ? Date.parse(state.updateInfo.checkedAt) : 0;
    if (!lastTs || Date.now() - lastTs > 60_000) {
      void api.invoke("checkUpdates", { silent: true });
    }
  }, [view]);

  useEffect(() => {
    if (followTail && logBodyRef.current) {
      logBodyRef.current.scrollTop = logBodyRef.current.scrollHeight;
    }
  }, [logRecords, logKeyword, followTail]);

  const permDefs = useMemo(
    () => getPermDefs(state?.platform || "win32", dCopy.perms),
    [state?.platform, dCopy.perms]
  );

  const tunnelProviders = useMemo(
    () =>
      TUNNEL_PROVIDER_IDS.map((id) => ({
        id,
        ...(dCopy.connect.providers[id] || { name: id, short: "", meta: "" }),
      })),
    [dCopy.connect.providers]
  );

  const filteredLogs = useMemo(() => {
    const kw = logKeyword.trim().toLowerCase();
    const records =
      logSource === "audit" && agentsOnly
        ? logRecords.filter(
            (r) =>
              r.tool?.startsWith("agent_") ||
              r.tool?.startsWith("ui_session_") ||
              /\[(?:agent_|ui_session_)/.test(r.message)
          )
        : logRecords;
    if (!kw) return records;
    return records.filter(
      (r) =>
        String(r.message || "").toLowerCase().includes(kw) ||
        String(r.tool || "").toLowerCase().includes(kw) ||
        String(r.level || "").toLowerCase().includes(kw)
    );
  }, [logRecords, logKeyword, logSource, agentsOnly]);

  const remoteQrDataUri = useMemo(() => {
    if (!remoteQrOpen || !state?.webUiUrl) return "";
    try {
      const svg = renderQrSvg(state.webUiUrl, { size: 176 });
      return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    } catch {
      return "";
    }
  }, [remoteQrOpen, state?.webUiUrl]);

  if (!api) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[#111110] p-8 text-[#f2efe9]">
        <div className="font-mono text-[13.5px] text-[#dfb053]">[ SYS // RELOAD REQUIRED ]</div>
        <div className="text-[16px] font-semibold">{dCopy.win.reloadTitle}</div>
        <button
          type="button"
          className="mt-1 rounded-[2px] border border-[#dfb053] bg-[#dfb053] px-4 py-1.5 text-[14px] font-semibold text-[#16130d]"
          onClick={() => window.location.reload()}
        >
          {dCopy.win.reloadBtn}
        </button>
      </div>
    );
  }

  if (!state) {
    const isMacBoot = api?.platform === "darwin";
    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        <header className={`win-dragbar ${isMacBoot ? "is-mac" : ""}`}>
          <div className="flex h-full items-center gap-2.5">
            <span className="hg-accent-chip inline-flex size-5 items-center justify-center rounded-[2px]">
              <Terminal size={12} strokeWidth={2.4} />
            </span>
            <span className="text-[14px] font-semibold tracking-tight text-foreground">
              {UI_COPY.brand.name}
            </span>
            <span className="font-mono text-[13px] text-muted-foreground">
              // LocalMCP · ZENITH
            </span>
          </div>
          {!isMacBoot && (
            <div className="win-controls">
              <button
                type="button"
                className="win-btn"
                aria-label={dCopy.win.minimize}
                onClick={() => api.invoke("winMinimize")}
              >
                <Minus size={14} strokeWidth={1.7} />
              </button>
              <button
                type="button"
                className="win-btn"
                aria-label={dCopy.win.maximize}
                onClick={() => api.invoke("winToggleMaximize")}
              >
                <Square size={11} strokeWidth={1.7} />
              </button>
              <button
                type="button"
                className="win-btn is-close"
                aria-label={dCopy.win.closeToTray}
                onClick={() => api.invoke("winClose")}
              >
                <X size={14} strokeWidth={1.7} />
              </button>
            </div>
          )}
        </header>
        <div className="flex flex-1 items-center justify-center font-mono text-[13px] text-muted-foreground">
          [ BOOT // LOADING RUNTIME ]
        </div>
      </div>
    );
  }

  const local = state.settings.connectionMode === "local";
  const uiKey = state.platform === "darwin" ? "ALLOW_APPLESCRIPT" : "ALLOW_GUI";
  const curProvider =
    state.settings.tunnelProvider === "cloudflare"
      ? "cloudflare_quick"
      : state.settings.tunnelProvider || "auto";
  const activeProviderMeta =
    tunnelProviders.find((p) => p.id === curProvider) || tunnelProviders[0];
  const resolvedProviderMeta = tunnelProviders.find((p) => p.id === state.activeProvider);

  const handleCoreClick = async () => {
    if (state.phase === "disconnecting") return;
    if (state.phase === "connected" || state.phase === "connecting") {
      const next = await api.invoke("stopSession");
      setState(next);
      return;
    }
    void api.invoke("startSession");
  };

  const toggleSinglePerm = async (key, enabled) => {
    try {
      const next = await api.invoke("updatePermission", { key, enabled });
      setState(next);
    } catch (err) {
      pushToast(err.message || String(err), true);
    }
  };

  const toggleScreenGui = async (enabled) => {
    try {
      const next = await api.invoke("updatePermissionsBatch", {
        permissions: { ALLOW_SCREENSHOT: enabled, [uiKey]: enabled },
      });
      setState(next);
    } catch (err) {
      pushToast(err.message || String(err), true);
    }
  };

  const updateSetting = async (patch) => {
    try {
      const next = await api.invoke("updateDesktopSettings", patch);
      setState(next);
      if (next?.settings?.customSecretKey !== undefined) {
        setSecretDraft(next.settings.customSecretKey);
      }
      return next;
    } catch (err) {
      pushToast(err.message || String(err), true);
      return null;
    }
  };

  const commitSecretDraft = async () => {
    const cleaned = secretDraft.trim();
    if (cleaned === (state.settings.customSecretKey || "")) return;
    if (cleaned.length < 8 || /\s/.test(cleaned)) {
      pushToast(dCopy.connect.keyMinLenToast, true);
      setSecretDraft(state.settings.customSecretKey || "");
      return;
    }
    const ok = await updateSetting({ customSecretKey: cleaned });
    if (ok) pushToast(dCopy.connect.keySavedToast);
  };

  const commitCfPrefix = async (overridePrefix) => {
    const raw = overridePrefix !== undefined ? overridePrefix : cfPrefixDraft;
    const trimmedRaw = String(raw ?? "").trim();
    const cleaned = sanitizeCfPrefixInput(trimmedRaw);
    if (trimmedRaw && !cleaned) {
      setCfPrefixDraft(deriveCfPrefix(state?.settings));
      pushToast(dCopy.settings.cfPrefixInvalidToast, true);
      return;
    }
    setCfPrefixDraft(cleaned);
    const next = await updateSetting({ cfAuthPrefix: cleaned });
    if (next?.settings) {
      setCfPrefixDraft(deriveCfPrefix(next.settings));
      if (next.settings.cfAuthHostname !== undefined) {
        setCfHostDraft(next.settings.cfAuthHostname);
      }
    }
    if (next) {
      pushToast(
        next.settings?.cfAuthHostname
          ? dCopy.settings.cfBoundToast.replace("{host}", next.settings.cfAuthHostname)
          : dCopy.settings.cfPrefixSavedToast
      );
    }
  };

  const randomizeCfPrefix = async () => {
    const next = await updateSetting({ randomizeCfAuthPrefix: true });
    if (next?.settings) {
      setCfPrefixDraft(deriveCfPrefix(next.settings));
      if (next.settings.cfAuthHostname !== undefined) {
        setCfHostDraft(next.settings.cfAuthHostname);
      }
      pushToast(
        next.settings.cfAuthHostname
          ? dCopy.settings.cfBoundToast.replace("{host}", next.settings.cfAuthHostname)
          : dCopy.settings.cfPrefixSavedToast
      );
    }
  };

  const startCfAuth = async (reset = false) => {
    setCfAuthorizing(true);
    try {
      const res = await api.invoke("authorizeCloudflare", { reset });
      const next = await api.invoke("getState");
      setState(next);
      if (next?.settings?.cfAuthHostname) {
        setCfHostDraft(next.settings.cfAuthHostname);
        setCfPrefixDraft(deriveCfPrefix(next.settings));
      }
      if (res?.zoneName) {
        pushToast(
          dCopy.settings.cfAuthorizedZoneToast
            .replace("{zone}", res.zoneName)
            .replace("{host}", res.hostname || next?.settings?.cfAuthHostname || "")
        );
      } else {
        pushToast(dCopy.settings.cfAuthDoneToast);
      }
    } catch (err) {
      pushToast(err.message || String(err), true);
    } finally {
      setCfAuthorizing(false);
    }
  };

  const applyImportedFrp = async (found, label) => {
    if (!found?.found) {
      if (!found?.canceled) {
        pushToast(found?.error || dCopy.settings.frpInvalidConfigToast, true);
      }
      return;
    }
    const nextPatch = {
      frpServerAddr: found.serverAddr || "",
      frpServerPort: Number(found.serverPort) || 7000,
      frpAuthToken: found.authToken || "",
      frpUser: found.user || "",
      frpProtocol: found.protocol || "tcp",
      frpTlsEnable: Boolean(found.tlsEnable),
    };
    setFrpDraft((prev) => ({
      ...prev,
      frpServerAddr: nextPatch.frpServerAddr,
      frpServerPort: String(nextPatch.frpServerPort),
      frpAuthToken: nextPatch.frpAuthToken,
    }));
    await updateSetting(nextPatch);
    pushToast(label || dCopy.settings.frpImportedPrefix.replace("{name}", found.sourceName || "FRP"));
  };

  const coreFrameClass =
    state.phase === "connected"
      ? "hg-core-frame is-connected"
      : state.phase === "connecting" || state.phase === "disconnecting"
      ? "hg-core-frame is-connecting"
      : state.phase === "error"
      ? "hg-core-frame is-error"
      : "hg-core-frame";

  const statusTag =
    state.phase === "connected"
      ? UI_COPY.connection.connected
      : state.phase === "connecting"
      ? UI_COPY.connection.connecting
      : state.phase === "disconnecting"
      ? UI_COPY.connection.disconnecting
      : state.phase === "error"
      ? UI_COPY.connection.error
      : UI_COPY.connection.idle;

  const coreTitle =
    state.phase === "connected"
      ? clockText
      : state.phase === "connecting"
      ? dCopy.connect.coreConnecting
      : state.phase === "disconnecting"
      ? dCopy.connect.coreDisconnecting
      : state.phase === "error"
      ? dCopy.connect.coreRetry
      : dCopy.connect.coreStart;

  const coreHint =
    state.phase === "connected"
      ? dCopy.connect.hintConnected
      : state.phase === "connecting"
      ? state.phaseDetail || (local ? dCopy.connect.hintStartingLocal : dCopy.connect.hintStartingTunnel)
      : state.phase === "disconnecting"
      ? dCopy.connect.hintStopping
      : state.phase === "error"
      ? state.errorMessage || dCopy.connect.hintError
      : dCopy.connect.hintIdle;

  const navItems = [
    { id: "connect", code: "01", label: dCopy.nav.connect, icon: Power },
    { id: "perms", code: "02", label: dCopy.nav.perms, icon: Shield },
    { id: "dirs", code: "03", label: dCopy.nav.dirs, icon: Folder },
    { id: "agents", code: "04", label: dCopy.nav.agents, icon: Bot },
    { id: "skills", code: "05", label: dCopy.nav.skills, icon: Package },
    { id: "logs", code: "06", label: dCopy.nav.logs, icon: Terminal },
    { id: "guide", code: "07", label: dCopy.nav.guide, icon: FileText },
  ];

  const localizedNotes = pickLocalizedNotes(state.updateInfo, langPref);

  const guideRuleCount = guideText
    .split(/\r?\n/)
    .filter((l) => l.trim()).length;

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <header className={`win-dragbar${state.platform === "darwin" ? " is-mac" : ""}`}>
        <div className="flex h-full items-center">
          {state.platform === "darwin" && <span className="mac-divider" aria-hidden="true" />}
          <div className="flex items-center gap-2.5">
            <span className="hg-accent-chip inline-flex size-5 items-center justify-center rounded-[2px]">
              <Terminal size={12} strokeWidth={2.4} />
            </span>
            <span className="text-[14px] font-semibold tracking-tight text-foreground">
              {UI_COPY.brand.name}
            </span>
            <span className="font-mono text-[13px] text-muted-foreground">
              // LocalMCP · {isDark ? UI_COPY.brand.darkCode : UI_COPY.brand.lightCode}
            </span>
          </div>
        </div>

        <div className={`flex h-full items-center gap-3 ${state.platform === "darwin" ? "pr-1" : ""}`}>
          <span
            className={`inline-flex items-center gap-1.5 font-mono text-[13px] font-semibold tracking-wide ${
              state.phase === "connected"
                ? "text-[#b8821e] dark:text-[#dfb053]"
                : state.phase === "error"
                ? "text-destructive"
                : "text-muted-foreground"
            }`}
          >
            <span
              className={`size-1.5 rounded-full ${
                state.phase === "connected"
                  ? "bg-[#e0ac42] dark:bg-[#dfb053]"
                  : state.phase === "error"
                  ? "bg-destructive"
                  : "bg-muted-foreground/60"
              }`}
            />
            <span>[ {statusTag} ]</span>
          </span>

          {state.platform !== "darwin" && (
            <div className="win-controls">
              <button
                type="button"
                className="win-btn"
                aria-label={dCopy.win.minimize}
                onClick={() => api.invoke("winMinimize")}
              >
                <Minus size={14} strokeWidth={1.7} />
              </button>
              <button
                type="button"
                className="win-btn"
                aria-label={dCopy.win.maximize}
                onClick={() => api.invoke("winToggleMaximize")}
              >
                <Square size={11} strokeWidth={1.7} />
              </button>
              <button
                type="button"
                className="win-btn is-close"
                aria-label={dCopy.win.hideToTray}
                onClick={(e) => {
                  e.currentTarget.blur();
                  api.invoke("winClose");
                }}
              >
                <X size={14} strokeWidth={1.7} />
              </button>
            </div>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside
          className="hg-rail flex w-[168px] shrink-0 flex-col border-r border-border"
          aria-label={dCopy.nav.ariaLabel}
        >
          <div className="flex flex-col border-b border-border py-1.5">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`relative flex h-10 w-full cursor-pointer items-center gap-2 px-3 text-[14px] transition-colors duration-120 ${
                    active
                      ? "font-semibold text-background dark:text-foreground"
                      : "font-normal text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                  }`}
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    if (item.id === "skills") setSkillScopeJump("");
                    setView(item.id);
                  }}
                >
                  {active && (
                    <motion.span
                      layoutId="hg-nav-active"
                      className="absolute inset-y-0.5 inset-x-1.5 rounded-[2px] bg-foreground dark:bg-[#dfb053]/14"
                      transition={SNAP}
                    >
                      <span className="absolute inset-y-0 left-0 w-[3px] bg-[#e0ac42] dark:bg-[#dfb053]" />
                    </motion.span>
                  )}
                  <span
                    className={`relative z-10 w-5 shrink-0 text-left font-mono text-[13px] tabular-nums ${
                      active ? "text-[#e0ac42] dark:text-[#dfb053]" : "opacity-65"
                    }`}
                  >
                    {item.code}
                  </span>
                  <Icon size={15} strokeWidth={1.8} className="relative z-10 shrink-0" />
                  <span className="relative z-10 truncate">{item.label}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-auto flex flex-col border-t border-border py-1.5">
            {(() => {
              const themeOrder = ["auto", "light", "dark"];
              const curTheme = themeOrder.includes(state.settings.theme) ? state.settings.theme : "auto";
              const nextTheme = themeOrder[(themeOrder.indexOf(curTheme) + 1) % themeOrder.length];
              const themeLabel =
                curTheme === "auto"
                  ? UI_COPY.theme.auto
                  : curTheme === "light"
                  ? UI_COPY.theme.light
                  : UI_COPY.theme.dark;
              return (
                <button
                  type="button"
                  className="flex h-10 w-full cursor-pointer items-center gap-2.5 px-3 text-[13.5px] font-normal text-muted-foreground transition-colors duration-120 hover:bg-accent/60 hover:text-foreground"
                  onClick={() => updateSetting({ theme: nextTheme })}
                >
                  {curTheme === "auto" ? (
                    <Monitor size={15} strokeWidth={1.7} className="shrink-0" />
                  ) : curTheme === "light" ? (
                    <Sun size={15} strokeWidth={1.7} className="shrink-0" />
                  ) : (
                    <Moon size={15} strokeWidth={1.7} className="shrink-0" />
                  )}
                  <span className="truncate">{themeLabel}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-1" aria-hidden="true">
                    {themeOrder.map((mode) => (
                      <span
                        key={mode}
                        className={`size-1.5 rounded-full transition-colors ${
                          curTheme === mode
                            ? "bg-[#e0ac42] dark:bg-[#dfb053]"
                            : "bg-foreground/20"
                        }`}
                      />
                    ))}
                  </span>
                </button>
              );
            })()}
            <button
              type="button"
              className={`relative flex h-10 w-full cursor-pointer items-center gap-2.5 px-3 text-[13.5px] transition-colors duration-120 ${
                view === "settings"
                  ? "font-semibold text-background dark:text-foreground"
                  : "font-normal text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              }`}
              onClick={() => setView("settings")}
            >
              {view === "settings" && (
                <motion.span
                  layoutId="hg-nav-active"
                  className="absolute inset-y-0.5 inset-x-1.5 rounded-[2px] bg-foreground dark:bg-[#dfb053]/14"
                  transition={SNAP}
                >
                  <span className="absolute inset-y-0 left-0 w-[3px] bg-[#e0ac42] dark:bg-[#dfb053]" />
                </motion.span>
              )}
              <SlidersHorizontal size={15} strokeWidth={1.7} className="relative z-10" />
              <span className="relative z-10 truncate">{dCopy.nav.settings}</span>
              {state.updateInfo?.hasUpdate && (
                <span
                  className="relative z-10 ml-auto size-2 shrink-0 rounded-full bg-[#e0ac42] dark:bg-[#dfb053]"
                  title={dCopy.nav.newVersionTip.replace("{ver}", state.updateInfo.latestVersion)}
                />
              )}
            </button>
          </div>
        </aside>

        <main
          ref={stageRef}
          onMouseMove={handleStageMouseMove}
          className="hg-stage relative flex min-w-0 flex-1 flex-col overflow-hidden"
        >
          <span className="hg-crosshair-x" aria-hidden="true" />
          <span className="hg-crosshair-y" aria-hidden="true" />

          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {view === "connect" && (
              <canvas
                ref={rippleCanvasRef}
                className="pointer-events-none absolute inset-0 z-0 h-full w-full"
                aria-hidden="true"
              />
            )}
            <AnimatePresence mode="wait">
              {view === "connect" && (
                <motion.section
                  key="connect"
                  className="relative z-10 flex h-full min-h-0 items-center justify-center gap-9 px-7 py-3"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.14 }}
                >
                  <div className="flex flex-col items-center">
                    <div ref={coreFrameRef} className={coreFrameClass}>
                      <span className="hg-comet-ring" aria-hidden="true" />

                      <svg className="hg-ring-outer" viewBox="0 0 268 268" aria-hidden="true">
                        <circle
                          cx="134"
                          cy="134"
                          r="126"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="0.75"
                          opacity="0.18"
                        />
                        {[0, 90, 180, 270].map((deg) => (
                          <line
                            key={deg}
                            x1="134"
                            y1="3"
                            x2="134"
                            y2="13"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            opacity="0.55"
                            transform={`rotate(${deg} 134 134)`}
                          />
                        ))}
                      </svg>

                      <svg className="hg-ring-vernier" viewBox="0 0 268 268" aria-hidden="true">
                        {VERNIER_TICKS.map((i) => {
                          const major = i % 5 === 0;
                          return (
                            <line
                              key={i}
                              x1="134"
                              y1={major ? "16" : "19"}
                              x2="134"
                              y2="23"
                              stroke="currentColor"
                              strokeWidth={major ? "1.3" : "0.75"}
                              opacity={major ? "0.7" : "0.35"}
                              transform={`rotate(${i * 6} 134 134)`}
                            />
                          );
                        })}
                      </svg>

                      <svg className="hg-ring-caliper" viewBox="0 0 268 268" aria-hidden="true">
                        {[0, 90, 180, 270].map((deg) => (
                          <path
                            key={deg}
                            d="M 114 28 A 106 106 0 0 1 154 28"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.4"
                            strokeLinecap="butt"
                            transform={`rotate(${deg + 45} 134 134)`}
                          />
                        ))}
                      </svg>

                      <motion.svg
                        className="hg-ring-gimbal"
                        viewBox="0 0 268 268"
                        style={{ rotate: gimbalAngle }}
                        aria-hidden="true"
                      >
                        <polygon
                          points="134,5 139,14 129,14"
                          fill="var(--hg-accent)"
                          stroke="var(--foreground)"
                          strokeWidth="1"
                        />
                        <circle
                          cx="134"
                          cy="259"
                          r="2.2"
                          fill="var(--foreground)"
                          opacity="0.55"
                        />
                      </motion.svg>

                      <motion.button
                        type="button"
                        className="hg-core-disc"
                        style={{ x: coreX, y: coreY, rotateX: coreRotX, rotateY: coreRotY }}
                        whileHover={{ scale: 1.018 }}
                        whileTap={{ scale: 0.955 }}
                        transition={SNAP}
                        onMouseMove={handleCoreMouseMove}
                        onMouseLeave={handleCoreMouseLeave}
                        onClick={handleCoreClick}
                      >
                        <span className="hg-core-sheen" aria-hidden="true" />
                        <span className="relative z-10">
                          <Power
                            size={24}
                            strokeWidth={1.7}
                            className={
                              state.phase === "connected"
                                ? "text-[#e0ac42] dark:text-[#dfb053]"
                                : state.phase === "error"
                                ? "text-destructive"
                                : "text-foreground/85"
                            }
                          />
                        </span>
                        <AnimatePresence mode="wait">
                          <motion.span
                            key={state.phase === "connected" ? "clock" : state.phase}
                            initial={{ opacity: 0, y: 6 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -6 }}
                            transition={{ duration: 0.14 }}
                            className={
                              state.phase === "connected"
                                ? "relative z-10 font-mono text-[24px] font-semibold tracking-tight tabular-nums"
                                : "relative z-10 text-[16px] font-semibold tracking-[0.06em]"
                            }
                          >
                            {coreTitle}
                          </motion.span>
                        </AnimatePresence>

                        {state.phase === "connected" ? (
                          <span className="hg-eq relative z-10" aria-hidden="true">
                            <span className="hg-eq-bar" />
                            <span className="hg-eq-bar" />
                            <span className="hg-eq-bar" />
                            <span className="hg-eq-bar" />
                            <span className="hg-eq-bar" />
                          </span>
                        ) : (
                          <span className="hg-core-divider relative z-10" aria-hidden="true" />
                        )}

                        <span className="relative z-10 max-w-[146px] truncate text-[13px] opacity-75">
                          {coreHint}
                        </span>
                      </motion.button>
                    </div>
                    <div className="mt-3 flex h-7 items-center justify-center">
                      <AnimatePresence mode="wait">
                        {recentSignal && (
                          <motion.button
                            key={recentSignal.id}
                            type="button"
                            title={recentSignal.tool}
                            initial={{ opacity: 0, y: 4 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -3 }}
                            transition={{ duration: 0.16 }}
                            onClick={() => {
                              setLogSource("audit");
                              setView("logs");
                            }}
                            className="inline-flex cursor-pointer items-center gap-2 rounded-[2px] border border-border bg-card/90 px-3 py-1 text-[13px] text-foreground shadow-xs backdrop-blur-[2px] transition-colors hover:border-foreground/40"
                          >
                            <span
                              className={`size-2 shrink-0 rounded-full ${
                                recentSignal.kind === "error"
                                  ? "bg-destructive"
                                  : recentSignal.kind === "agent"
                                  ? "bg-[#6d4aff] dark:bg-[#a78bfa]"
                                  : recentSignal.kind === "write"
                                  ? "bg-[#d87012] dark:bg-[#fba648]"
                                  : "bg-[#109488] dark:bg-[#5eead4]"
                              }`}
                            />
                            <span className="max-w-[180px] truncate font-medium">
                              {dCopy.toolNames?.[recentSignal.tool] || recentSignal.tool}
                            </span>
                          </motion.button>
                        )}
                      </AnimatePresence>
                    </div>
                  </div>

                  <div
                    ref={panelRef}
                    onMouseMove={handlePanelMouseMove}
                    className="hg-panel relative z-10 flex max-h-full w-[344px] flex-col overflow-hidden rounded-[2px]"
                  >
                    <span className="hg-panel-sheen" aria-hidden="true" />
                    <div className="hg-hatch relative z-10 flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex shrink-0 items-baseline gap-2 whitespace-nowrap">
                        <span className="font-mono text-[13px] text-muted-foreground">01 //</span>
                        <span className="text-[14px] font-semibold text-foreground">
                          {state.phase === "connected" ? dCopy.connect.panelReady : dCopy.connect.panelMethod}
                        </span>
                      </div>
                      <span className="min-w-0 truncate whitespace-nowrap font-mono text-[13px] text-muted-foreground">
                        [
                        {state.phase === "connected" && resolvedProviderMeta
                          ? curProvider === "auto"
                            ? ` ${dCopy.connect.smartPrefix}${resolvedProviderMeta.name} `
                            : ` ${resolvedProviderMeta.name} `
                          : local
                          ? ` ${UI_COPY.connection.localMode} `
                          : ` ${UI_COPY.connection.tunnelMode} `}
                        ]
                      </span>
                    </div>

                    <div className="relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-2.5">
                      <div
                        role="group"
                        aria-label={dCopy.connect.modeAria}
                        className="mb-2 flex shrink-0 rounded-[2px] border border-border bg-muted/40 p-0.5"
                      >
                        {[
                          ["local", UI_COPY.connection.localMode],
                          ["tunnel", UI_COPY.connection.tunnelMode],
                        ].map(([mode, label]) => (
                          <Button
                            key={mode}
                            size="xs"
                            className="flex-1"
                            variant={state.settings.connectionMode === mode ? "default" : "ghost"}
                            aria-pressed={state.settings.connectionMode === mode}
                            disabled={["connecting", "connected", "disconnecting"].includes(
                              state.phase
                            )}
                            onClick={() => updateSetting({ connectionMode: mode })}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>
                      {local && (
                        <p className="mb-1.5 text-[13px] text-muted-foreground">
                          {dCopy.connect.localOnlyHint}
                        </p>
                      )}
                      {state.phase === "connected" ? (
                        <div className="flex flex-col gap-2">
                          <div className="flex items-start gap-1.5 rounded-[3px] border border-border bg-muted/60 px-2.5 py-2">
                            <div className="min-w-0 flex-1 break-all font-mono text-[13px] leading-[1.45] font-medium text-foreground select-text">
                              {local || showUrlSecret
                                ? state.connectorUrl || state.publicOrigin
                                : state.connectorUrlMasked || state.publicOrigin || ""}
                            </div>
                            {!local && (
                              <button
                                type="button"
                                className="mt-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                                aria-label={showUrlSecret ? dCopy.connect.hideSecret : dCopy.connect.showSecret}
                                title={showUrlSecret ? dCopy.connect.hideSecret : dCopy.connect.showSecret}
                                onClick={() => setShowUrlSecret((v) => !v)}
                              >
                                {showUrlSecret ? (
                                  <Eye size={14} strokeWidth={1.8} />
                                ) : (
                                  <EyeOff size={14} strokeWidth={1.8} />
                                )}
                              </button>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <Button
                              type="button"
                              size="sm"
                              className="hg-accent-chip flex-1 border border-foreground/15 font-semibold hover:opacity-90"
                              onClick={async () => {
                                await api.invoke("copyConnectorUrl");
                                setCopiedFlag(true);
                                pushToast(local ? dCopy.connect.copiedLocalToast : dCopy.connect.copiedTunnelToast);
                                setTimeout(() => setCopiedFlag(false), 1600);
                              }}
                            >
                              {copiedFlag ? dCopy.connect.copiedUrl : dCopy.connect.copyUrl}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="shrink-0 gap-1.5 font-medium"
                              onClick={() => setRemoteQrOpen(true)}
                            >
                              <QrCode size={14} strokeWidth={1.9} />
                              <span>{UI_COPY.remoteModal.button}</span>
                            </Button>
                          </div>
                        </div>
                      ) : (
                        !local && (
                          <Popover open={providerOpen} onOpenChange={setProviderOpen}>
                            <PopoverTrigger asChild>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={
                                  state.phase === "connecting" || state.phase === "disconnecting"
                                }
                                className="h-9 w-full justify-between px-3 text-[14px] font-medium"
                              >
                                <span className="flex min-w-0 items-baseline gap-2 truncate">
                                  <span className="truncate font-semibold text-foreground">
                                    {activeProviderMeta.name}
                                  </span>
                                  <span className="truncate text-[13px] font-normal text-muted-foreground">
                                    {activeProviderMeta.short}
                                  </span>
                                </span>
                                <ChevronDown
                                  size={14}
                                  className={`shrink-0 text-muted-foreground transition-transform duration-120 ${
                                    providerOpen ? "rotate-180" : ""
                                  }`}
                                />
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent
                              align="end"
                              side="bottom"
                              sideOffset={8}
                              className="w-[540px] overflow-hidden p-0"
                            >
                              <div className="grid grid-cols-3 border-collapse">
                                {tunnelProviders.map((p, idx) => {
                                  const selected = curProvider === p.id;
                                  return (
                                    <button
                                      key={p.id}
                                      type="button"
                                      onClick={() => {
                                        setProviderOpen(false);
                                        void updateSetting({ tunnelProvider: p.id });
                                      }}
                                      className={`relative flex cursor-pointer flex-col gap-1.5 px-3.5 py-3 text-left transition-colors outline-none ${
                                        idx % 3 !== 0 ? "border-l border-border" : ""
                                      } ${idx >= 3 ? "border-t border-border" : ""} ${
                                        selected
                                          ? "bg-foreground text-background dark:bg-[#dfb053]/16 dark:text-foreground"
                                          : "bg-transparent hover:bg-muted/60"
                                      }`}
                                    >
                                      {selected && (
                                        <span className="absolute inset-x-0 top-0 h-[3px] bg-[#e0ac42] dark:bg-[#dfb053]" />
                                      )}
                                      <div className="flex items-center justify-between gap-1">
                                        <span className="truncate text-[14px] font-semibold">
                                          {p.name}
                                        </span>
                                        {selected && (
                                          <Check
                                            size={14}
                                            className="shrink-0 text-[#e0ac42] dark:text-[#dfb053]"
                                          />
                                        )}
                                      </div>
                                      <div
                                        className={`flex flex-col gap-0.5 text-[13px] leading-snug ${
                                          selected ? "opacity-85" : "text-muted-foreground"
                                        }`}
                                      >
                                        <span>{p.short}</span>
                                        <span className="opacity-80">{p.meta}</span>
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>
                            </PopoverContent>
                          </Popover>
                        )
                      )}

                      {!local &&
                        state.phase !== "connected" &&
                        curProvider === "cloudflare_auth" && (
                          <div className="mt-2 flex flex-col gap-1.5 rounded-[2px] border border-border bg-muted/35 p-2">
                            <div className="flex items-center gap-1.5">
                              <Input
                                type="text"
                                className="h-7.5 w-[144px] px-2 font-mono text-[13.5px]"
                                placeholder={state.settings.defaultCfAuthPrefix || "mcp-device"}
                                title={dCopy.connect.cfPrefixTitle}
                                value={cfPrefixDraft}
                                onChange={(e) => setCfPrefixDraft(e.target.value)}
                                onBlur={() => {
                                  if (
                                    cfPrefixDraft.trim() !==
                                    deriveCfPrefix(state.settings)
                                  ) {
                                    void commitCfPrefix();
                                  }
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") e.currentTarget.blur();
                                }}
                              />
                              <span
                                className="min-w-0 flex-1 truncate font-mono text-[13px] text-muted-foreground"
                                title={
                                  state.settings.cfAuthZoneName || dCopy.connect.cfDomainPending
                                }
                              >
                                .{state.settings.cfAuthZoneName || dCopy.connect.cfDomainPending}
                              </span>
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                className="shrink-0"
                                onClick={() => void randomizeCfPrefix()}
                              >
                                {dCopy.connect.randomBtn}
                              </Button>
                            </div>
                            <div className="flex items-center justify-between gap-2 text-[13px]">
                              <span className="truncate text-muted-foreground">
                                {cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl)
                                  ? dCopy.connect.cfBrowserPrompt
                                  : state.settings.cfAuthAuthorized
                                  ? state.settings.cfAuthHostname
                                    ? `${dCopy.connect.cfReadyPrefix}${state.settings.cfAuthHostname}`
                                    : dCopy.connect.cfFillPrefix
                                  : dCopy.connect.cfNeedAuth}
                              </span>
                              <div className="flex shrink-0 items-center gap-1">
                                {(cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl)) && state.settings.cfAuthLoginUrl && (
                                  <Button
                                    type="button"
                                    variant="default"
                                    size="xs"
                                    onClick={() =>
                                      api.invoke("openExternalUrl", {
                                        url: state.settings.cfAuthLoginUrl,
                                      })
                                    }
                                  >
                                    {dCopy.connect.cfContinuePickBtn}
                                  </Button>
                                )}
                                {cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl) ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => void api.invoke("cancelCloudflareAuth")}
                                  >
                                    {dCopy.connect.cancelBtn}
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    variant={state.settings.cfAuthAuthorized ? "outline" : "default"}
                                    size="xs"
                                    onClick={() =>
                                      void startCfAuth(Boolean(state.settings.cfAuthAuthorized))
                                    }
                                  >
                                    {state.settings.cfAuthAuthorized ? dCopy.connect.switchDomainBtn : dCopy.connect.goAuthBtn}
                                  </Button>
                                )}
                              </div>
                            </div>
                            {(cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl)) && state.settings.cfAuthLoginUrl && (
                              <div className="text-[13px] text-muted-foreground">
                                {dCopy.connect.cfContinuePickHint}
                              </div>
                            )}
                          </div>
                        )}

                      {!local &&
                        state.phase !== "connected" &&
                        curProvider === "frp_custom" &&
                        !state.settings.frpConfigured && (
                          <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[3px] border border-border bg-muted/35 px-3 py-2 text-[13px]">
                            <span className="truncate text-muted-foreground">
                              {dCopy.connect.frpUnconfigured}
                            </span>
                            <Button
                              type="button"
                              size="xs"
                              className="shrink-0"
                              onClick={() => setView("settings")}
                            >
                              {dCopy.connect.goConfigBtn}
                            </Button>
                          </div>
                        )}

                      <Separator className="mt-2" />

                      <div className="flex h-9 shrink-0 items-center justify-between">
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.permWrites}</span>
                        <Switch
                          checked={Boolean(state.permissions.ALLOW_WRITES)}
                          onCheckedChange={(checked) => toggleSinglePerm("ALLOW_WRITES", checked)}
                        />
                      </div>
                      <Separator />

                      <div className="flex h-9 shrink-0 items-center justify-between">
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.permShell}</span>
                        <Switch
                          checked={Boolean(state.permissions.ALLOW_SHELL)}
                          onCheckedChange={(checked) => toggleSinglePerm("ALLOW_SHELL", checked)}
                        />
                      </div>
                      <Separator />

                      <div className="flex h-9 shrink-0 items-center justify-between">
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.permScreenGui}</span>
                        <Switch
                          checked={Boolean(
                            state.permissions.ALLOW_SCREENSHOT || state.permissions[uiKey]
                          )}
                          onCheckedChange={(checked) => toggleScreenGui(checked)}
                        />
                      </div>
                      <Separator />

                      {!local && (
                        <div className="flex h-9 shrink-0 items-center justify-between">
                          <span className="text-[14px] text-muted-foreground">{dCopy.connect.rotateKey}</span>
                          <Switch
                            checked={Boolean(state.settings.rotateKeyEachSession)}
                            onCheckedChange={(checked) =>
                              updateSetting({ rotateKeyEachSession: checked })
                            }
                          />
                        </div>
                      )}
                      {!local && !state.settings.rotateKeyEachSession && (
                        <div className="flex shrink-0 items-center gap-1.5 pb-2">
                          <div className="relative flex-1">
                            <Input
                              type={showKeyInput ? "text" : "password"}
                              className={`h-8 w-full pr-8 text-[13.5px] ${
                                showKeyInput ? "font-mono" : "font-sans tracking-wider"
                              }`}
                              placeholder={dCopy.connect.customKeyPlaceholder}
                              value={secretDraft}
                              onChange={(e) => setSecretDraft(e.target.value)}
                              onBlur={commitSecretDraft}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="absolute top-1/2 right-2 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                              aria-label={showKeyInput ? dCopy.connect.hideSecret : dCopy.connect.showSecret}
                              onClick={() => setShowKeyInput((v) => !v)}
                            >
                              {showKeyInput ? (
                                <Eye size={14} strokeWidth={1.8} />
                              ) : (
                                <EyeOff size={14} strokeWidth={1.8} />
                              )}
                            </button>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="h-8 shrink-0"
                            onClick={async () => {
                              const ok = await updateSetting({ randomizeSecretKey: true });
                              if (ok) pushToast(dCopy.connect.keyRandomizedToast);
                            }}
                          >
                            {dCopy.connect.randomBtn}
                          </Button>
                        </div>
                      )}
                      {!local && <Separator />}

                      <button
                        type="button"
                        className="flex h-9 w-full shrink-0 cursor-pointer items-center justify-between text-left transition-colors hover:text-foreground"
                        onClick={() => setView("dirs")}
                      >
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.dirsLabel}</span>
                        <span className="inline-flex items-center gap-1 font-mono text-[13.5px] text-foreground">
                          {dCopy.connect.dirsCount.replace("{n}", String(state.allowedRoots.length))}
                          <ChevronRight size={14} strokeWidth={1.7} />
                        </span>
                      </button>
                      <Separator />

                      <button
                        type="button"
                        className="flex h-9 w-full shrink-0 cursor-pointer items-center justify-between text-left transition-colors hover:text-foreground"
                        onClick={() => setView("guide")}
                      >
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.guideLabel}</span>
                        <span className="inline-flex items-center gap-1 font-mono text-[13.5px] text-foreground">
                          {guideRuleCount > 0 ? dCopy.connect.guideCount.replace("{n}", String(guideRuleCount)) : dCopy.connect.guideFill}
                          <ChevronRight size={14} strokeWidth={1.7} />
                        </span>
                      </button>
                    </div>
                  </div>
                </motion.section>
              )}

              {view === "perms" && (
                <motion.section
                  key="perms"
                  className="flex h-full flex-col gap-4 overflow-y-auto p-6"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.14 }}
                >
                  <div className="flex shrink-0 items-baseline gap-2.5 border-b border-border pb-2.5">
                    <span className="font-mono text-[13px] text-muted-foreground">
                      [ 02 // PERMISSIONS ]
                    </span>
                    <h2 className="text-[16px] font-semibold">{dCopy.perms.heading}</h2>
                  </div>
                  <div className="hg-panel flex shrink-0 flex-col divide-y divide-border rounded-[2px] px-4">
                    {permDefs.map((d) => (
                      <div key={d.key} className="flex h-12 items-center justify-between">
                        <div className="flex items-baseline gap-3">
                          <span className="w-[74px] shrink-0 font-mono text-[13px] text-muted-foreground">
                            {d.code}
                          </span>
                          <span className="text-[14px] text-foreground">{d.title}</span>
                        </div>
                        <Switch
                          checked={Boolean(state.permissions[d.key])}
                          onCheckedChange={(checked) => toggleSinglePerm(d.key, checked)}
                        />
                      </div>
                    ))}
                  </div>
                </motion.section>
              )}

              {view === "dirs" && (
                <motion.section
                  key="dirs"
                  className="flex h-full flex-col gap-4 overflow-y-auto p-6"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.14 }}
                >
                  <div className="flex shrink-0 items-center justify-between border-b border-border pb-2.5">
                    <div className="flex items-baseline gap-2.5">
                      <span className="font-mono text-[13px] text-muted-foreground">
                        [ 03 // ROOTS ]
                      </span>
                      <h2 className="text-[16px] font-semibold">{dCopy.dirs.heading}</h2>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        const picked = await api.invoke("pickDirectory");
                        if (picked.canceled || !picked.path) return;
                        const next = await api.invoke("updateAllowedRoots", {
                          roots: [...state.allowedRoots, picked.path],
                        });
                        setState(next);
                      }}
                    >
                      {dCopy.dirs.addBtn}
                    </Button>
                  </div>
                  <div className="hg-panel flex h-12 shrink-0 items-center justify-between rounded-[3px] px-4">
                    <span className="text-[14px] text-foreground">{dCopy.dirs.autoScan}</span>
                    <Switch
                      checked={Boolean(state.settings.autoScanDrives)}
                      onCheckedChange={async (checked) => {
                        const next = await api.invoke("setAutoScanDrives", { enabled: checked });
                        setState(next);
                        pushToast(checked ? dCopy.dirs.autoScanOnToast : dCopy.dirs.autoScanOffToast);
                      }}
                    />
                  </div>
                  <div className="hg-panel flex shrink-0 flex-col divide-y divide-border rounded-[3px] px-4">
                    {state.allowedRoots.map((dir) => {
                      const isAutoDrive =
                        Boolean(state.settings.autoScanDrives) &&
                        (state.detectedDrives || []).includes(dir);
                      return (
                        <div key={dir} className="flex h-12 items-center justify-between gap-3">
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">
                            <span
                              className="min-w-0 truncate font-mono text-[13.5px] text-foreground"
                              title={dir}
                            >
                              {dir}
                            </span>
                            {isAutoDrive && (
                              <span className="shrink-0 rounded-[2px] border border-border bg-muted/50 px-2 py-0.5 font-mono text-[13px] text-muted-foreground">
                                AUTO DRIVE
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => api.invoke("openPath", { path: dir })}
                            >
                              {dCopy.dirs.openBtn}
                            </Button>
                            {!isAutoDrive && state.allowedRoots.length > 1 && (
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                onClick={async () => {
                                  const next = await api.invoke("updateAllowedRoots", {
                                    roots: state.allowedRoots.filter((r) => r !== dir),
                                  });
                                  setState(next);
                                }}
                              >
                                {dCopy.dirs.removeBtn}
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </motion.section>
              )}

              {view === "agents" && (
                <LibraryPage
                  key="library-agents"
                  section="agents"
                  libCopy={dCopy.library}
                  uiLocale={resolvedLang}
                  pushToast={pushToast}
                  onJumpToSkills={(scopeId) => {
                    setSkillScopeJump(scopeId || "");
                    setView("skills");
                  }}
                />
              )}

              {view === "skills" && (
                <LibraryPage
                  key="library-skills"
                  section="skills"
                  initialScope={skillScopeJump}
                  libCopy={dCopy.library}
                  uiLocale={resolvedLang}
                  pushToast={pushToast}
                  onRefreshGuidePreview={refreshGuidePreview}
                />
              )}

              {view === "guide" && (
                <motion.section
                  key="guide"
                  className="flex h-full flex-col gap-3 p-6"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.14 }}
                >
                  <div className="flex items-center justify-between border-b border-border pb-2.5">
                    <div className="flex items-baseline gap-2.5">
                      <span className="font-mono text-[13px] text-muted-foreground">
                        [ 07 // GUIDE.MD ]
                      </span>
                      <h2 className="text-[16px] font-semibold">{dCopy.guide.heading}</h2>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      className="hg-accent-chip border border-foreground/15 font-semibold hover:opacity-90"
                      onClick={async () => {
                        const nextName = deviceNameDraft.trim();
                        if (nextName !== (state.settings.deviceName || "")) {
                          await updateSetting({ deviceName: nextName });
                        }
                        const saved = await api.invoke("saveGuide", { content: guideText });
                        if (saved?.preview) setGuidePreview(saved.preview);
                        pushToast(dCopy.guide.savedToast);
                      }}
                    >
                      {dCopy.guide.saveBtn}
                    </Button>
                  </div>

                  <div className="hg-panel flex shrink-0 items-center justify-between gap-3 rounded-[3px] px-3.5 py-2.5">
                    <span className="shrink-0 text-[14px] font-medium text-muted-foreground">
                      {dCopy.guide.deviceNameLabel}
                    </span>
                    <Input
                      type="text"
                      className="h-8 max-w-[360px] flex-1 font-mono text-[13.5px]"
                      placeholder={dCopy.guide.devicePlaceholder.replace(
                        "{name}",
                        state.settings.defaultDeviceName || "LocalMCP"
                      )}
                      value={deviceNameDraft}
                      onChange={(e) => setDeviceNameDraft(e.target.value)}
                      onBlur={() => {
                        const nextName = deviceNameDraft.trim();
                        if (nextName !== (state.settings.deviceName || "")) {
                          void updateSetting({ deviceName: nextName });
                          pushToast(nextName ? dCopy.guide.deviceUpdatedToast : dCopy.guide.deviceResetToast);
                        }
                      }}
                    />
                  </div>

                  <Textarea
                    className="hg-panel min-h-0 flex-1 resize-none rounded-[3px] font-mono text-[13.5px] leading-relaxed"
                    spellCheck={false}
                    value={guideText}
                    onChange={(e) => setGuideText(e.target.value)}
                    placeholder={dCopy.guide.guidePlaceholder}
                  />

                  <div className="flex flex-wrap items-center gap-1.5">
                    {dCopy.guide.chips.map((chip) => (
                      <Button
                        key={chip.label}
                        type="button"
                        variant="outline"
                        size="xs"
                        className="text-muted-foreground hover:text-foreground"
                        onClick={() => {
                          setGuideText((prev) => {
                            const trimmed = prev.trim();
                            if (trimmed.includes(chip.text)) return prev;
                            return trimmed ? `${trimmed}\n${chip.text}` : chip.text;
                          });
                        }}
                      >
                        {chip.label}
                      </Button>
                    ))}
                  </div>

                  <div className="hg-panel shrink-0 overflow-hidden rounded-[3px]">
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2 text-left transition-colors hover:bg-muted/30"
                      onClick={() => setGuidePreviewOpen((v) => !v)}
                    >
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">
                          [ INJECT // MCP ]
                        </span>
                        <span className="text-[14px] font-medium text-foreground">
                          {dCopy.guide.previewLabel}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 font-mono text-[13px] text-muted-foreground tabular-nums">
                        <span>
                          {dCopy.guide.previewMeta.replace(
                            "{n}",
                            String(guidePreview?.length || 0)
                          )}
                        </span>
                        <ChevronDown
                          size={14}
                          strokeWidth={1.8}
                          className={`transition-transform ${guidePreviewOpen ? "rotate-180" : ""}`}
                        />
                      </div>
                    </button>
                    {guidePreviewOpen && (
                      <pre className="max-h-44 overflow-y-auto border-t border-border bg-muted/25 px-3.5 py-2.5 font-mono text-[13px] leading-relaxed whitespace-pre-wrap text-foreground select-text">
                        {guidePreview?.instructions || ""}
                      </pre>
                    )}
                  </div>
                </motion.section>
              )}

              {view === "logs" && (
                <motion.section
                  key="logs"
                  className="flex h-full flex-col gap-3 p-6"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.14 }}
                >
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 font-mono text-[13px] text-muted-foreground">
                      [ 06 // LOGS ]
                    </span>
                    <div className="inline-flex rounded-[2px] border border-border bg-card p-0.5">
                      {[
                        { id: "audit", label: dCopy.logs.audit },
                        { id: "tunnel", label: dCopy.logs.tunnel },
                        { id: "backend", label: dCopy.logs.backend },
                      ].map((s) => (
                        <Button
                          key={s.id}
                          type="button"
                          variant={logSource === s.id ? "default" : "ghost"}
                          size="xs"
                          onClick={() => setLogSource(s.id)}
                        >
                          {s.label}
                        </Button>
                      ))}
                    </div>
                    {logSource === "audit" && (
                      <Button
                        size="xs"
                        variant={agentsOnly ? "default" : "outline"}
                        aria-pressed={agentsOnly}
                        onClick={() => setAgentsOnly((active) => !active)}
                      >
                        {dCopy.logs.agentsFilter}
                      </Button>
                    )}
                    <Input
                      type="search"
                      className="h-8 max-w-[190px] text-[13.5px]"
                      placeholder={dCopy.logs.searchPlaceholder}
                      value={logKeyword}
                      onChange={(e) => setLogKeyword(e.target.value)}
                    />
                    <div className="ml-auto flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={async () => {
                          await api.invoke("copyText", {
                            text: filteredLogs.map((r) => r.raw || r.message).join("\n"),
                          });
                          pushToast(dCopy.logs.copiedToast);
                        }}
                      >
                        {dCopy.logs.copyBtn}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={async () => {
                          await api.invoke("clearLogs", { source: logSource });
                          await loadLogs(logSource);
                          pushToast(dCopy.logs.clearedToast);
                        }}
                      >
                        {dCopy.logs.clearBtn}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          api.invoke("openPath", {
                            which: logSource === "audit" ? "audit" : "logs",
                          })
                        }
                      >
                        {dCopy.logs.dirBtn}
                      </Button>
                    </div>
                  </div>

                  <div className="hg-panel relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[3px]">
                    {!followTail && (
                      <div className="absolute right-3 bottom-3 z-10 flex items-center gap-2 rounded-[3px] border border-border bg-popover px-3 py-1.5 text-[13px] shadow-sm">
                        <span className="text-muted-foreground">{dCopy.logs.pausedScroll}</span>
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="h-auto p-0"
                          onClick={() => {
                            setFollowTail(true);
                            if (logBodyRef.current) {
                              logBodyRef.current.scrollTop = logBodyRef.current.scrollHeight;
                            }
                          }}
                        >
                          {dCopy.logs.jumpLatest}
                        </Button>
                      </div>
                    )}
                    <div
                      ref={logBodyRef}
                      className="flex-1 overflow-y-auto p-3.5 font-mono text-[13px] leading-relaxed select-text"
                      onScroll={(e) => {
                        const el = e.currentTarget;
                        setFollowTail(el.scrollHeight - el.scrollTop - el.clientHeight <= 24);
                      }}
                    >
                      {filteredLogs.length === 0 ? (
                        <div className="text-muted-foreground">{dCopy.logs.empty}</div>
                      ) : (
                        filteredLogs.map((r) =>
                          r.auditMeta ? (
                            <div
                              key={r.id}
                              className="grid grid-cols-[64px_38px_104px_156px_64px_minmax(0,1fr)] items-baseline gap-x-2.5 py-0.5 hover:bg-muted/35"
                            >
                              <span className="font-mono text-muted-foreground tabular-nums">
                                {r.time ? formatShortTime(r.time) : ""}
                              </span>
                              <span
                                className={`font-semibold ${
                                  r.level === "error"
                                    ? "text-destructive"
                                    : "text-[#b8821e] dark:text-[#dfb053]"
                                }`}
                              >
                                {r.level === "error" ? dCopy.logs.levelError : dCopy.logs.levelInfo}
                              </span>
                              <span className="truncate font-sans text-foreground" title={r.auditMeta.label}>
                                {r.auditMeta.label}
                              </span>
                              <span
                                className="truncate font-mono text-muted-foreground"
                                title={r.auditMeta.tool}
                              >
                                [{r.auditMeta.tool}]
                              </span>
                              <span className="text-right font-mono text-foreground/85 tabular-nums">
                                {r.auditMeta.durationText}
                              </span>
                              <span className="truncate font-sans text-muted-foreground">
                                {r.auditMeta.authText}
                              </span>
                            </div>
                          ) : (
                            <div key={r.id} className="break-all py-0.5">
                              {r.time && (
                                <span className="mr-2 text-muted-foreground">
                                  {formatShortTime(r.time)}
                                </span>
                              )}
                              <span
                                className={`mr-2 font-semibold ${
                                  r.level === "error"
                                    ? "text-destructive"
                                    : "text-[#b8821e] dark:text-[#dfb053]"
                                }`}
                              >
                                {r.level === "error" ? dCopy.logs.levelError : dCopy.logs.levelInfo}
                              </span>
                              <span>{r.message}</span>
                            </div>
                          )
                        )
                      )}
                    </div>
                  </div>
                </motion.section>
              )}

              {view === "settings" && (
                <motion.section
                  key="settings"
                  className="flex h-full flex-col gap-4 overflow-y-auto p-6"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.14 }}
                >
                  <div className="flex shrink-0 items-baseline gap-2.5 border-b border-border pb-2.5">
                    <span className="font-mono text-[13px] text-muted-foreground">
                      [ SYS // CONFIG ]
                    </span>
                    <h2 className="text-[16px] font-semibold">{dCopy.settings.heading}</h2>
                  </div>

                  {/* Block 01: Version & Updates */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 01 // UPDATE ]</span>
                        <span className="text-[14px] font-semibold text-foreground">{dCopy.settings.secUpdate}</span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex flex-col gap-2 py-3">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex flex-wrap items-baseline gap-2.5">
                            <span className="text-[14px] text-foreground">{dCopy.settings.appVersion}</span>
                            <span
                              className="font-mono text-[13.5px] text-muted-foreground"
                              title={
                                state.updateInfo?.baseVersion &&
                                state.updateInfo.baseVersion !== state.updateInfo.currentVersion
                                  ? `v${state.updateInfo.currentVersion}${dCopy.settings.baseVersionPrefix}${state.updateInfo.baseVersion}`
                                  : undefined
                              }
                            >
                              v{state.updateInfo?.currentVersion || "0.1.3"}
                            </span>
                            {state.updateInfo?.hasUpdate && (
                              <span className="hg-accent-chip rounded-[2px] px-2 py-0.5 font-mono text-[13px] font-semibold">
                                {dCopy.settings.newVersionPrefix}{state.updateInfo.latestVersion}
                              </span>
                            )}
                            {state.updateInfo?.hasUpdate &&
                              (state.updateInfo.updateMode === "hot" ||
                                state.updateInfo.updateMode === "full") && (
                                <span
                                  className={cn(
                                    "rounded-[2px] border px-2 py-0.5 text-[13px]",
                                    state.updateInfo.updateMode === "hot"
                                      ? "border-[#dfb053]/50 bg-[#dfb053]/10 text-foreground"
                                      : "border-border bg-muted/50 text-muted-foreground"
                                  )}
                                >
                                  {(() => {
                                    const sizeText = formatUpdateBadgeMb(state.updateInfo.expectedBytes);
                                    if (state.updateInfo.updateMode === "hot") {
                                      return sizeText
                                        ? dCopy.settings.updateModeHotWithSize.replace("{size}", sizeText)
                                        : dCopy.settings.updateModeHot;
                                    }
                                    return sizeText
                                      ? dCopy.settings.updateModeFullWithSize.replace("{size}", sizeText)
                                      : dCopy.settings.updateModeFull;
                                  })()}
                                </span>
                              )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              className="gap-1 text-muted-foreground hover:text-foreground"
                              title={dCopy.settings.githubRepoTitle}
                              onClick={() =>
                                api.invoke("openExternalUrl", {
                                  url: "https://github.com/dlaq/local-mcp",
                                })
                              }
                            >
                              <span>GitHub</span>
                              <ArrowUpRight size={13} strokeWidth={2} />
                            </Button>
                            {(state.updateInfo?.hasUpdate || state.updateInfo?.needsFullInstaller) && (
                              <Button
                                type="button"
                                size="xs"
                                disabled={Boolean(state.updateInfo?.downloading)}
                                className="hg-accent-chip border border-foreground/15 font-semibold hover:opacity-90"
                                onClick={async () => {
                                  try {
                                    const res = await api.invoke("installUpdate", {
                                      forceFull: Boolean(
                                        !state.updateInfo?.hasUpdate &&
                                          state.updateInfo?.needsFullInstaller
                                      ),
                                    });
                                    if (res?.inPlace) {
                                      pushToast(dCopy.settings.inPlaceUpdatedToast.replace("{ver}", res.version));
                                    } else if (res?.hotApplied) {
                                      pushToast(dCopy.settings.restartingToast);
                                    } else if (res?.launchedInstaller) {
                                      pushToast(
                                        res?.silent
                                          ? dCopy.settings.silentInstallingToast
                                          : dCopy.settings.autoInstallingToast
                                      );
                                    } else {
                                      pushToast(dCopy.settings.openedInstallerToast);
                                    }
                                  } catch (err) {
                                    pushToast(err?.message || String(err), true);
                                  }
                                }}
                              >
                                {state.updateInfo?.downloading
                                  ? state.updateInfo.retrying
                                    ? `${dCopy.settings.retryingPrefix}${state.updateInfo.downloadProgress || 0}%...`
                                    : Number(state.updateInfo.totalBytes) > 0
                                    ? `${dCopy.settings.downloadingPrefix}${
                                        state.updateInfo.downloadProgress || 0
                                      }% (${formatUpdateMbValue(
                                        state.updateInfo.downloadedBytes
                                      )} / ${formatUpdateMbValue(state.updateInfo.totalBytes)} MB)`
                                    : `${dCopy.settings.downloadingPrefix}${state.updateInfo.downloadProgress || 0}%`
                                  : state.updateInfo?.hasUpdate
                                  ? state.updateInfo?.readyToApply
                                    ? dCopy.settings.applyReadyBtn
                                    : dCopy.settings.updateNowBtn
                                  : dCopy.settings.repairInstallerBtn}
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={Boolean(state.updateInfo?.checking)}
                              onClick={async () => {
                                const info = await api.invoke("checkUpdates");
                                if (info?.error) {
                                  pushToast(info.error, true);
                                } else if (info?.hasUpdate) {
                                  pushToast(dCopy.settings.foundUpdateToast.replace("{ver}", info.latestVersion));
                                } else {
                                  pushToast(dCopy.settings.upToDateToast);
                                }
                              }}
                            >
                              {state.updateInfo?.checking ? dCopy.settings.checkingBtn : dCopy.settings.checkBtn}
                            </Button>
                          </div>
                        </div>
                        {state.updateInfo?.needsFullInstaller && (
                          <div className="border-l-2 border-[#dfb053] pl-3 text-[13.5px] leading-relaxed text-muted-foreground">
                            {dCopy.settings.needsFullHint}
                          </div>
                        )}
                        {state.updateInfo?.hasUpdate && localizedNotes.length > 0 && (
                          <div className="border-l-2 border-[#dfb053] pl-3 text-[13.5px] leading-relaxed text-muted-foreground">
                            {localizedNotes.map((line, i) => (
                              <div key={i}>- {line}</div>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.autoUpdateLabel}</span>
                        <Switch
                          checked={state.settings.autoUpdate !== false}
                          onCheckedChange={(checked) => {
                            void updateSetting({ autoUpdate: checked });
                            pushToast(checked ? dCopy.settings.autoUpdateOnToast : dCopy.settings.autoUpdateOffToast);
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Block 02: Display & Language */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 02 // DISPLAY ]</span>
                        <span className="text-[14px] font-semibold text-foreground">{dCopy.settings.secDisplay}</span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.languageLabel}</span>
                        <div className="inline-flex rounded-[3px] border border-border bg-muted/40 p-0.5">
                          {[
                            { id: "auto", label: UI_COPY.lang.auto },
                            { id: "zh", label: UI_COPY.lang.zh },
                            { id: "en", label: UI_COPY.lang.en },
                            { id: "ja", label: UI_COPY.lang.ja },
                          ].map((l) => (
                            <Button
                              key={l.id}
                              type="button"
                              variant={(state.settings.language || "auto") === l.id ? "default" : "ghost"}
                              size="xs"
                              onClick={() => updateSetting({ language: l.id })}
                            >
                              {l.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.appearanceLabel}</span>
                        <div className="inline-flex rounded-[3px] border border-border bg-muted/40 p-0.5">
                          {[
                            { id: "auto", label: UI_COPY.theme.auto },
                            { id: "light", label: UI_COPY.theme.light },
                            { id: "dark", label: UI_COPY.theme.dark },
                          ].map((t) => (
                            <Button
                              key={t.id}
                              type="button"
                              variant={state.settings.theme === t.id ? "default" : "ghost"}
                              size="xs"
                              onClick={() => updateSetting({ theme: t.id })}
                            >
                              {t.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Block 03: Startup & Tray Behavior */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 03 // STARTUP ]</span>
                        <span className="text-[14px] font-semibold text-foreground">{dCopy.settings.secStartup}</span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.autoConnectLabel}</span>
                        <Switch
                          checked={Boolean(state.settings.autoConnect)}
                          onCheckedChange={(checked) => updateSetting({ autoConnect: checked })}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.launchAtStartupLabel}</span>
                        <Switch
                          checked={Boolean(state.settings.launchAtStartup)}
                          onCheckedChange={(checked) => updateSetting({ launchAtStartup: checked })}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.silentStartupLabel}</span>
                        <Switch
                          checked={Boolean(state.settings.silentStartup)}
                          onCheckedChange={(checked) => updateSetting({ silentStartup: checked })}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.lightweightCloseLabel}</span>
                        <Switch
                          checked={state.settings.lightweightModeOnClose !== false}
                          onCheckedChange={(checked) =>
                            updateSetting({ lightweightModeOnClose: checked })
                          }
                        />
                      </div>
                    </div>
                  </div>

                  {/* Block 04: Access Key */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 04 // AUTH ]</span>
                        <span className="text-[14px] font-semibold text-foreground">{dCopy.settings.secAuth}</span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.fixedKeyLabel}</span>
                        <div className="flex items-center gap-1.5">
                          <div className="relative">
                            <Input
                              type={showKeyInput ? "text" : "password"}
                              className={`h-8 w-[196px] pr-8 text-[13.5px] ${
                                showKeyInput ? "font-mono" : "font-sans tracking-wider"
                              }`}
                              placeholder={dCopy.settings.fixedKeyPlaceholder}
                              value={secretDraft}
                              onChange={(e) => setSecretDraft(e.target.value)}
                              onBlur={commitSecretDraft}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="absolute top-1/2 right-2 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                              aria-label={showKeyInput ? dCopy.connect.hideSecret : dCopy.connect.showSecret}
                              onClick={() => setShowKeyInput((v) => !v)}
                            >
                              {showKeyInput ? (
                                <Eye size={14} strokeWidth={1.8} />
                              ) : (
                                <EyeOff size={14} strokeWidth={1.8} />
                              )}
                            </button>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="h-8 shrink-0"
                            onClick={async () => {
                              const ok = await updateSetting({ randomizeSecretKey: true });
                              if (ok) pushToast(dCopy.connect.keyRandomizedToast);
                            }}
                          >
                            {dCopy.connect.randomBtn}
                          </Button>
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.connect.rotateKey}</span>
                        <Switch
                          checked={Boolean(state.settings.rotateKeyEachSession)}
                          onCheckedChange={(checked) => updateSetting({ rotateKeyEachSession: checked })}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Block 05: Cloudflare Custom Domain */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2.5">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 05 // CLOUDFLARE ]</span>
                        <span className="text-[14px] font-semibold text-foreground">{dCopy.settings.secCloudflare}</span>
                        <span className="font-mono text-[13px] text-muted-foreground">
                          {state.settings.cfAuthAuthorized
                            ? state.settings.cfAuthZoneName
                              ? `${dCopy.settings.cfAuthorized} · ${state.settings.cfAuthZoneName}`
                              : dCopy.settings.cfAuthorized
                            : dCopy.settings.cfUnauthorized}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {(cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl)) && state.settings.cfAuthLoginUrl && (
                          <Button
                            type="button"
                            variant="default"
                            size="xs"
                            onClick={() =>
                              api.invoke("openExternalUrl", {
                                url: state.settings.cfAuthLoginUrl,
                              })
                            }
                          >
                            {dCopy.settings.cfOpenAuthPage}
                          </Button>
                        )}
                        {cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl) ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => void api.invoke("cancelCloudflareAuth")}
                          >
                            {dCopy.connect.cancelBtn}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() =>
                              void startCfAuth(Boolean(state.settings.cfAuthAuthorized))
                            }
                          >
                            {state.settings.cfAuthAuthorized ? dCopy.settings.cfReauthBtn : dCopy.settings.cfGoAuthBtn}
                          </Button>
                        )}
                      </div>
                    </div>
                    {(cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl)) && state.settings.cfAuthLoginUrl && (
                      <div className="border-b border-border bg-muted/40 px-4 py-2 text-[13px] text-muted-foreground">
                        {dCopy.settings.cfContinuePickHint}
                      </div>
                    )}
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">
                          {dCopy.settings.cfPrefixLabel}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Input
                            type="text"
                            className="h-8 w-[180px] font-mono text-[13.5px]"
                            placeholder={state.settings.defaultCfAuthPrefix || "mcp-device"}
                            value={cfPrefixDraft}
                            onChange={(e) => setCfPrefixDraft(e.target.value)}
                            onBlur={() => {
                              if (
                                cfPrefixDraft.trim() !== deriveCfPrefix(state.settings)
                              ) {
                                void commitCfPrefix();
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") e.currentTarget.blur();
                            }}
                          />
                          {state.settings.cfAuthZoneName && (
                            <span className="font-mono text-[13.5px] text-muted-foreground">
                              .{state.settings.cfAuthZoneName}
                            </span>
                          )}
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="h-8 shrink-0"
                            onClick={() => void randomizeCfPrefix()}
                          >
                            {dCopy.connect.randomBtn}
                          </Button>
                        </div>
                      </div>
                      {!state.settings.cfAuthZoneName && (
                        <div className="flex h-12 items-center justify-between gap-3">
                          <span className="text-[14px] text-foreground">
                            {dCopy.settings.cfManualHostLabel}
                          </span>
                          <Input
                            type="text"
                            className="h-8 w-[220px] font-mono text-[13.5px]"
                            placeholder={dCopy.settings.cfManualHostPlaceholder}
                            value={cfHostDraft}
                            onChange={(e) => setCfHostDraft(e.target.value)}
                            onBlur={() => {
                              if (cfHostDraft.trim() !== (state.settings.cfAuthHostname || "")) {
                                void updateSetting({ cfAuthHostname: cfHostDraft.trim() });
                                pushToast(dCopy.settings.cfHostSavedToast);
                              }
                            }}
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Block 06: Custom FRP Tunnel */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2.5">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 06 // FRP ]</span>
                        <span className="text-[14px] font-semibold text-foreground">
                          {dCopy.settings.secFrp}
                        </span>
                        <span className="font-mono text-[13px] text-muted-foreground">
                          {state.settings.frpConfigured ? dCopy.settings.frpConfigured : dCopy.settings.frpUnconfigured}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={frpTesting}
                          onClick={async () => {
                            setFrpTesting(true);
                            try {
                              const res = await api.invoke("testFrpConnection", {
                                serverAddr: frpDraft.frpServerAddr.trim(),
                                serverPort: parseInt(frpDraft.frpServerPort, 10) || 7000,
                              });
                              if (res?.ok) {
                                pushToast(dCopy.settings.frpReachableToast.replace("{ms}", String(res.latencyMs)));
                              } else {
                                pushToast(res?.error || dCopy.settings.frpUnreachableToast, true);
                              }
                            } catch (err) {
                              pushToast(err.message || String(err), true);
                            } finally {
                              setFrpTesting(false);
                            }
                          }}
                        >
                          {frpTesting ? dCopy.settings.frpTestingBtn : dCopy.settings.frpTestBtn}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={async () => {
                            try {
                              const found = await api.invoke("importFrpConfigFile");
                              await applyImportedFrp(found);
                            } catch (err) {
                              pushToast(err.message || String(err), true);
                            }
                          }}
                        >
                          {dCopy.settings.frpImportFileBtn}
                        </Button>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.frpAddrPortLabel}</span>
                        <div className="flex items-center gap-1.5">
                          <Input
                            type="text"
                            className="h-8 w-[172px] font-mono text-[13.5px]"
                            placeholder="frp.example.com"
                            value={frpDraft.frpServerAddr}
                            onChange={(e) =>
                              setFrpDraft((p) => ({ ...p, frpServerAddr: e.target.value }))
                            }
                            onBlur={() => {
                              const v = frpDraft.frpServerAddr.trim();
                              if (v !== (state.settings.frpServerAddr || "")) {
                                void updateSetting({ frpServerAddr: v });
                                pushToast(dCopy.settings.frpAddrSavedToast);
                              }
                            }}
                          />
                          <Input
                            type="text"
                            className="h-8 w-[72px] font-mono text-[13.5px]"
                            placeholder="7000"
                            value={frpDraft.frpServerPort}
                            onChange={(e) =>
                              setFrpDraft((p) => ({ ...p, frpServerPort: e.target.value }))
                            }
                            onBlur={() => {
                              const n = parseInt(frpDraft.frpServerPort, 10) || 7000;
                              if (n !== (state.settings.frpServerPort || 7000)) {
                                void updateSetting({ frpServerPort: n });
                                pushToast(dCopy.settings.frpPortSavedToast);
                              }
                            }}
                          />
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.frpTokenLabel}</span>
                        <div className="relative flex items-center">
                          <Input
                            type={showFrpToken ? "text" : "password"}
                            className={`h-8 w-[248px] pr-8 text-[13.5px] ${
                              showFrpToken ? "font-mono" : "font-sans tracking-wider"
                            }`}
                            placeholder={dCopy.settings.frpTokenPlaceholder}
                            value={frpDraft.frpAuthToken}
                            onChange={(e) =>
                              setFrpDraft((p) => ({ ...p, frpAuthToken: e.target.value }))
                            }
                            onBlur={() => {
                              const v = frpDraft.frpAuthToken.trim();
                              if (v !== (state.settings.frpAuthToken || "")) {
                                void updateSetting({ frpAuthToken: v });
                                pushToast(dCopy.settings.frpTokenSavedToast);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                            aria-label={showFrpToken ? dCopy.settings.frpHideToken : dCopy.settings.frpShowToken}
                            onClick={() => setShowFrpToken((v) => !v)}
                          >
                            {showFrpToken ? (
                              <Eye size={14} strokeWidth={1.8} />
                            ) : (
                              <EyeOff size={14} strokeWidth={1.8} />
                            )}
                          </button>
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.frpProtoPortLabel}</span>
                        <div className="flex items-center gap-1.5">
                          <div className="inline-flex rounded-[3px] border border-border bg-muted/40 p-0.5">
                            {[
                              { id: "http", label: "HTTP" },
                              { id: "tcp", label: "TCP" },
                            ].map((m) => (
                              <Button
                                key={m.id}
                                type="button"
                                variant={frpDraft.frpProxyType === m.id ? "default" : "ghost"}
                                size="xs"
                                onClick={() => {
                                  setFrpDraft((p) => ({ ...p, frpProxyType: m.id }));
                                  void updateSetting({ frpProxyType: m.id });
                                }}
                              >
                                {m.label}
                              </Button>
                            ))}
                          </div>
                          {frpDraft.frpProxyType === "tcp" ? (
                            <Input
                              type="text"
                              className="h-8 w-[148px] font-mono text-[13.5px]"
                              placeholder={dCopy.settings.frpRemotePortPlaceholder}
                              value={frpDraft.frpRemotePort}
                              onChange={(e) =>
                                setFrpDraft((p) => ({ ...p, frpRemotePort: e.target.value }))
                              }
                              onBlur={() => {
                                const v = frpDraft.frpRemotePort.trim();
                                if (v !== (state.settings.frpRemotePort || "")) {
                                  void updateSetting({ frpRemotePort: v });
                                  pushToast(dCopy.settings.frpRemotePortSavedToast);
                                }
                              }}
                            />
                          ) : (
                            <Input
                              type="text"
                              className="h-8 w-[148px] font-mono text-[13.5px]"
                              placeholder={dCopy.settings.frpDomainPlaceholder}
                              value={frpDraft.frpCustomDomain}
                              onChange={(e) =>
                                setFrpDraft((p) => ({ ...p, frpCustomDomain: e.target.value }))
                              }
                              onBlur={() => {
                                const v = frpDraft.frpCustomDomain.trim();
                                if (v !== (state.settings.frpCustomDomain || "")) {
                                  void updateSetting({ frpCustomDomain: v });
                                  pushToast(dCopy.settings.frpDomainSavedToast);
                                }
                              }}
                            />
                          )}
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.frpPublicUrlLabel}</span>
                        <Input
                          type="text"
                          className="h-8 w-[248px] font-mono text-[13.5px]"
                          placeholder="mcp.example.com"
                          value={frpDraft.frpPublicUrl}
                          onChange={(e) =>
                            setFrpDraft((p) => ({ ...p, frpPublicUrl: e.target.value }))
                          }
                          onBlur={() => {
                            const v = frpDraft.frpPublicUrl.trim();
                            if (v !== (state.settings.frpPublicUrl || "")) {
                              void updateSetting({ frpPublicUrl: v });
                              pushToast(dCopy.settings.frpPublicUrlSavedToast);
                            }
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Block 07: About & Contact */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2.5">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 07 // ABOUT ]</span>
                        <span className="text-[14px] font-semibold text-foreground">
                          {dCopy.settings.secAbout}
                        </span>
                        <span className="font-mono text-[13px] text-muted-foreground">
                          Tong Li (QuietPhoenix) · Apache-2.0
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="gap-1 text-muted-foreground hover:text-foreground"
                          onClick={() =>
                            api.invoke("openExternalUrl", {
                              url: "https://www.quietphoenix.top",
                            })
                          }
                        >
                          <span>{dCopy.settings.blogBtn}</span>
                          <ArrowUpRight size={13} strokeWidth={2} />
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="gap-1 text-muted-foreground hover:text-foreground"
                          onClick={() =>
                            api.invoke("openExternalUrl", {
                              url: "https://github.com/ssesweb",
                            })
                          }
                        >
                          <span>GitHub</span>
                          <ArrowUpRight size={13} strokeWidth={2} />
                        </Button>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <p className="py-3 text-[13.5px] leading-relaxed text-muted-foreground">
                        {dCopy.settings.aboutDesc}
                      </p>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.qqGroupLabel}</span>
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[13.5px] text-muted-foreground">
                            {AUTHOR_QQ_GROUP}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => setManualCommunityOpen(true)}
                          >
                            {dCopy.settings.scanJoinBtn}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={async () => {
                              await api.invoke("copyText", { text: AUTHOR_QQ_GROUP });
                              pushToast(dCopy.settings.copiedQqToast.replace("{val}", AUTHOR_QQ_GROUP));
                            }}
                          >
                            {dCopy.settings.copyBtn}
                          </Button>
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.wechatLabel}</span>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[13.5px] text-muted-foreground">
                            {AUTHOR_WECHAT}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={async () => {
                              await api.invoke("copyText", { text: AUTHOR_WECHAT });
                              pushToast(dCopy.settings.copiedWechatToast.replace("{val}", AUTHOR_WECHAT));
                            }}
                          >
                            {dCopy.settings.copyBtn}
                          </Button>
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.emailLabel}</span>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[13.5px] text-muted-foreground">
                            {getAuthorEmail()}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={async () => {
                              await api.invoke("copyText", { text: getAuthorEmail() });
                              pushToast(dCopy.settings.copiedEmailToast);
                            }}
                          >
                            {dCopy.settings.copyBtn}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Block 08: Maintenance, Reset & Uninstall */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2.5">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 08 // MAINTENANCE ]</span>
                        <span className="text-[14px] font-semibold text-foreground">
                          {dCopy.settings.secMaintenance}
                        </span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex items-center justify-between gap-4 py-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.reloadUiLabel}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="min-w-[104px]"
                          disabled={cleaningCache || resettingFactory || uninstallingApp}
                          onClick={async () => {
                            if (api) {
                              await api.invoke("reloadMainWindow");
                            } else {
                              window.location.reload();
                            }
                          }}
                        >
                          {dCopy.settings.reloadUiBtn}
                        </Button>
                      </div>

                      <div className="flex items-center justify-between gap-4 py-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.cleanCacheLabel}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="min-w-[104px]"
                          disabled={cleaningCache || resettingFactory || uninstallingApp}
                          onClick={async () => {
                            setCleaningCache(true);
                            try {
                              const res = await api.invoke("cleanCachesAndInjections");
                              pushToast(
                                dCopy.settings.cleanCacheDoneToast
                                  .replace("{skills}", String(res?.removedSkills ?? 0))
                                  .replace("{size}", formatFreedBytes(res?.freedBytes ?? 0))
                              );
                            } catch (err) {
                              pushToast(err?.message || String(err), true);
                            } finally {
                              setCleaningCache(false);
                            }
                          }}
                        >
                          {cleaningCache ? dCopy.settings.cleanCacheBusyBtn : dCopy.settings.cleanCacheBtn}
                        </Button>
                      </div>

                      <div className="flex flex-col gap-2.5 py-3">
                        <div className="flex items-center justify-between gap-4">
                          <span className="text-[14px] text-foreground">{dCopy.settings.factoryResetLabel}</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="min-w-[104px]"
                            disabled={resettingFactory || uninstallingApp}
                            onClick={() => {
                              setUninstallConfirmOpen(false);
                              setResetConfirmOpen((prev) => !prev);
                            }}
                          >
                            {dCopy.settings.factoryResetBtn}
                          </Button>
                        </div>
                        {resetConfirmOpen && (
                          <div className="flex flex-col gap-2.5 rounded-[2px] border border-border bg-secondary/40 p-3">
                            <p className="text-[13px] leading-relaxed text-muted-foreground">
                              {dCopy.settings.factoryResetScope}
                            </p>
                            <label className="flex cursor-pointer items-center gap-2 text-[13.5px] text-foreground select-none">
                              <input
                                type="checkbox"
                                className="size-3.5 accent-primary"
                                checked={resetClearGuide}
                                disabled={resettingFactory}
                                onChange={(e) => setResetClearGuide(e.target.checked)}
                              />
                              <span>{dCopy.settings.factoryResetClearGuide}</span>
                            </label>
                            <div className="flex items-center justify-end gap-2 pt-0.5">
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={resettingFactory}
                                onClick={() => {
                                  setResetConfirmOpen(false);
                                  setResetClearGuide(false);
                                }}
                              >
                                {dCopy.settings.cancelBtn}
                              </Button>
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                disabled={resettingFactory}
                                onClick={async () => {
                                  setResettingFactory(true);
                                  try {
                                    const next = await api.invoke("factoryReset", {
                                      clearGuide: resetClearGuide,
                                    });
                                    if (next) {
                                      setState(next);
                                      setDeviceNameDraft(next.settings?.deviceName || "");
                                      setCfHostDraft(next.settings?.cfAuthHostname || "");
                                      setCfPrefixDraft(deriveCfPrefix(next.settings));
                                      setSecretDraft(next.settings?.customSecretKey || "");
                                      setFrpDraft({
                                        frpServerAddr: next.settings?.frpServerAddr || "",
                                        frpServerPort: String(next.settings?.frpServerPort || 7000),
                                        frpAuthToken: next.settings?.frpAuthToken || "",
                                        frpProxyType: next.settings?.frpProxyType || "http",
                                        frpRemotePort: next.settings?.frpRemotePort || "",
                                        frpCustomDomain: next.settings?.frpCustomDomain || "",
                                        frpSubdomain: next.settings?.frpSubdomain || "",
                                        frpPublicUrl: next.settings?.frpPublicUrl || "",
                                      });
                                    }
                                    if (resetClearGuide) {
                                      setGuideText("");
                                      api
                                        .invoke("getGuide")
                                        .then((g) => {
                                          if (g) {
                                            setGuideText(g.content || "");
                                            if (g.preview) setGuidePreview(g.preview);
                                          }
                                        })
                                        .catch(() => {});
                                    }
                                    setResetConfirmOpen(false);
                                    setResetClearGuide(false);
                                    pushToast(dCopy.settings.factoryResetDoneToast);
                                  } catch (err) {
                                    pushToast(err?.message || String(err), true);
                                  } finally {
                                    setResettingFactory(false);
                                  }
                                }}
                              >
                                {resettingFactory
                                  ? dCopy.settings.factoryResetBusyBtn
                                  : dCopy.settings.factoryResetConfirmBtn}
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="flex flex-col gap-2.5 py-3">
                        <div className="flex items-center justify-between gap-4">
                          <span className="text-[14px] text-foreground">{dCopy.settings.uninstallLabel}</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="min-w-[104px] hover:border-destructive/60 hover:bg-destructive/10 hover:text-destructive"
                            disabled={resettingFactory || uninstallingApp}
                            onClick={() => {
                              if (state.mode === "dev") {
                                pushToast(dCopy.settings.uninstallDevBlockedToast, true);
                                return;
                              }
                              setResetConfirmOpen(false);
                              setUninstallConfirmOpen((prev) => !prev);
                            }}
                          >
                            {dCopy.settings.uninstallBtn}
                          </Button>
                        </div>
                        {uninstallConfirmOpen && (
                          <div className="flex flex-col gap-2.5 rounded-[2px] border border-destructive/35 bg-destructive/5 p-3">
                            <div className="flex flex-col gap-2">
                              <label
                                className={`flex cursor-pointer items-start gap-2.5 rounded-[2px] border px-2.5 py-2 text-[13.5px] transition-colors select-none ${
                                  !uninstallPurgeAll
                                    ? "border-primary bg-primary/10 text-foreground"
                                    : "border-border bg-card text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                <input
                                  type="radio"
                                  name="localmcp-uninstall-tier"
                                  className="mt-0.5 size-3.5 accent-primary"
                                  checked={!uninstallPurgeAll}
                                  disabled={uninstallingApp}
                                  onChange={() => setUninstallPurgeAll(false)}
                                />
                                <span>{dCopy.settings.uninstallStandardTitle}</span>
                              </label>
                              <label
                                className={`flex cursor-pointer items-start gap-2.5 rounded-[2px] border px-2.5 py-2 text-[13.5px] transition-colors select-none ${
                                  uninstallPurgeAll
                                    ? "border-destructive bg-destructive/10 text-foreground"
                                    : "border-border bg-card text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                <input
                                  type="radio"
                                  name="localmcp-uninstall-tier"
                                  className="mt-0.5 size-3.5 accent-destructive"
                                  checked={uninstallPurgeAll}
                                  disabled={uninstallingApp}
                                  onChange={() => setUninstallPurgeAll(true)}
                                />
                                <span>{dCopy.settings.uninstallPurgeTitle}</span>
                              </label>
                            </div>
                            <div className="flex items-center justify-end gap-2 pt-0.5">
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={uninstallingApp}
                                onClick={() => {
                                  setUninstallConfirmOpen(false);
                                  setUninstallPurgeAll(false);
                                }}
                              >
                                {dCopy.settings.cancelBtn}
                              </Button>
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                disabled={uninstallingApp}
                                onClick={async () => {
                                  setUninstallingApp(true);
                                  try {
                                    await api.invoke("uninstallApp", {
                                      purgeAllData: uninstallPurgeAll,
                                    });
                                    pushToast(dCopy.settings.uninstallStartedToast);
                                  } catch (err) {
                                    setUninstallingApp(false);
                                    pushToast(err?.message || String(err), true);
                                  }
                                }}
                              >
                                {uninstallingApp
                                  ? dCopy.settings.uninstallBusyBtn
                                  : dCopy.settings.uninstallConfirmBtn}
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </motion.section>
              )}
            </AnimatePresence>
          </div>

          <footer className="flex h-6 shrink-0 items-center justify-between border-t border-border bg-card/65 px-3.5 font-mono text-[13px] text-muted-foreground">
            <span ref={coordRef}>X:000 Y:000 // MCP.LOCAL</span>
            <span>
              v{state.updateInfo?.currentVersion || "0.1.1"} · {state.allowedRoots.length} ROOTS
            </span>
          </footer>
        </main>
      </div>

      {/* Remote Web Cockpit QR Modal */}
      <AnimatePresence>
        {remoteQrOpen && state.webUiUrl && (
          <motion.div
            key="remote-qr-backdrop"
            className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            onClick={() => setRemoteQrOpen(false)}
          >
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-label={UI_COPY.remoteModal.title}
              className="w-full max-w-[560px] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_24px_64px_-16px_rgba(0,0,0,0.72)]"
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={{ duration: 0.15 }}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="block h-[2px] w-full bg-[#e0ac42] dark:bg-[#dfb053]" />
              <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-5 py-3">
                <div className="flex min-w-0 items-baseline gap-2.5">
                  <span className="shrink-0 font-mono text-[13px] text-muted-foreground">
                    [ {UI_COPY.remoteModal.tag} ]
                  </span>
                  <span className="truncate text-[16px] font-semibold text-foreground">
                    {UI_COPY.remoteModal.title}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={UI_COPY.remoteModal.close}
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onClick={() => setRemoteQrOpen(false)}
                >
                  <X size={15} strokeWidth={1.9} />
                </button>
              </div>

              <div className="flex items-center gap-5 p-5">
                <div className="shrink-0 rounded-[3px] border border-border bg-white p-2 shadow-sm">
                  {remoteQrDataUri && (
                    <img
                      src={remoteQrDataUri}
                      alt={UI_COPY.remoteModal.qrAlt}
                      className="block size-[168px] select-none"
                      draggable={false}
                    />
                  )}
                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-3">
                  <p className="text-[14px] leading-relaxed text-muted-foreground">
                    {local ? UI_COPY.remoteModal.hintLocal : UI_COPY.remoteModal.hintTunnel}
                  </p>
                  <div className="rounded-[3px] border border-border bg-muted/45 px-3 py-2 font-mono text-[13px] break-all text-foreground select-text">
                    {state.webUiUrlMasked || state.webUiUrl}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <Button
                      type="button"
                      size="sm"
                      className="hg-accent-chip flex-1 font-semibold hover:opacity-90"
                      onClick={async () => {
                        await api.invoke("copyText", { text: state.webUiUrl });
                        setCopiedUiFlag(true);
                        pushToast(UI_COPY.remoteModal.copiedLink);
                        setTimeout(() => setCopiedUiFlag(false), 1600);
                      }}
                    >
                      {copiedUiFlag ? UI_COPY.remoteModal.copiedLink : UI_COPY.remoteModal.copyLink}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        api.invoke("openExternalUrl", { url: state.webUiUrl })
                      }
                    >
                      {UI_COPY.remoteModal.openBrowser}
                    </Button>
                  </div>
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Community Group QR Modal */}
      <AnimatePresence>
        {(manualCommunityOpen || state.communityPrompt?.shouldShow) && (
          <motion.div
            key="community-modal-backdrop"
            className="fixed inset-0 z-40 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={async () => {
              if (manualCommunityOpen) {
                setManualCommunityOpen(false);
              } else {
                const next = await api.invoke("respondCommunityPrompt", { action: "snooze" });
                if (next) setState(next);
              }
            }}
          >
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-label={dCopy.community.ariaLabel}
              className="w-full max-w-[560px] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_24px_64px_-16px_rgba(0,0,0,0.65)]"
              initial={{ opacity: 0, scale: 0.96, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={{ duration: 0.16 }}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="block h-[2px] w-full bg-[#e0ac42] dark:bg-[#dfb053]" />
              <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-5 py-3">
                <div className="flex min-w-0 items-baseline gap-2.5">
                  <span className="shrink-0 font-mono text-[13px] text-muted-foreground">
                    [ COMMUNITY ]
                  </span>
                  <span className="truncate text-[15px] font-semibold text-foreground">
                    {dCopy.community.title}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={dCopy.community.close}
                  title={manualCommunityOpen ? dCopy.community.close : dCopy.community.snoozeTitle}
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onClick={async () => {
                    if (manualCommunityOpen) {
                      setManualCommunityOpen(false);
                    } else {
                      const next = await api.invoke("respondCommunityPrompt", { action: "snooze" });
                      if (next) setState(next);
                    }
                  }}
                >
                  <X size={15} strokeWidth={1.9} />
                </button>
              </div>

              <div className="flex items-center gap-5 p-5">
                <div className="flex shrink-0 flex-col items-center gap-2">
                  <div className="overflow-hidden rounded-[3px] border border-border bg-[#22211e] p-1.5 shadow-sm">
                    <img
                      src={qqGroupQr}
                      alt={dCopy.community.ariaLabel}
                      className="block size-[152px] select-none object-cover"
                      draggable={false}
                    />
                  </div>
                  <span className="text-[13px] text-muted-foreground">{dCopy.community.scanHint}</span>
                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-3">
                  <div>
                    <div className="text-[15px] font-semibold tracking-tight text-foreground">
                      {state.communityPrompt?.totalToolCalls > 0 ? (
                        <>
                          {dCopy.community.callsPrefix}
                          <span className="font-mono text-[#b8821e] dark:text-[#dfb053]">
                            {state.communityPrompt.totalToolCalls.toLocaleString()}
                          </span>
                          {dCopy.community.callsSuffix}
                        </>
                      ) : (
                        dCopy.community.welcomeTitle
                      )}
                    </div>
                    <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted-foreground">
                      {dCopy.community.desc}
                    </p>
                  </div>

                  <div className="divide-y divide-border rounded-[3px] border border-border bg-muted/25 px-3 text-[13.5px]">
                    <div className="flex h-9 items-center justify-between gap-2">
                      <span className="text-muted-foreground">{dCopy.community.qqLabel}</span>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-medium text-foreground">
                          {state.communityPrompt?.qqGroup || AUTHOR_QQ_GROUP}
                        </span>
                        <button
                          type="button"
                          className="cursor-pointer text-[13px] text-muted-foreground hover:text-foreground"
                          onClick={async () => {
                            const grp = state.communityPrompt?.qqGroup || AUTHOR_QQ_GROUP;
                            await api.invoke("copyText", { text: grp });
                            pushToast(dCopy.settings.copiedQqToast.replace("{val}", grp));
                          }}
                        >
                          {dCopy.settings.copyBtn}
                        </button>
                      </div>
                    </div>
                    <div className="flex h-9 items-center justify-between gap-2">
                      <span className="text-muted-foreground">{dCopy.community.wechatLabel}</span>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-medium text-foreground">
                          {AUTHOR_WECHAT}
                        </span>
                        <button
                          type="button"
                          className="cursor-pointer text-[13px] text-muted-foreground hover:text-foreground"
                          onClick={async () => {
                            await api.invoke("copyText", { text: AUTHOR_WECHAT });
                            pushToast(dCopy.settings.copiedWechatToast.replace("{val}", AUTHOR_WECHAT));
                          }}
                        >
                          {dCopy.settings.copyBtn}
                        </button>
                      </div>
                    </div>
                    <div className="flex h-9 items-center justify-between gap-2">
                      <span className="text-muted-foreground">{dCopy.community.authorLabel}</span>
                      <span className="truncate font-mono text-[13px] text-foreground">
                        Tong Li (QuietPhoenix)
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border bg-muted/25 px-5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={async () => {
                      const grp = state.communityPrompt?.qqGroup || AUTHOR_QQ_GROUP;
                      await api.invoke("copyText", { text: grp });
                      pushToast(dCopy.settings.copiedQqToast.replace("{val}", grp));
                      if (manualCommunityOpen) {
                        setManualCommunityOpen(false);
                      } else {
                        const next = await api.invoke("respondCommunityPrompt", {
                          action: "snooze",
                        });
                        if (next) setState(next);
                      }
                    }}
                  >
                    {dCopy.community.copyQqBtn}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      setManualCommunityOpen(false);
                      setView("settings");
                      if (state.communityPrompt?.shouldShow) {
                        const next = await api.invoke("respondCommunityPrompt", {
                          action: "snooze",
                        });
                        if (next) setState(next);
                      }
                    }}
                  >
                    {dCopy.community.moreContactBtn}
                  </Button>
                </div>
                {manualCommunityOpen ? (
                  <button
                    type="button"
                    className="cursor-pointer whitespace-nowrap text-[13.5px] text-muted-foreground transition-colors hover:text-foreground"
                    onClick={() => setManualCommunityOpen(false)}
                  >
                    {dCopy.community.close}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="cursor-pointer whitespace-nowrap text-[13.5px] text-muted-foreground transition-colors hover:text-foreground"
                    onClick={async () => {
                      const next = await api.invoke("respondCommunityPrompt", {
                        action: "dismiss",
                      });
                      if (next) setState(next);
                      pushToast(dCopy.community.dismissedToast);
                    }}
                  >
                    {dCopy.community.dismissBtn}
                  </button>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <div
        className="pointer-events-none fixed right-4 bottom-5 z-50 flex flex-col items-end gap-2"
        aria-live="polite"
      >
        <AnimatePresence>
          {toasts.map((t) => (
            <motion.div
              key={t.id}
              className={`rounded-[3px] border px-3.5 py-2 text-[13.5px] font-medium shadow-md ${
                t.isError
                  ? "border-destructive bg-destructive text-white"
                  : "border-[#e0ac42] bg-card text-foreground dark:border-[#dfb053] dark:bg-[#1d1b18] dark:text-[#f2efe9]"
              }`}
              initial={{ opacity: 0, x: 10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 10 }}
              transition={{ duration: 0.14 }}
            >
              {t.message}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}
