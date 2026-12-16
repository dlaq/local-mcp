import React, { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

const COPY = {
  zh: {
    label: "设备图标",
    customBtn: "自定义",
    presets: {
      default: "默认",
      windows: "Win",
      mac: "Mac",
      linux: "Linux",
      server: "服务器",
      cloud: "云端",
    },
  },
  en: {
    label: "Device Icon",
    customBtn: "Custom",
    presets: {
      default: "Default",
      windows: "Win",
      mac: "Mac",
      linux: "Linux",
      server: "Server",
      cloud: "Cloud",
    },
  },
  ja: {
    label: "デバイスアイコン",
    customBtn: "カスタム",
    presets: {
      default: "既定",
      windows: "Win",
      mac: "Mac",
      linux: "Linux",
      server: "サーバー",
      cloud: "クラウド",
    },
  },
};

function resolveLang(langPref) {
  const raw = String(langPref || "auto").trim().toLowerCase();
  const check = raw === "auto" ? String(navigator?.language || "zh").toLowerCase() : raw;
  if (check.startsWith("ja")) return "ja";
  if (check.startsWith("en")) return "en";
  return "zh";
}

export function DeviceIconPicker({ lang = "auto" }) {
  const t = COPY[resolveLang(lang)] || COPY.zh;
  const [iconState, setIconState] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    window.mcpDesktop
      ?.invoke?.("getDeviceIcon")
      .then((res) => {
        if (active && res) setIconState(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  async function handlePreset(presetId) {
    if (busy) return;
    setBusy(true);
    try {
      const next = await window.mcpDesktop?.invoke?.("setDeviceIconPreset", { presetId });
      if (next) setIconState(next);
    } catch {
      // keep previous icon on error
    } finally {
      setBusy(false);
    }
  }

  async function handleUpload() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await window.mcpDesktop?.invoke?.("pickCustomDeviceIcon");
      if (res && !res.canceled && res.icon) {
        setIconState(res.icon);
      }
    } catch {
      // keep previous icon on error
    } finally {
      setBusy(false);
    }
  }

  const activeId = iconState?.presetId || "default";
  const presets = iconState?.presets || [];
  const isCustom = activeId === "custom";

  return (
    <div className="flex h-12 items-center justify-between gap-3">
      <span className="text-[14px] text-foreground">{t.label}</span>
      <div className="inline-grid h-8 shrink-0 grid-cols-[repeat(6,32px)_64px] items-center rounded-[2px] border border-border bg-muted/40 p-0.5">
        {presets.map((p) => {
          const selected = activeId === p.id;
          const title = t.presets[p.id] || p.id;
          return (
            <Button
              key={p.id}
              type="button"
              variant={selected ? "default" : "ghost"}
              size="xs"
              disabled={busy}
              title={title}
              aria-label={title}
              className="h-full w-full px-0"
              onClick={() => handlePreset(p.id)}
            >
              <img
                src={p.previewDataUrl}
                alt={title}
                className="h-4 w-4 rounded-[2px] object-cover"
              />
            </Button>
          );
        })}
        <Button
          type="button"
          variant={isCustom ? "default" : "ghost"}
          size="xs"
          disabled={busy}
          className="col-start-7 h-full w-full overflow-hidden px-1"
          onClick={handleUpload}
        >
          {t.customBtn}
        </Button>
      </div>
    </div>
  );
}
