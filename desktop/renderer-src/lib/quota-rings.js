import {
  formatQuotaResetLocalized,
  isPlaceholderModelName,
  localizePlanType,
  localizeQuotaBucketLabel,
  localizeQuotaWindowLabel,
} from "../../../src/ui/copy.js";

const LAYER_PALETTE = [
  { tone: "accent", colorVar: "var(--hg-accent)" },
  { tone: "ok", colorVar: "var(--hg-ok)" },
  { tone: "teal", colorVar: "#5ba4a4" },
  { tone: "slate", colorVar: "#9e988e" },
];

export const MAX_RING_LAYERS = 4;

export function formatTokensCompact(n) {
  const num = Number(n) || 0;
  if (num <= 0) return "";
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(num >= 100_000_000_000 ? 0 : 1)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 0 : 1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 10_000 ? 0 : 1)}K`;
  return String(Math.round(num));
}

export function formatResetCompact(raw, copyOrLocale = null) {
  return formatQuotaResetLocalized(raw, copyOrLocale);
}

export function computeConcentricRingLayout(layerCount) {
  const count = Math.max(1, Math.min(MAX_RING_LAYERS, Number(layerCount) || 1));
  if (count === 1) return [{ r: 47, strokeWidth: 8 }];
  if (count === 2) {
    return [
      { r: 49, strokeWidth: 7 },
      { r: 38, strokeWidth: 7 },
    ];
  }
  if (count === 3) {
    return [
      { r: 50, strokeWidth: 6 },
      { r: 40.5, strokeWidth: 6 },
      { r: 31, strokeWidth: 6 },
    ];
  }
  return [
    { r: 51, strokeWidth: 5 },
    { r: 43, strokeWidth: 5 },
    { r: 35, strokeWidth: 5 },
    { r: 27, strokeWidth: 5 },
  ];
}

function clampPct(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num * 10) / 10));
}

function resolveBucketRemainingPct(bucket) {
  if (!bucket || typeof bucket !== "object") return null;
  const directRem = clampPct(bucket.remainingPct ?? bucket.remainingPercent);
  if (directRem !== null) return directRem;
  if (bucket.remaining_fraction !== undefined && bucket.remaining_fraction !== null) {
    const frac = Number(bucket.remaining_fraction);
    if (Number.isFinite(frac)) return clampPct(frac * 100);
  }
  const used = clampPct(bucket.usedPct ?? bucket.usedPercent);
  if (used !== null) return clampPct(100 - used);
  return null;
}

function resolveLayerVisual(remainingPct, index) {
  if (remainingPct <= 15) {
    return { tone: "err", colorVar: "var(--hg-err)" };
  }
  if (remainingPct <= 35) {
    return { tone: "warn", colorVar: "var(--hg-warn)" };
  }
  return LAYER_PALETTE[index % LAYER_PALETTE.length];
}

function shortenLayerLabel(label) {
  const clean = String(label || "").trim();
  if (!clean) return "";
  if (clean.length <= 8) return clean;
  const paren = clean.match(/\(([^)]+)\)\s*$/);
  if (paren && paren[1].length <= 8) return paren[1];
  return `${clean.slice(0, 7)}..`;
}

function resolveSurfacedProvider(item) {
  if (item?.activeProvider && typeof item.activeProvider === "object") {
    return item.activeProvider;
  }
  const allProviders = Array.isArray(item?.providers) ? item.providers : [];
  const defaultBucket = allProviders.find(
    (p) => p?.isDefault && p?.quotaStatus === "ok" && Array.isArray(p?.buckets) && p.buckets.length > 0
  );
  if (defaultBucket) return defaultBucket;
  const defaultLive = allProviders.find((p) => p?.isDefault && p?.quotaStatus === "ok" && p?.quotaText);
  if (defaultLive) return defaultLive;
  const bucketLive = allProviders.filter(
    (p) => p?.quotaStatus === "ok" && Array.isArray(p?.buckets) && p.buckets.length > 0
  );
  if (bucketLive.length === 1) return bucketLive[0];
  if (allProviders.length === 1 && allProviders[0]?.quotaStatus === "ok" && allProviders[0]?.quotaText) {
    return allProviders[0];
  }
  return null;
}

function buildBucketShortLabel(bucket, fallbackLabel, copyArg) {
  const bWin = String(bucket?.window || "").trim();
  const bName = String(bucket?.name || bucket?.label || "").trim();
  const isMcp = String(bucket?.label || "").toUpperCase() === "MCP" || /^MCP\b/i.test(bWin) || /^MCP\b/i.test(bName);
  if (isMcp) return "MCP";
  const locWin = localizeQuotaWindowLabel(bWin || bName || fallbackLabel, copyArg);
  return shortenLayerLabel(locWin || fallbackLabel);
}

function extractRawTiers(item, copyArg = null, surfaced = null) {
  const tiers = [];
  if (Array.isArray(item?.groups) && item.groups.length > 0) {
    for (const grp of item.groups) {
      const grpTitle = String(grp?.name || grp?.label || grp?.id || "").trim();
      for (const b of Array.isArray(grp?.buckets) ? grp.buckets : []) {
        const label = localizeQuotaBucketLabel(b, copyArg, { includeGroup: true, groupName: grpTitle });
        const remainingPct = resolveBucketRemainingPct(b);
        if (remainingPct !== null) {
          tiers.push({
            id: String(b?.id || `${grpTitle}-${label}-${tiers.length}`),
            label,
            shortLabel: buildBucketShortLabel(b, label, copyArg),
            remainingPct,
            usedPct: clampPct(100 - remainingPct),
            resetAt: String(b?.resetAt || b?.resetTime || b?.reset_time || ""),
          });
        }
      }
    }
  } else if (Array.isArray(item?.buckets) && item.buckets.length > 0) {
    for (const b of item.buckets) {
      const label = localizeQuotaBucketLabel(b, copyArg);
      const remainingPct = resolveBucketRemainingPct(b);
      if (remainingPct !== null) {
        tiers.push({
          id: String(b?.id || `${label}-${tiers.length}`),
          label,
          shortLabel: buildBucketShortLabel(b, label, copyArg),
          remainingPct,
          usedPct: clampPct(100 - remainingPct),
          resetAt: String(b?.resetAt || b?.resetTime || b?.reset_time || ""),
        });
      }
    }
  } else if (surfaced && Array.isArray(surfaced.buckets) && surfaced.buckets.length > 0) {
    for (const b of surfaced.buckets) {
      const label = localizeQuotaBucketLabel(b, copyArg);
      const remainingPct = resolveBucketRemainingPct(b);
      if (remainingPct !== null) {
        tiers.push({
          id: String(b?.id || `${surfaced.id || "tp"}-${label}-${tiers.length}`),
          label,
          shortLabel: buildBucketShortLabel(b, label, copyArg),
          remainingPct,
          usedPct: clampPct(100 - remainingPct),
          resetAt: String(b?.resetAt || b?.resetTime || b?.reset_time || ""),
        });
      }
    }
  }
  return tiers;
}

export function mapEngineQuotaToRingModel(
  item,
  { sessionCopy = {}, libCopy = {}, engineNames = {}, uiLocale = "" } = {}
) {
  const copyArg = uiLocale || sessionCopy;
  const engine = String(item?.engine || "").trim();
  const displayName = engineNames[engine] || engine || "Agent";
  const quotaStatus = String(item?.quotaStatus || (item?.authIssue === "not_logged_in" ? "unauthenticated" : "unavailable"));
  const allProviders = Array.isArray(item?.providers) ? item.providers : [];
  const thirdPartyProviders = allProviders.filter((p) => p.sourceType === "third_party");
  const usage = item?.usageSummary || {};
  const hasOfficialSourceTiers =
    (Array.isArray(item?.groups) && item.groups.some((g) => Array.isArray(g?.buckets) && g.buckets.length > 0)) ||
    (Array.isArray(item?.buckets) && item.buckets.length > 0);
  const surfaced = !hasOfficialSourceTiers ? resolveSurfacedProvider(item) : null;
  const rawTiers = extractRawTiers(item, copyArg, surfaced);
  const hasLiveLayers = rawTiers.length > 0;
  const surfacedHasBuckets = Boolean(surfaced && !hasOfficialSourceTiers && hasLiveLayers);

  const layers = rawTiers.slice(0, MAX_RING_LAYERS).map((tier, idx) => {
    const vis = resolveLayerVisual(tier.remainingPct, idx);
    return {
      ...tier,
      ...vis,
    };
  });

  const allTiers = rawTiers.map((tier, idx) => {
    const vis = idx < MAX_RING_LAYERS ? resolveLayerVisual(tier.remainingPct, idx) : { tone: "slate", colorVar: "#9e988e" };
    return {
      ...tier,
      ...vis,
    };
  });

  const layout = computeConcentricRingLayout(layers.length || 1);
  const positionedLayers = layers.map((layer, idx) => {
    const geom = layout[idx] || layout[layout.length - 1];
    const circumference = 2 * Math.PI * geom.r;
    const dashOffset = circumference * (1 - layer.remainingPct / 100);
    return {
      ...layer,
      r: geom.r,
      strokeWidth: geom.strokeWidth,
      circumference,
      dashOffset,
    };
  });

  const liveBadge = sessionCopy.quotaBadgeLive || "实时";
  const officialBalanceStr =
    item?.credits?.balance !== undefined && item?.credits?.balance !== null
      ? String(item.credits.balance).trim()
      : "";
  const surfacedBalanceStr =
    surfaced && !surfacedHasBuckets && surfaced.quotaText ? String(surfaced.quotaText).trim() : "";
  const activeBalanceDisplay = officialBalanceStr || surfacedBalanceStr;

  let badgeTone = "muted";
  let badgeText = sessionCopy.quotaNotExposed || "未暴露额度";
  if (surfacedHasBuckets && surfaced) {
    badgeTone = surfaced.sourceType === "third_party" ? "third_party" : "live";
    badgeText = surfaced.name ? `${surfaced.name} · ${liveBadge}` : liveBadge;
  } else if (hasLiveLayers && quotaStatus === "ok") {
    badgeTone = "live";
    badgeText = liveBadge;
  } else if (quotaStatus === "ok" && officialBalanceStr) {
    badgeTone = "live";
    badgeText = liveBadge;
  } else if (surfaced && surfacedBalanceStr) {
    badgeTone = surfaced.sourceType === "third_party" ? "third_party" : "live";
    badgeText = surfaced.name ? `${surfaced.name} · ${liveBadge}` : liveBadge;
  } else if (quotaStatus === "logged_in_unexposed") {
    badgeTone = "auth";
    badgeText = sessionCopy.quotaLoggedInUnexposed || "已登录 · 未暴露额度";
  } else if (quotaStatus === "third_party_only") {
    badgeTone = "third_party";
    badgeText = (sessionCopy.quotaThirdPartyBadge || "第三方配置（{count} 个源）").replace(
      "{count}",
      String(thirdPartyProviders.length || allProviders.length)
    );
  } else if (quotaStatus === "unauthenticated") {
    badgeTone = "unauth";
    badgeText = sessionCopy.quotaUnauthenticated || "未登录";
  } else if (item?.quotaSupported) {
    badgeTone = "muted";
    badgeText = sessionCopy.quotaUnavailable || "暂无实时额度数据";
  }

  let mode = "dashed";
  let dashedTone = "muted";
  let centerPrimary = libCopy.quotaRingUnavailable || "暂无";
  let centerSecondary = "";

  if (hasLiveLayers) {
    mode = "layered";
    const primary = positionedLayers[0];
    centerPrimary = `${Math.round(primary.remainingPct)}%`;
    centerSecondary = primary.shortLabel || sessionCopy.quotaRemaining || "剩余";
  } else if ((quotaStatus === "ok" || surfaced) && activeBalanceDisplay) {
    dashedTone = "accent-muted";
    centerPrimary = activeBalanceDisplay;
    centerSecondary =
      surfaced?.name || item?.officialAuth?.provider || sessionCopy.quotaBalance || "余额";
  } else if (quotaStatus === "unauthenticated") {
    dashedTone = "muted";
    centerPrimary = sessionCopy.quotaUnauthenticated || "未登录";
  } else if (quotaStatus === "third_party_only") {
    dashedTone = "accent-muted";
    centerPrimary = libCopy.quotaRingThirdParty || "第三方";
    centerSecondary = (libCopy.quotaRingSources || "{n} 源").replace(
      "{n}",
      String(thirdPartyProviders.length || allProviders.length)
    );
  } else if (quotaStatus === "logged_in_unexposed" || quotaStatus === "not_exposed") {
    const obsTokens = Number(usage.totalTokensObserved || 0);
    const obsSessions = Number(usage.sessionCount || 0);
    if (obsSessions > 0 || obsTokens > 0) {
      dashedTone = "accent-muted";
      centerPrimary = libCopy.quotaRingObserved || "本地观测";
      centerSecondary = obsTokens > 0 ? formatTokensCompact(obsTokens) : `${obsSessions}`;
    } else {
      dashedTone = "muted";
      centerPrimary = libCopy.quotaRingUnexposed || "未暴露";
    }
  } else {
    dashedTone = "muted";
    centerPrimary = libCopy.quotaRingUnavailable || "暂无";
  }

  const rawPlan = String(item?.planType || surfaced?.planType || "");
  const cleanLatestModel = isPlaceholderModelName(usage.latestModel) ? "" : String(usage.latestModel || "");

  return {
    engine,
    displayName,
    quotaStatus,
    badgeTone,
    badgeText,
    mode,
    dashedTone,
    centerPrimary,
    centerSecondary,
    layers: positionedLayers,
    allTiers,
    extraTierCount: Math.max(0, allTiers.length - positionedLayers.length),
    planType: localizePlanType(rawPlan, copyArg),
    creditsBalance: officialBalanceStr,
    surfacedName: surfaced?.name ? String(surfaced.name) : "",
    officialProvider: String(item?.officialAuth?.provider || ""),
    providers: hasOfficialSourceTiers ? thirdPartyProviders : allProviders,
    error: String(item?.error || ""),
    usage: {
      sessionCount: Number(usage.sessionCount || 0),
      latestModel: cleanLatestModel,
      latestContextTokens: Number(usage.latestContextTokens || 0),
      contextWindow: Number(usage.contextWindow || 0),
      totalTokensObserved: Number(usage.totalTokensObserved || 0),
      latestUpdatedAt: String(usage.latestUpdatedAt || ""),
    },
  };
}
