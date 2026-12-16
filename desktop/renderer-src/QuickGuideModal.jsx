import React, { useEffect, useState } from "react";
import { ArrowUpRight, ChevronRight, Shield, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ICON_CLS, ICON_SIZE, ICON_STROKE } from "@/lib/icons";

const TUTORIAL_STEP_IDS = ["connect", "domain", "context"];
const TUTORIAL_ASSET_REV = "20261209v4";
const TUTORIAL_BASE_URLS = [
  "https://cdn.jsdelivr.net/gh/dlaq/local-mcp@assets/tutorials",
  "https://raw.githubusercontent.com/dlaq/local-mcp/assets/tutorials",
];

function FallbackSchematic({ stepId }) {
  if (stepId === "domain") {
    return (
      <div className="flex w-full max-w-[264px] flex-col gap-3 rounded-[2px] border border-white/12 bg-[#181714] p-4 font-mono text-[13px] text-[#f2efe9]">
        <div className="flex items-center justify-between text-[#9e988e]">
          <span>[ 04 // CLOUDFLARE ]</span>
          <span className="text-[#dfb053]">LOCKED</span>
        </div>
        <div className="rounded-[2px] border border-[#dfb053]/45 bg-[#111110] px-3 py-2 text-[#dfb053]">
          https://mcp.example.com/mcp
        </div>
        <div className="flex items-center justify-between border-t border-white/10 pt-2.5 text-[#9e988e]">
          <span>Gemini / ChatGPT</span>
          <span className="text-[#3fb984]">LINK ACTIVE</span>
        </div>
      </div>
    );
  }
  if (stepId === "context") {
    return (
      <div className="flex w-full max-w-[264px] flex-col gap-2.5 rounded-[2px] border border-white/12 bg-[#181714] p-4 font-mono text-[13px] text-[#f2efe9]">
        <div className="flex items-center justify-between border-b border-white/10 pb-2">
          <span className="text-[#9e988e]">05 // GUIDE</span>
          <span className="text-[#dfb053]">AGENTS.md</span>
        </div>
        <div className="flex items-center justify-between">
          <span>localmcp-mesh</span>
          <span className="size-2 rounded-full bg-[#dfb053]" />
        </div>
        <div className="flex items-center justify-between">
          <span>localmcp-calendar</span>
          <span className="size-2 rounded-full bg-[#dfb053]" />
        </div>
        <div className="flex items-center justify-between text-[#9e988e]">
          <span>PINNED TOP 10</span>
          <span>&lt; 16 KB</span>
        </div>
      </div>
    );
  }
  return (
    <div className="flex w-full max-w-[264px] flex-col items-center gap-3 rounded-[2px] border border-white/12 bg-[#181714] p-4 font-mono text-[13px] text-[#f2efe9]">
      <div className="flex size-16 items-center justify-center rounded-full border border-[#dfb053]/60 bg-[#111110] text-[15px] font-semibold text-[#dfb053]">
        00:08
      </div>
      <div className="w-full truncate rounded-[2px] border border-white/10 bg-[#111110] px-2.5 py-1.5 text-center text-[#9e988e]">
        https://demo.trycloudflare.com/mcp?secret-key=••••••
      </div>
      <div className="w-full rounded-[2px] bg-[#dfb053] py-1.5 text-center font-sans text-[13px] font-semibold text-[#16130d]">
        URL -&gt; Gemini / ChatGPT
      </div>
    </div>
  );
}

export function QuickGuideModal({
  open,
  copy,
  resolvedLang = "zh",
  onCloseOnly,
  onAckAndClose,
  onNavigate,
}) {
  const [activeIdx, setActiveIdx] = useState(0);
  const [mirrorIdxByKey, setMirrorIdxByKey] = useState({});
  const [loadedByKey, setLoadedByKey] = useState({});

  const lang = ["zh", "en", "ja"].includes(resolvedLang) ? resolvedLang : "en";
  const stepId = TUTORIAL_STEP_IDS[activeIdx] || "connect";
  const isLastStep = activeIdx >= TUTORIAL_STEP_IDS.length - 1;
  const mediaKey = `${stepId}-${lang}`;
  const mirrorIdx = mirrorIdxByKey[mediaKey] || 0;
  const hasRemoteUrl = mirrorIdx < TUTORIAL_BASE_URLS.length;
  const activeImgUrl = hasRemoteUrl
    ? `${TUTORIAL_BASE_URLS[mirrorIdx]}/${stepId}-${lang}.webp?v=${TUTORIAL_ASSET_REV}`
    : "";
  const isImgLoaded = Boolean(loadedByKey[`${mediaKey}@${mirrorIdx}`]);

  useEffect(() => {
    if (open) {
      setActiveIdx(0);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    for (const id of TUTORIAL_STEP_IDS) {
      const img = new Image();
      img.src = `${TUTORIAL_BASE_URLS[0]}/${id}-${lang}.webp?v=${TUTORIAL_ASSET_REV}`;
    }
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseOnly?.();
      } else if (e.key === "ArrowDown" || e.key === "ArrowRight") {
        e.preventDefault();
        setActiveIdx((i) => Math.min(TUTORIAL_STEP_IDS.length - 1, i + 1));
      } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
        e.preventDefault();
        setActiveIdx((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, lang, onCloseOnly]);

  if (!copy || !open) return null;

  return (
    <div
      className="hg-modal-backdrop fixed inset-0 z-40 flex items-center justify-center bg-black/65 p-4"
      onClick={() => onCloseOnly?.()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={copy.title}
        className="hg-modal-card h-[min(496px,calc(100vh-36px))] max-h-[calc(100vh-36px)] w-[min(92vw,880px)] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
        onClick={(e) => e.stopPropagation()}
      >
            <span className="block h-px w-full bg-[#e0ac42]/70 dark:bg-[#dfb053]/65" />

            <div className="grid h-full grid-cols-[minmax(280px,52%)_minmax(0,1fr)]">
              <div className="hg-stage relative flex min-w-0 flex-col items-center justify-between border-r border-border bg-[#121110] p-4">
                <div className="relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden">
                  {(!hasRemoteUrl || !isImgLoaded) && (
                    <div className="relative flex aspect-[4/3] max-h-[min(54vh,380px)] w-full items-center justify-center overflow-hidden rounded-[2px] border border-white/10 bg-[#151412] p-3 shadow-md">
                      <FallbackSchematic stepId={stepId} />
                    </div>
                  )}
                  {hasRemoteUrl && (
                    <img
                      key={`${mediaKey}@${mirrorIdx}`}
                      src={activeImgUrl}
                      alt={copy.steps?.[stepId]?.title || stepId}
                      onLoad={() =>
                        setLoadedByKey((prev) => ({
                          ...prev,
                          [`${mediaKey}@${mirrorIdx}`]: true,
                        }))
                      }
                      onError={() =>
                        setMirrorIdxByKey((prev) => ({
                          ...prev,
                          [mediaKey]: (prev[mediaKey] || 0) + 1,
                        }))
                      }
                      className={
                        isImgLoaded
                          ? "block aspect-[4/3] h-auto max-h-[min(54vh,380px)] w-full max-w-full select-none rounded-[2px] border border-white/10 bg-[#151412] object-contain opacity-100 shadow-md transition-opacity duration-150"
                          : "pointer-events-none absolute h-0 w-0 opacity-0"
                      }
                      draggable={false}
                    />
                  )}
                </div>

                <div className="mt-3 flex items-center justify-center gap-1.5">
                  {TUTORIAL_STEP_IDS.map((id, idx) => (
                    <button
                      key={id}
                      type="button"
                      aria-label={copy.steps?.[id]?.title || id}
                      onClick={() => setActiveIdx(idx)}
                      className={`h-1 cursor-pointer rounded-[1px] transition-colors duration-150 ${
                        idx === activeIdx
                          ? "w-8 bg-[#e0ac42] dark:bg-[#dfb053]"
                          : "w-5 bg-white/20 hover:bg-white/40"
                      }`}
                    />
                  ))}
                </div>
              </div>

              <div className="flex min-w-0 flex-col justify-between px-7 py-5">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="text-[16px] font-semibold tracking-tight text-foreground">
                    {copy.title}
                  </h2>
                  <button
                    type="button"
                    aria-label={copy.close}
                    title={copy.close}
                    className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    onClick={() => onCloseOnly?.()}
                  >
                    <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
                  </button>
                </div>

                <div className="my-auto flex flex-col divide-y divide-border/70 py-2">
                  {TUTORIAL_STEP_IDS.map((id, idx) => {
                    const item = copy.steps?.[id];
                    if (!item) return null;
                    const active = idx === activeIdx;
                    return (
                      <div
                        key={id}
                        className="relative py-3.5"
                        onClick={() => setActiveIdx(idx)}
                      >
                        {active && (
                          <span
                            className="absolute top-3.5 bottom-3.5 -left-3.5 w-[2px] bg-[#e0ac42] dark:bg-[#dfb053]"
                            aria-hidden="true"
                          />
                        )}
                        <div className="flex cursor-pointer items-baseline justify-between gap-3">
                          <div className="flex min-w-0 items-baseline gap-2">
                            <span
                              className={`shrink-0 font-mono text-[13px] tabular-nums ${
                                active
                                  ? "text-[#b8821e] dark:text-[#dfb053]"
                                  : "text-muted-foreground/70"
                              }`}
                            >
                              {`0${idx + 1}`}
                            </span>
                            <span
                              className={`truncate text-[14px] font-medium transition-colors ${
                                active
                                  ? "text-foreground"
                                  : "text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              {item.title}
                            </span>
                          </div>
                          {active && (
                            <div className="flex shrink-0 items-center gap-2.5">
                              <button
                                type="button"
                                className="inline-flex cursor-pointer items-center gap-0.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onNavigate?.(id, "primary");
                                }}
                              >
                                <span>{item.actionLabel}</span>
                                <ArrowUpRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                              </button>
                              {item.secondActionLabel && (
                                <button
                                  type="button"
                                  className="inline-flex cursor-pointer items-center gap-0.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onNavigate?.(id, "secondary");
                                  }}
                                >
                                  <span>{item.secondActionLabel}</span>
                                  <ArrowUpRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                        {active &&
                          (Array.isArray(item.keywords) && item.keywords.length > 0 ? (
                            <div className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1.5 pl-6 text-[13.5px] leading-snug">
                              {item.keywords.map((kw, kIdx) => (
                                <React.Fragment key={kIdx}>
                                  {kIdx > 0 && (
                                    <ChevronRight
                                      size={ICON_SIZE.xs}
                                      strokeWidth={ICON_STROKE}
                                      className={`${ICON_CLS.xs} text-[#b8821e]/80 dark:text-[#dfb053]/75`}
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span className="font-medium text-foreground/90">{kw}</span>
                                </React.Fragment>
                              ))}
                            </div>
                          ) : (
                            <p className="mt-1.5 pr-1 pl-6 text-[13.5px] leading-[1.65] text-muted-foreground">
                              {item.desc}
                            </p>
                          ))}
                      </div>
                    );
                  })}
                </div>

                <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3.5">
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                      {`0${activeIdx + 1} / 0${TUTORIAL_STEP_IDS.length}`}
                    </span>
                    {!isLastStep && copy.skipBtn && (
                      <button
                        type="button"
                        className="cursor-pointer text-[13px] text-muted-foreground transition-colors hover:text-foreground"
                        onClick={() => onAckAndClose?.()}
                      >
                        {copy.skipBtn}
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={activeIdx === 0}
                      tabIndex={activeIdx === 0 ? -1 : 0}
                      aria-hidden={activeIdx === 0 ? true : undefined}
                      className={`w-[88px] justify-center ${activeIdx === 0 ? "invisible pointer-events-none" : ""}`}
                      onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}
                    >
                      {copy.prevBtn}
                    </Button>
                    {isLastStep ? (
                      <Button
                        type="button"
                        size="sm"
                        className="hg-accent-btn w-[112px] justify-center border border-foreground/15 font-medium"
                        onClick={() => onAckAndClose?.()}
                      >
                        {copy.doneBtn}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        className="hg-accent-btn w-[112px] justify-center border border-foreground/15 font-medium"
                        onClick={() =>
                          setActiveIdx((i) => Math.min(TUTORIAL_STEP_IDS.length - 1, i + 1))
                        }
                      >
                        {copy.nextBtn}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            </div>
      </div>
    </div>
  );
}

export function CopySecurityModal({ open, copy, isFixedEndpoint, onCloseOnly, onAckAndCopy }) {
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseOnly?.();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onCloseOnly]);

  if (!copy || !open) return null;

  return (
    <div
      className="hg-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
      onClick={() => onCloseOnly?.()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={copy.ariaLabel}
        className="hg-modal-card w-full max-w-[436px] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
        onClick={(e) => e.stopPropagation()}
      >
            <span className="block h-[2px] w-full bg-[#e0ac42] dark:bg-[#dfb053]" />
            <div className="flex items-center justify-between gap-3 px-6 pt-5 pb-2">
              <div className="flex items-center gap-2">
                <Shield
                  size={ICON_SIZE.md}
                  strokeWidth={ICON_STROKE}
                  className={`${ICON_CLS.md} text-[#b8821e] dark:text-[#dfb053]`}
                />
                <h3 className="text-[15px] font-semibold tracking-tight text-foreground">
                  {copy.title}
                </h3>
              </div>
              <button
                type="button"
                aria-label={copy.close}
                title={copy.close}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onClick={() => onCloseOnly?.()}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
              </button>
            </div>

            <p className="px-6 py-2 text-[13.5px] leading-[1.65] text-muted-foreground">
              {isFixedEndpoint ? copy.descFixed : copy.descTemp}
            </p>

            <div className="flex items-center justify-end px-6 pt-3 pb-5">
              <Button
                type="button"
                size="sm"
                className="hg-accent-btn min-w-[112px] border border-foreground/15 font-semibold"
                onClick={() => onAckAndCopy?.()}
              >
                {copy.confirmBtn}
              </Button>
            </div>
      </div>
    </div>
  );
}
