import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ICON_CLS, ICON_SIZE, ICON_STROKE, ICON_STROKE_CHECK } from "@/lib/icons";
import { PeerSignalBars, formatPeerChannel, formatPeerSystemLabel } from "./PeerTelemetryPopover.jsx";

export function PeerManagerModal({
  open,
  onClose,
  peersState,
  dCopy,
  pushToast,
  onRefresh,
  onLeaseDiscovery,
  onStopDiscovery,
  onRequestLanPair,
  onApproveLanPair,
  onCreateInvite,
  onJoinUri,
  onUpdatePeer,
  onRemovePeer,
  onPingPeer,
}) {
  const copy = dCopy?.peers || {};
  const [invitePerm, setInvitePerm] = useState("full");
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [joinInput, setJoinInput] = useState("");
  const [joining, setJoining] = useState(false);
  const [requestedIds, setRequestedIds] = useState(() => new Set());
  const [editingId, setEditingId] = useState("");
  const [editingAlias, setEditingAlias] = useState("");
  const [busyId, setBusyId] = useState("");

  const callbacksRef = useRef({
    onRefresh,
    onLeaseDiscovery,
    onStopDiscovery,
    onClose,
  });
  callbacksRef.current = { onRefresh, onLeaseDiscovery, onStopDiscovery, onClose };
  const activeLeaseSessionRef = useRef(false);

  useEffect(() => {
    if (!open) return undefined;
    activeLeaseSessionRef.current = true;
    void callbacksRef.current.onLeaseDiscovery?.();
    void callbacksRef.current.onRefresh?.();

    const leaseTimer = setInterval(() => {
      void callbacksRef.current.onLeaseDiscovery?.();
    }, 8000);
    const pollTimer = setInterval(() => {
      void callbacksRef.current.onRefresh?.();
    }, 2500);

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        callbacksRef.current.onClose?.();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      clearInterval(leaseTimer);
      clearInterval(pollTimer);
      window.removeEventListener("keydown", onKeyDown);
      if (activeLeaseSessionRef.current) {
        activeLeaseSessionRef.current = false;
        void callbacksRef.current.onStopDiscovery?.();
      }
    };
  }, [open]);

  if (!open) return null;

  const peersList = Array.isArray(peersState?.peers)
    ? peersState.peers
    : Array.isArray(peersState?.devices)
    ? peersState.devices
    : [];
  const discovery = peersState?.discovery || {};
  const nearbyList = Array.isArray(discovery.nearby)
    ? discovery.nearby
    : Array.isArray(discovery.nearbyPeers)
    ? discovery.nearbyPeers
    : [];
  const pendingRequests = Array.isArray(discovery.pendingRequests) ? discovery.pendingRequests : [];
  const isTempTunnel = Boolean(peersState?.isTemporaryTunnel);
  const pairedIdSet = new Set(peersList.map((p) => p?.deviceId).filter(Boolean));

  const handleCopyInvite = async () => {
    if (creatingInvite) return;
    setCreatingInvite(true);
    try {
      const res = await onCreateInvite?.(invitePerm);
      const uri = String(res?.uri || res?.pairingCode || res?.shortCode || "").trim();
      if (!res?.ok || !uri) {
        pushToast?.(res?.error || copy.copyFailedToast || "Failed", true);
        return;
      }
      try {
        await navigator.clipboard.writeText(uri);
      } catch {}
      setCopiedInvite(true);
      pushToast?.(copy.copiedInviteBtn || "Copied");
      setTimeout(() => setCopiedInvite(false), 1800);
    } catch (err) {
      pushToast?.(err?.message || copy.copyFailedToast || "Failed", true);
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleJoinSubmit = async (e) => {
    e?.preventDefault?.();
    const raw = joinInput.trim();
    if (!raw || joining) return;
    setJoining(true);
    try {
      const res = await onJoinUri?.(raw);
      if (!res?.ok) {
        pushToast?.(res?.error || copy.joinFailedToast || "Failed", true);
        return;
      }
      setJoinInput("");
      const name = res?.peer?.alias || res?.peer?.hostname || res?.peer?.deviceId || "";
      pushToast?.((copy.pairedToast || "Paired {name}").replace("{name}", name));
      await callbacksRef.current.onRefresh?.();
    } catch (err) {
      pushToast?.(err?.message || copy.joinFailedToast || "Failed", true);
    } finally {
      setJoining(false);
    }
  };

  const handleLanRequest = async (dev) => {
    const devId = String(dev?.deviceId || dev?.hubId || "").trim();
    if (!devId || busyId) return;
    setBusyId(devId);
    try {
      const res = await onRequestLanPair?.(devId);
      if (res?.ok) {
        setRequestedIds((prev) => {
          const next = new Set(prev);
          next.add(devId);
          return next;
        });
        const name = dev?.displayName || dev?.hostname || devId;
        pushToast?.((copy.requestSentToast || "Sent {name}").replace("{name}", name));
      } else {
        pushToast?.(res?.error || copy.joinFailedToast || "Failed", true);
      }
    } finally {
      setBusyId("");
    }
  };

  const commitAlias = async (peer) => {
    const devId = peer?.deviceId;
    const clean = editingAlias.trim();
    if (!devId || !clean || busyId) {
      setEditingId("");
      return;
    }
    setBusyId(devId);
    try {
      const res = await onUpdatePeer?.(devId, { alias: clean });
      if (res?.ok) {
        pushToast?.((copy.updatedToast || "Updated {name}").replace("{name}", clean));
      } else if (res?.error) {
        pushToast?.(res.error, true);
      }
      setEditingId("");
    } finally {
      setBusyId("");
    }
  };

  const handlePermissionSwitch = async (peer, nextPerm) => {
    const devId = peer?.deviceId;
    if (!devId || busyId || peer.permission === nextPerm) return;
    setBusyId(devId);
    try {
      const res = await onUpdatePeer?.(devId, { permission: nextPerm });
      if (res?.ok) {
        const name = peer?.alias || peer?.hostname || devId;
        pushToast?.((copy.updatedToast || "Updated {name}").replace("{name}", name));
      } else if (res?.error) {
        pushToast?.(res.error, true);
      }
    } finally {
      setBusyId("");
    }
  };

  const handleRemove = async (peer) => {
    const devId = peer?.deviceId;
    if (!devId || busyId) return;
    setBusyId(devId);
    try {
      const res = await onRemovePeer?.(devId);
      if (res?.ok) {
        const name = peer?.alias || peer?.hostname || devId;
        pushToast?.((copy.removedToast || "Removed {name}").replace("{name}", name));
      } else if (res?.error) {
        pushToast?.(res.error, true);
      }
    } finally {
      setBusyId("");
    }
  };

  return (
    <div
      data-peer-manager-backdrop="true"
      className="hg-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={copy.modalTitle || "Device Collaboration"}
        data-peer-manager-dialog="true"
        className="hg-modal-card flex h-[min(560px,calc(100vh-32px))] max-h-[calc(100vh-32px)] w-full max-w-[600px] flex-col overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
      >
        <span className="block h-[2px] w-full shrink-0 bg-[#e0ac42] dark:bg-[#dfb053]" />
        <div className="hg-hatch flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0 font-mono text-[13px] font-semibold text-muted-foreground">
              [ {copy.modalTag || "01 // PEERS"} ]
            </span>
            <span className="truncate text-[15px] font-semibold text-foreground">
              {copy.modalTitle || "Device Collaboration"}
            </span>
          </div>
          <button
            type="button"
            data-peer-modal-close="true"
            aria-label={copy.closeBtn || "Close"}
            title={copy.closeBtn || "Close"}
            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onClick={() => onClose?.()}
          >
            <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto [scrollbar-gutter:stable] px-5 py-4">
          {pendingRequests.length > 0 && (
            <div className="space-y-2">
              {pendingRequests.map((req) => {
                const name = req.displayName || req.hostname || req.deviceId || "Device";
                return (
                  <div
                    key={req.requestId}
                    data-peer-modal-request={req.requestId}
                    className="flex items-center justify-between gap-3 rounded-[2px] border border-[#e0ac42]/50 bg-[#e0ac42]/10 px-3 py-2.5 dark:border-[#dfb053]/45 dark:bg-[#dfb053]/10"
                  >
                    <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                      {(copy.incomingRequestText || "{name}").replace("{name}", name)}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 rounded-[2px] px-2.5 text-[13px]"
                        onClick={() => void onApproveLanPair?.(req.requestId, false, name)}
                      >
                        {copy.declineBtn || "Decline"}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className="hg-accent-btn h-8 rounded-[2px] border border-foreground/15 px-3 text-[13px] font-semibold"
                        onClick={() => void onApproveLanPair?.(req.requestId, true, name)}
                      >
                        {copy.allowBtn || "Allow"}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* 1. Paired Devices List (primary focus at top when linked devices exist) */}
          {peersList.length > 0 && (
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[14px] font-semibold text-foreground">
                  {copy.pairedTitle}
                </span>
                <span className="font-mono text-[13px] tabular-nums text-muted-foreground">
                  {peersList.length}
                </span>
              </div>

              <div className="space-y-2">
                {peersList.map((peer) => {
                  const devId = peer.deviceId;
                  const alias = peer.alias || peer.hostname || devId;
                  const isOnline = Boolean(peer.online || peer.status === "online");
                  const isDirect = peer.transportMode === "direct" || (peer.transportMode !== "relay" && Boolean(peer.directLan));
                  const perm = peer.permission === "readonly" ? "readonly" : "full";
                  const isEditing = editingId === devId;
                  const rttMs = typeof peer.rttMs === "number" && Number.isFinite(peer.rttMs) ? peer.rttMs : null;
                  const lossPct =
                    typeof peer.packetLossPct === "number" && Number.isFinite(peer.packetLossPct)
                      ? peer.packetLossPct
                      : 0;
                  const metaParts = [];
                  if (isOnline) {
                    metaParts.push(formatPeerChannel(peer, copy));
                    if (peer.remoteAddress) metaParts.push(peer.remoteAddress);
                    if (lossPct > 0) metaParts.push(`${copy.telemetryLoss || "Loss"} ${lossPct.toFixed(1)}%`);
                  }
                  const sysLabel = formatPeerSystemLabel(peer);
                  if (sysLabel && sysLabel !== "--") metaParts.push(sysLabel);

                  return (
                    <div
                      key={devId}
                      data-peer-row={devId}
                      className="rounded-[2px] border border-border bg-card px-3 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          {isEditing ? (
                            <div className="flex min-w-0 flex-1 items-center gap-1.5">
                              <Input
                                type="text"
                                autoFocus
                                data-peer-alias-input={devId}
                                value={editingAlias}
                                onChange={(e) => setEditingAlias(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    void commitAlias(peer);
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    setEditingId("");
                                  }
                                }}
                                className="h-8 min-w-0 flex-1 rounded-[2px] text-[13px]"
                              />
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-peer-alias-save={devId}
                                className="h-8 shrink-0 rounded-[2px] px-2.5 text-[13px]"
                                onClick={() => void commitAlias(peer)}
                              >
                                {copy.saveBtn}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-8 shrink-0 rounded-[2px] px-2 text-[13px]"
                                onClick={() => setEditingId("")}
                              >
                                {copy.cancelBtn}
                              </Button>
                            </div>
                          ) : (
                            <>
                              <span
                                title={alias}
                                className="truncate text-[13px] font-medium text-foreground"
                              >
                                {alias}
                              </span>
                              <button
                                type="button"
                                data-peer-rename={devId}
                                aria-label={copy.editAliasTitle}
                                title={copy.editAliasTitle}
                                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
                                onClick={() => {
                                  setEditingId(devId);
                                  setEditingAlias(alias);
                                }}
                              >
                                <Pencil size={13} strokeWidth={ICON_STROKE} />
                              </button>
                            </>
                          )}
                        </div>

                        {!isEditing && (
                          <div className="flex shrink-0 items-center gap-2">
                            <span
                              data-peer-status={isOnline ? "online" : "reconnecting"}
                              data-peer-link={isDirect ? "direct" : "relay"}
                              className="inline-flex shrink-0 items-center gap-1.5"
                            >
                              <PeerSignalBars online={isOnline} rttMs={rttMs} />
                              {isOnline ? (
                                <span
                                  data-peer-rtt={devId}
                                  className={`font-mono text-[13px] tabular-nums ${
                                    rttMs === null || rttMs <= 35 ? "text-emerald-500" : "text-amber-500"
                                  }`}
                                >
                                  {rttMs !== null ? `${rttMs} ms` : copy.statusOnline}
                                </span>
                              ) : (
                                <span className="text-[13px] text-amber-500">
                                  {copy.statusReconnecting}
                                </span>
                              )}
                            </span>
                            <div
                              role="group"
                              aria-label={copy.permLabel}
                              className="inline-flex h-8 items-center rounded-[2px] border border-border bg-muted/40 p-0.5"
                            >
                              {[
                                ["full", copy.permFull],
                                ["readonly", copy.permReadonly],
                              ].map(([val, label]) => (
                                <button
                                  key={val}
                                  type="button"
                                  data-peer-perm={`${devId}:${val}`}
                                  disabled={busyId === devId}
                                  onClick={() => void handlePermissionSwitch(peer, val)}
                                  className={`h-full cursor-pointer rounded-[2px] px-2 text-[13px] font-medium transition-colors ${
                                    perm === val
                                      ? "bg-primary text-primary-foreground"
                                      : "text-muted-foreground hover:text-foreground"
                                  }`}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busyId === devId}
                              data-peer-remove={devId}
                              aria-label={copy.removeBtn}
                              title={copy.removeBtn}
                              className="size-8 shrink-0 rounded-[2px] p-0 text-muted-foreground hover:bg-destructive/12 hover:text-destructive"
                              onClick={() => void handleRemove(peer)}
                            >
                              <Trash2 size={14} strokeWidth={ICON_STROKE} />
                            </Button>
                          </div>
                        )}
                      </div>
                      {!isEditing && metaParts.length > 0 && (
                        <div
                          data-peer-telemetry-line={devId}
                          className="mt-1.5 truncate font-mono text-[13px] tabular-nums text-muted-foreground"
                        >
                          {metaParts.join(" · ")}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 2. Nearby LAN Discovery (compact header when idle; rows expand on discovery) */}
          <section className={`space-y-2 ${peersList.length > 0 ? "border-t border-border pt-4" : ""}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[14px] font-semibold text-foreground">
                {copy.nearbyTitle}
              </span>
              <span
                data-peer-discovery-status={discovery.active ? "active" : "idle"}
                className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground"
              >
                <span
                  className={`size-2 shrink-0 rounded-full ${
                    discovery.active ? "bg-emerald-500 animate-pulse" : "bg-muted-foreground/40"
                  }`}
                />
                <span>{copy.nearbyScanning}</span>
              </span>
            </div>

            {nearbyList.length > 0 && (
              <div className="space-y-1.5">
                {nearbyList.map((dev) => {
                  const devId = dev.deviceId || dev.hubId;
                  const alreadyPaired = Boolean(dev.paired || pairedIdSet.has(devId));
                  const alreadySent = requestedIds.has(devId);
                  const displayName = dev.displayName || dev.hostname || devId;
                  return (
                    <div
                      key={devId}
                      data-peer-nearby-row={devId}
                      className="flex items-center justify-between gap-2.5 rounded-[2px] border border-border bg-card px-3 py-2"
                    >
                      <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                        {displayName}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant={alreadyPaired ? "ghost" : "outline"}
                        disabled={alreadyPaired || alreadySent || busyId === devId}
                        data-peer-lan-pair={devId}
                        className="h-8 shrink-0 rounded-[2px] px-3 text-[13px]"
                        onClick={() => void handleLanRequest(dev)}
                      >
                        {alreadyPaired
                          ? copy.pairedBadge
                          : alreadySent
                          ? copy.requestedBtn
                          : copy.requestPairBtn}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 3. Cross-network Invite & Paste Join */}
          <section className="space-y-2.5 border-t border-border pt-4">
            <span className="block text-[14px] font-semibold text-foreground">
              {copy.inviteTitle}
            </span>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-peer-copy-invite="true"
                disabled={creatingInvite}
                className="h-8 shrink-0 gap-1.5 rounded-[2px] px-3 text-[13px] font-medium"
                onClick={() => void handleCopyInvite()}
              >
                {copiedInvite ? (
                  <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE_CHECK} className="text-emerald-500" />
                ) : (
                  <Copy size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                )}
                <span>{copiedInvite ? copy.copiedInviteBtn : copy.copyInviteBtn}</span>
              </Button>
              <div
                role="group"
                aria-label={copy.invitePermLabel}
                className="inline-flex h-8 shrink-0 items-center rounded-[2px] border border-border bg-muted/40 p-0.5"
              >
                {[
                  ["full", copy.permFull],
                  ["readonly", copy.permReadonly],
                ].map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setInvitePerm(val)}
                    className={`h-full cursor-pointer rounded-[2px] px-2.5 text-[13px] font-medium transition-colors ${
                      invitePerm === val
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {isTempTunnel && (
              <p
                data-peer-temp-domain-hint="true"
                className="text-[13px] leading-[1.45] text-muted-foreground"
              >
                {copy.tempDomainHint}
              </p>
            )}

            <form onSubmit={handleJoinSubmit} className="flex items-center gap-2">
              <Input
                type="text"
                value={joinInput}
                data-protocol-paste-ignore="1"
                data-peer-join-input="true"
                onChange={(e) => setJoinInput(e.target.value)}
                placeholder={copy.joinPlaceholder}
                className="h-8 flex-1 rounded-[2px] font-mono text-[13px]"
              />
              <Button
                type="submit"
                size="sm"
                disabled={!joinInput.trim() || joining}
                data-peer-join-submit="true"
                className="hg-accent-btn h-8 shrink-0 rounded-[2px] border border-foreground/15 px-3.5 text-[13px] font-semibold"
              >
                {joining ? copy.joiningBtn : copy.joinBtn}
              </Button>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}
