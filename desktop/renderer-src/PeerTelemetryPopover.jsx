import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { RefreshCw, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ICON_STROKE } from "@/lib/icons";

export function PeerSignalBars({ online, rttMs = null, className = "" }) {
  const numRtt = typeof rttMs === "number" && Number.isFinite(rttMs) ? rttMs : null;
  let activeBars = 0;
  let tone = "text-amber-500";
  if (online) {
    if (numRtt === null || numRtt <= 35) {
      activeBars = 3;
      tone = "text-emerald-500";
    } else if (numRtt <= 120) {
      activeBars = 2;
      tone = "text-amber-500";
    } else {
      activeBars = 1;
      tone = "text-amber-500";
    }
  } else {
    activeBars = 1;
    tone = "text-amber-500";
  }

  return (
    <svg
      aria-hidden="true"
      width="14"
      height="12"
      viewBox="0 0 14 12"
      fill="none"
      className={`shrink-0 ${className}`}
    >
      <rect
        x="1"
        y="7.5"
        width="2.5"
        height="3.5"
        rx="0.5"
        className={activeBars >= 1 ? `fill-current ${tone}` : "fill-muted-foreground/30"}
      />
      <rect
        x="5.75"
        y="4.5"
        width="2.5"
        height="6.5"
        rx="0.5"
        className={activeBars >= 2 ? `fill-current ${tone}` : "fill-muted-foreground/30"}
      />
      <rect
        x="10.5"
        y="1"
        width="2.5"
        height="10"
        rx="0.5"
        className={activeBars >= 3 ? `fill-current ${tone}` : "fill-muted-foreground/30"}
      />
    </svg>
  );
}

export function formatPeerUptime(connectedAt, nowMs = Date.now()) {
  const start = Number(connectedAt || 0);
  if (!Number.isFinite(start) || start <= 0) return "--:--:--";
  const totalSec = Math.max(0, Math.floor((nowMs - start) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

export function formatPeerChannel(peer, copy = {}) {
  const tier = String(peer?.tier || "").trim().toLowerCase();
  if (tier === "lan") return copy.telemetryChannelLan || "Encrypted LAN Direct";
  if (tier === "ipv6") return copy.telemetryChannelIpv6 || "Encrypted IPv6 Direct";
  if (tier === "p2p_udp") return copy.telemetryChannelP2p || "Encrypted P2P Direct";
  if (tier === "relay") return copy.telemetryChannelRelay || "Encrypted Relay";
  const isDirect = peer?.transportMode === "direct" || (peer?.transportMode !== "relay" && Boolean(peer?.directLan));
  return isDirect ? copy.telemetryChannelLan || "Encrypted LAN Direct" : copy.telemetryChannelRelay || "Encrypted Relay";
}

export function formatPeerBandwidth(bps) {
  const bytesPerSec = Number(bps || 0);
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0.0 Kbps";
  const kbps = (bytesPerSec * 8) / 1000;
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(2)} Mbps`;
  return `${kbps.toFixed(1)} Kbps`;
}

export function extractFirstLanIp(endpoints) {
  const list =
    Array.isArray(endpoints?.directLanAddresses) && endpoints.directLanAddresses.length > 0
      ? endpoints.directLanAddresses
      : Array.isArray(endpoints?.lanAddresses)
        ? endpoints.lanAddresses
        : [];
  for (const item of list) {
    const raw = String(item || "").trim();
    if (!raw) continue;
    const ip = raw.replace(/^https?:\/\//i, "").split(":")[0];
    if (ip && !ip.startsWith("198.18.") && !ip.startsWith("198.19.")) return ip;
  }
  return "";
}

export function formatPeerSystemLabel(peer) {
  if (peer?.osLabel) return String(peer.osLabel);
  const plat = String(peer?.platform || "").trim().toLowerCase();
  const base =
    plat === "darwin" || plat === "mac" || plat === "macos"
      ? "macOS"
      : plat === "win32" || plat === "windows"
        ? "Windows"
        : plat === "linux"
          ? "Linux"
          : plat || "--";
  if (peer?.arch && base !== "--") return `${base} (${peer.arch})`;
  return base;
}

function TelemetryRow({ label, value, mono = false, testAttr = null }) {
  return (
    <div className="grid grid-cols-[92px_minmax(0,1fr)] items-baseline gap-x-2 text-[13px] leading-snug">
      <span className="truncate text-muted-foreground">{label}</span>
      <span
        {...(testAttr ? { [testAttr]: "true" } : {})}
        className={`truncate text-foreground ${mono ? "font-mono tabular-nums" : "font-medium"}`}
      >
        {value}
      </span>
    </div>
  );
}

export function PeerTelemetryPopover({
  open,
  anchorRect,
  peers = [],
  selfEndpoints = null,
  copy = {},
  onPingPeer,
  onOpenManager,
  onMouseEnter,
  onMouseLeave,
}) {
  const [selectedId, setSelectedId] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [probingId, setProbingId] = useState("");

  useEffect(() => {
    if (!open || peers.length === 0) return;
    setSelectedId((prev) => {
      if (prev && peers.some((p) => p.deviceId === prev)) return prev;
      const firstOnline = peers.find((p) => p?.online || p?.status === "online");
      return (firstOnline || peers[0]).deviceId;
    });
  }, [open, peers]);

  useEffect(() => {
    if (!open) return undefined;
    setNowMs(Date.now());
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [open]);

  const activeDeviceIdForPoll = (peers.find((p) => p.deviceId === selectedId) || peers[0])?.deviceId || "";
  const activeOnlineForPoll = Boolean(
    (peers.find((p) => p.deviceId === selectedId) || peers[0])?.online ||
      (peers.find((p) => p.deviceId === selectedId) || peers[0])?.status === "online"
  );
  useEffect(() => {
    if (!open || !activeDeviceIdForPoll || !activeOnlineForPoll || typeof onPingPeer !== "function") {
      return undefined;
    }
    const timer = setInterval(() => {
      void onPingPeer(activeDeviceIdForPoll);
    }, 3000);
    return () => clearInterval(timer);
  }, [open, activeDeviceIdForPoll, activeOnlineForPoll, onPingPeer]);

  if (!open || !anchorRect || peers.length === 0) return null;

  const activePeer = peers.find((p) => p.deviceId === selectedId) || peers[0];
  if (!activePeer) return null;

  const isOnline = Boolean(activePeer.online || activePeer.status === "online");
  const rttMs = typeof activePeer.rttMs === "number" && Number.isFinite(activePeer.rttMs) ? activePeer.rttMs : null;
  const jitterMs =
    typeof activePeer.jitterMs === "number" && Number.isFinite(activePeer.jitterMs) ? activePeer.jitterMs : null;
  const rttText = isOnline
    ? rttMs !== null
      ? `${rttMs} ms`
      : "-- ms"
    : copy.statusReconnecting || "Waiting";
  const rttTone = !isOnline
    ? "text-amber-500"
    : rttMs === null || rttMs <= 35
      ? "text-emerald-500"
      : "text-amber-500";
  const channelText = formatPeerChannel(activePeer, copy);
  const remoteIp = activePeer.remoteAddress || extractFirstLanIp(activePeer.endpoints) || "--";
  const localIp = activePeer.localAddress || extractFirstLanIp(selfEndpoints) || "--";
  const lossText =
    typeof activePeer.packetLossPct === "number" && Number.isFinite(activePeer.packetLossPct)
      ? `${activePeer.packetLossPct.toFixed(1)}%`
      : isOnline
        ? "0.0%"
        : "--";
  const jitterText = isOnline ? (jitterMs !== null ? `${jitterMs} ms` : "0 ms") : "--";
  const bwText = isOnline ? formatPeerBandwidth(activePeer.bandwidthBps) : "--";
  const rpcText = isOnline ? String(Number(activePeer.rpcCount || 0)) : "--";
  const versionText = activePeer.version ? `v${String(activePeer.version).replace(/^v/i, "")}` : "--";
  const systemText = formatPeerSystemLabel(activePeer);
  const uptimeText = isOnline && activePeer.connectedAt ? formatPeerUptime(activePeer.connectedAt, nowMs) : "";

  const popWidth = 282;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1060;
  const left = Math.max(12, Math.min(anchorRect.right - popWidth, vw - popWidth - 12));
  const top = Math.max(12, anchorRect.bottom + 6);

  const handleProbe = async () => {
    if (!onPingPeer || probingId) return;
    setProbingId(activePeer.deviceId);
    try {
      await onPingPeer(activePeer.deviceId);
    } finally {
      setProbingId("");
    }
  };

  return createPortal(
    <div
      data-peer-telemetry-popover="true"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={{ position: "fixed", left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, width: `${popWidth}px` }}
      className="z-[90] rounded-[2px] border border-border bg-card text-foreground shadow-lg"
    >
      {peers.length > 1 && (
        <div className="flex items-center gap-1 overflow-x-auto border-b border-border/80 bg-muted/25 px-3 py-1.5">
          {peers.map((p) => {
            const pOnline = Boolean(p.online || p.status === "online");
            const active = p.deviceId === activePeer.deviceId;
            return (
              <button
                key={p.deviceId}
                type="button"
                data-peer-telemetry-tab={p.deviceId}
                onClick={() => setSelectedId(p.deviceId)}
                className={`inline-flex h-7 max-w-[126px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[2px] border px-2 text-[13px] font-medium transition-colors ${
                  active
                    ? "border-primary bg-primary/12 text-foreground"
                    : "border-transparent bg-transparent text-muted-foreground hover:border-border hover:text-foreground"
                }`}
              >
                <span className={`size-2 shrink-0 rounded-full ${pOnline ? "bg-emerald-500" : "bg-amber-500"}`} />
                <span className="truncate">{p.alias || p.hostname || p.deviceId}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* UU Remote style header: signal bars + 网络延时：X ms + uptime */}
      <div className="flex min-h-[40px] items-center justify-between gap-2 border-b border-border/80 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <PeerSignalBars online={isOnline} rttMs={rttMs} />
          <span className="shrink-0 text-[13px] font-medium text-foreground">
            {copy.telemetryLatency || "Latency"}:
          </span>
          <span data-peer-telemetry-rtt="true" className={`shrink-0 font-mono text-[13px] font-semibold tabular-nums ${rttTone}`}>
            {rttText}
          </span>
        </div>
        {uptimeText && (
          <span data-peer-telemetry-uptime="true" className="shrink-0 font-mono text-[13px] tabular-nums text-muted-foreground">
            {uptimeText}
          </span>
        )}
      </div>

      {/* Group 1: Real-time link quality (UU Remote top metrics block) */}
      <div className="space-y-1.5 border-b border-border/70 px-4 py-2.5">
        <TelemetryRow label={copy.telemetryJitter || "Jitter"} value={jitterText} mono />
        <TelemetryRow label={copy.telemetryBandwidth || "Bandwidth"} value={bwText} mono />
        <TelemetryRow label={copy.telemetryLoss || "Packet Loss"} value={lossText} mono />
        <TelemetryRow label={copy.telemetryCalls || "Tool Calls"} value={rpcText} mono />
      </div>

      {/* Group 2: Channel & endpoint info (UU Remote middle block) */}
      <div className="space-y-1.5 px-4 py-2.5">
        <TelemetryRow label={copy.telemetryChannel || "Channel"} value={channelText} testAttr="data-peer-telemetry-channel" />
        <TelemetryRow label={copy.telemetryRemoteIp || "Peer IP"} value={remoteIp} mono />
        <TelemetryRow label={copy.telemetryLocalIp || "Local IP"} value={localIp} mono />
        <TelemetryRow label={copy.telemetryVersion || "Version"} value={versionText} mono />
        <TelemetryRow label={copy.telemetrySystem || "System"} value={systemText} />
      </div>

      {/* Footer actions */}
      <div className="flex items-center gap-2 border-t border-border/80 px-3.5 py-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={Boolean(probingId)}
          data-peer-telemetry-ping={activePeer.deviceId}
          onClick={() => void handleProbe()}
          className="h-8 flex-1 gap-1.5 rounded-[2px] px-2 text-[13px]"
        >
          <RefreshCw size={13} strokeWidth={ICON_STROKE} className={probingId ? "animate-spin" : ""} />
          <span className="truncate">
            {probingId
              ? copy.telemetryPingingBtn || "Testing…"
              : isOnline
                ? copy.telemetryPingBtn || "Test Latency"
                : copy.telemetryReconnectBtn || "Reconnect"}
          </span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-peer-telemetry-manage="true"
          onClick={() => onOpenManager?.()}
          className="h-8 flex-1 gap-1.5 rounded-[2px] px-2 text-[13px]"
        >
          <Settings2 size={13} strokeWidth={ICON_STROKE} />
          <span className="truncate">{copy.telemetryManageBtn || "Manage"}</span>
        </Button>
      </div>
    </div>,
    document.body
  );
}
