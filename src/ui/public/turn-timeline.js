import { escHtml as esc, renderDiffLines, renderMarkdown } from "/assets/markdown.js";

const FOLD_LINE_LIMIT = 14;

export function formatCategorySummary(categories, { UI_COPY }) {
  const tplMap = UI_COPY?.session?.categorySummaries || {};
  const fallbackNames = UI_COPY?.session?.toolCategories || {};
  return (Array.isArray(categories) ? categories : [])
    .slice(0, 3)
    .map((c) => {
      const tpl = tplMap[c.category];
      if (tpl) return tpl.replace("{n}", String(c.count));
      return `${fallbackNames[c.category] || c.category} ${c.count}`;
    })
    .join(" · ");
}

/**
 * Determine whether a turn's process_group should currently render expanded.
 * Stays expanded while running or before final output settles; remembers manual user toggles.
 */
export function isProcessGroupOpen(gKey, group, userToggledGroups) {
  if (userToggledGroups && userToggledGroups.has(gKey)) {
    const entry = userToggledGroups.get(gKey);
    if (typeof entry === "boolean") return entry;
    if (entry && typeof entry === "object" && "open" in entry) {
      return Boolean(entry.open);
    }
  }
  if (group?.active) return true;
  if (typeof group?.settled === "boolean") {
    return !group.settled;
  }
  return !group?.hasFinalOutput;
}

export function buildProcessSummaryHtml(group, { UI_COPY, toolVerbLabel }) {
  const sessCopy = UI_COPY?.session || {};
  if (group.active) {
    const live = group.latestSummary;
    const verb =
      live?.variant === "thinking"
        ? sessCopy.thinkingRunning
        : live?.variant === "commentary"
        ? sessCopy.commentaryTitle || "Stage note"
        : toolVerbLabel(live?.variant);
    const tail = live?.text && live?.variant !== "thinking" ? ` · ${esc(live.text)}` : "";
    return `<span class="process-live-verb">${esc(sessCopy.processRunning)}</span><span> · ${esc(verb)}${tail}</span>`;
  }

  const totalTools = Number(group.count || 0);
  const cats = Array.isArray(group.categories) ? group.categories : [];
  const catSummary = formatCategorySummary(cats, { UI_COPY });

  if (totalTools === 0 && group.thinkingCount > 0) {
    const tLabel = sessCopy.capsuleSummaryThought || sessCopy.thinkingTitle || "Thought";
    return `<span>${esc(tLabel)}</span>`;
  }

  if (group.unrecoveredError && !group.hasFinalOutput) {
    return `<span>${esc(sessCopy.processFailed)}${catSummary ? `（${esc(catSummary)}）` : ""}</span>`;
  }

  const tpl =
    group.thinkingCount > 0
      ? sessCopy.capsuleSummaryThoughtOps || `${sessCopy.processCompleted} {n} ${sessCopy.processStepUnit}`
      : sessCopy.capsuleSummaryOps || `${sessCopy.processCompleted} {n} ${sessCopy.processStepUnit}`;
  const headline = String(tpl).replace("{n}", String(totalTools));
  return `<span>${esc(headline)}${catSummary ? `（${esc(catSummary)}）` : ""}</span>`;
}

function renderCollapsibleCodeHtml({
  blockKey,
  text,
  isDiff = false,
  isBash = false,
  expandedCodeBlocks,
  renderAnsiHtml,
  UI_COPY,
}) {
  const raw = String(text || "");
  const lines = raw.split(/\r?\n/);
  const shouldFold = lines.length > FOLD_LINE_LIMIT || raw.length > 1600;
  const isCodeOpen = Boolean(expandedCodeBlocks?.has(blockKey));
  const sessCopy = UI_COPY?.session || {};

  let bodyHtml = "";
  if (isDiff) {
    bodyHtml = renderDiffLines(raw);
  } else if (isBash && typeof renderAnsiHtml === "function") {
    bodyHtml = renderAnsiHtml(raw);
  } else {
    bodyHtml = esc(raw);
  }

  const foldBtn = shouldFold
    ? `<div class="tool-code-fold-row">
        <button type="button" class="tool-code-fold-btn" data-action="toggle-code-fold" data-code-key="${esc(blockKey)}">
          ${esc(isCodeOpen ? sessCopy.collapseLines || "Collapse" : String(sessCopy.expandAllLines || "Expand all ({n} lines)").replace("{n}", String(lines.length)))}
        </button>
      </div>`
    : "";

  return `
    <div class="tool-code-wrap${shouldFold && !isCodeOpen ? " is-folded" : ""}">
      <pre class="tool-detail-pre${isDiff ? " is-diff" : ""}${shouldFold && !isCodeOpen ? " is-folded" : ""}"><code>${bodyHtml}</code></pre>
      ${shouldFold && !isCodeOpen ? '<div class="tool-code-fade" aria-hidden="true"></div>' : ""}
    </div>
    ${foldBtn}
  `;
}

function resolveStepToolMeta(rawName, UI_COPY, localizeToolMeta) {
  const raw = String(rawName || "").trim();
  if (!raw) return { id: "", raw: "", name: "", description: "", known: false };
  if (typeof localizeToolMeta === "function") {
    return localizeToolMeta(raw, UI_COPY);
  }
  const fallback = UI_COPY?.desktop?.toolNames?.[raw] || "";
  return {
    id: raw.toLowerCase(),
    raw,
    name: fallback || raw,
    description: "",
    known: Boolean(fallback && fallback !== raw),
  };
}

function renderStepDetailDrawer({
  detailId,
  step,
  stepKey,
  detailEntry,
  expandedCodeBlocks,
  renderAnsiHtml,
  UI_COPY,
  localizeToolMeta,
}) {
  const sessCopy = UI_COPY?.session || {};
  if (detailEntry?.loading) {
    return `<div class="tool-details"><div class="tool-detail-loading"><span class="status-dot" style="background:var(--gold)"></span><span>${esc(sessCopy.loadingDetail || "Loading...")}</span></div></div>`;
  }
  if (detailEntry?.error) {
    return `<div class="tool-details"><div class="tool-detail-error"><span>${esc(sessCopy.detailLoadFailed || "Load failed")}: ${esc(detailEntry.error)}</span><button type="button" class="btn btn-ghost btn-compact" data-action="retry-step-detail" data-session-id="${esc(detailId)}" data-step-id="${esc(step.stepId || "")}" data-key="${esc(stepKey)}">${esc(sessCopy.retryDetail || "Retry")}</button></div></div>`;
  }

  const data = detailEntry?.data || step;
  const inputText = String(data?.inputPreview || "");
  const outputText = String(data?.outputPreview || "");
  const events = Array.isArray(data?.events)
    ? data.events
    : Array.isArray(data?.collab?.events)
    ? data.collab.events
    : [];

  if (step.stepKind === "collab" && events.length > 0) {
    const itemsHtml = events
      .map((ev, i) => {
        const subKey = `${stepKey}:ev:${i}`;
        const outHtml = ev.outputPreview
          ? renderCollapsibleCodeHtml({
              blockKey: `${subKey}:out`,
              text: ev.outputPreview,
              expandedCodeBlocks,
              renderAnsiHtml,
              UI_COPY,
            })
          : "";
        return `
          <div class="collab-event-item">
            <div class="collab-event-head">
              <span class="collab-event-name">${esc(ev.name || ev.actionKind || "collab")}</span>
              <span class="collab-event-summary">${esc(ev.summary || "")}</span>
              <span class="collab-event-status is-${esc(ev.status || "ok")}">${esc(ev.status === "error" ? sessCopy.collab?.error || "Error" : ev.status === "running" ? sessCopy.collab?.running || "Running" : sessCopy.collab?.ok || "Done")}</span>
            </div>
            ${ev.inputPreview ? `<pre class="tool-detail-pre collab-ev-pre"><code>${esc(ev.inputPreview)}</code></pre>` : ""}
            ${outHtml}
          </div>
        `;
      })
      .join("");
    return `<div class="tool-details">${itemsHtml}</div>`;
  }

  const toolMeta = resolveStepToolMeta(step.name, UI_COPY, localizeToolMeta);
  const toolDisplay =
    toolMeta.known && toolMeta.name && toolMeta.name !== step.name
      ? `${toolMeta.name} (${step.name})`
      : step.name || "";
  const toolDescHtml = toolMeta.description
    ? `<div class="tool-detail-desc">${esc(toolMeta.description)}</div>`
    : "";

  const sections = [];
  if (inputText) {
    const headLabel = step.variant === "bash" ? "SHELL" : step.isDiff ? "DIFF" : sessCopy.toolInputLabel;
    sections.push(`
      <div class="tool-detail-section">
        <div class="tool-detail-head">
          <span>${esc(headLabel)}${toolDisplay ? ` · ${esc(toolDisplay)}` : ""}</span>
          <button type="button" class="md-copy-btn" data-action="copy-raw" data-copy="${esc(inputText)}">${esc(sessCopy.copyText)}</button>
        </div>
        ${renderCollapsibleCodeHtml({
          blockKey: `${stepKey}:in`,
          text: inputText,
          isDiff: Boolean(step.isDiff),
          isBash: false,
          expandedCodeBlocks,
          renderAnsiHtml,
          UI_COPY,
        })}
      </div>
    `);
  }
  if (outputText) {
    sections.push(`
      <div class="tool-detail-section">
        <div class="tool-detail-head">
          <span>${esc(sessCopy.toolOutputLabel)}</span>
          <button type="button" class="md-copy-btn" data-action="copy-raw" data-copy="${esc(outputText)}">${esc(sessCopy.copyText)}</button>
        </div>
        ${renderCollapsibleCodeHtml({
          blockKey: `${stepKey}:out`,
          text: outputText,
          isDiff: false,
          isBash: step.variant === "bash",
          expandedCodeBlocks,
          renderAnsiHtml,
          UI_COPY,
        })}
      </div>
    `);
  }
  if (sections.length === 0) {
    return `<div class="tool-details">${toolDescHtml}<div class="tool-detail-empty">${esc(sessCopy.toolNoDetail || "No output")}</div></div>`;
  }
  return `<div class="tool-details">${toolDescHtml}${sections.join("")}</div>`;
}

export function renderCollabNodeMarkup(detailId, step, stepKey, stateCtx) {
  const { UI_COPY, ICONS, engineLabel, formatDurationMs, expandedStepDetails, stepDetailCache, expandedCodeBlocks, renderAnsiHtml } = stateCtx;
  const sessCopy = UI_COPY?.session || {};
  const cCopy = sessCopy.collab || {};
  const c = step.collab || {};
  const stepId = step.stepId || step.id || "";
  const cacheKey = `${detailId}::${stepId}`;
  const detailEntry = stepId ? stepDetailCache?.get(cacheKey) : null;
  const hasInlineEvents = Array.isArray(c.events) && c.events.length > 0;
  const hasDetail = Boolean(step.hasDetail || detailEntry?.data || hasInlineEvents);
  const open = hasDetail && expandedStepDetails.has(stepKey);

  const dirLabel =
    c.direction === "inbound"
      ? cCopy.inbound || "From"
      : c.direction === "roundtrip"
      ? cCopy.roundtrip || "Collab"
      : cCopy.outbound || "Dispatched to";

  const statusKey = c.status || step.status || "ok";
  const statusText =
    statusKey === "running"
      ? cCopy.running || "Running"
      : statusKey === "waiting"
      ? cCopy.waiting || "Waiting"
      : statusKey === "error"
      ? cCopy.error || "Error"
      : cCopy.ok || "Done";

  const engBadge = c.peerEngine && c.peerEngine !== "subagent" ? `<span class="collab-engine-badge">${esc(engineLabel(c.peerEngine))}</span>` : "";
  const mergedBadge =
    Number(c.callCount || 0) > 1
      ? `<span class="collab-merged-badge">${esc(String(cCopy.mergedBadge || "{n} calls").replace("{n}", String(c.callCount)))}</span>`
      : "";
  const dur = formatDurationMs(step.durationMs);

  const jumpBtn =
    c.canNavigate && c.peerId
      ? `<button type="button" class="collab-jump-btn" data-action="jump-session" data-session-id="${esc(c.peerId)}" title="${esc(cCopy.openSession || "Open session")}"><span>${esc(cCopy.openSession || "Open")}</span><span aria-hidden="true">↗</span></button>`
      : "";

  const needsFetch = Boolean(hasDetail && !detailEntry?.data && !hasInlineEvents);
  const detailsHtml = open
    ? renderStepDetailDrawer({
        detailId,
        step,
        stepKey,
        detailEntry,
        expandedCodeBlocks,
        renderAnsiHtml,
        UI_COPY,
      })
    : "";

  return `
    <div class="collab-node-wrap${open ? " is-open" : ""}${statusKey === "running" ? " is-running" : ""}${statusKey === "error" ? " is-error" : ""}" data-step-key="${esc(stepKey)}">
      <div class="collab-node-row">
        <button
          type="button"
          class="collab-node-main${hasDetail ? " is-expandable" : ""}"
          ${hasDetail ? `data-action="toggle-step" data-key="${esc(stepKey)}" data-session-id="${esc(detailId)}" data-step-id="${esc(stepId)}" data-needs-fetch="${needsFetch ? "1" : "0"}"` : "disabled"}
        >
          <span class="tool-icon">${ICONS.agent}</span>
          <span class="collab-dir-label">${esc(dirLabel)}</span>
          <span class="collab-peer-title">${esc(c.peerTitle || step.target || step.summary || "Agent")}</span>
          ${engBadge}
          ${mergedBadge}
          ${c.promptPreview ? `<span class="collab-prompt-preview">${esc(c.promptPreview)}</span>` : ""}
        </button>
        <div class="collab-node-actions">
          ${dur ? `<span class="tool-suffix">${esc(dur)}</span>` : ""}
          <span class="collab-status-pill is-${esc(statusKey)}"><span class="status-dot"></span><span>${esc(statusText)}</span></span>
          ${jumpBtn}
          ${
            hasDetail
              ? `<button type="button" class="tool-expand-btn" data-action="toggle-step" data-key="${esc(stepKey)}" data-session-id="${esc(detailId)}" data-step-id="${esc(stepId)}" data-needs-fetch="${needsFetch ? "1" : "0"}" aria-label="${esc(open ? sessCopy.collapseSteps : sessCopy.expandSteps)}"><span class="chevron-glyph">${ICONS.chevronRight}</span></button>`
              : ""
          }
        </div>
      </div>
      ${detailsHtml}
    </div>
  `;
}

export function renderToolStepMarkup(detailId, step, stepKey, stateCtx) {
  if (step.stepKind === "collab") {
    return renderCollabNodeMarkup(detailId, step, stepKey, stateCtx);
  }
  const {
    UI_COPY,
    ICONS,
    toolVariantIcon,
    toolVerbLabel,
    localizeToolMeta,
    formatDurationMs,
    expandedStepDetails,
    stepDetailCache,
    expandedCodeBlocks,
    renderAnsiHtml,
  } = stateCtx;
  const sessCopy = UI_COPY?.session || {};
  const stepId = step.stepId || step.id || "";
  const cacheKey = `${detailId}::${stepId}`;
  const detailEntry = stepId ? stepDetailCache?.get(cacheKey) : null;
  const hasDetail = Boolean(step.hasDetail || step.inputPreview || step.outputPreview || detailEntry?.data);
  const open = hasDetail && expandedStepDetails.has(stepKey);

  const stateCls =
    step.status === "running"
      ? " state-running"
      : step.status === "error"
      ? ` state-error${step.recovered ? " is-recovered" : ""}`
      : "";
  const variantCls = step.variant === "todo" || step.variant === "ask" ? " is-compact-strip" : "";
  const dur = formatDurationMs(step.durationMs);

  const badges = [];
  if (step.suffix) {
    badges.push(`<span class="tool-suffix">${esc(step.suffix)}</span>`);
  }
  if (step.diffAdded > 0 || step.diffRemoved > 0) {
    badges.push(
      `<span>${step.diffAdded > 0 ? `<span class="diff-stat-add">+${step.diffAdded}</span>` : ""}${
        step.diffAdded > 0 && step.diffRemoved > 0 ? " " : ""
      }${step.diffRemoved > 0 ? `<span class="diff-stat-del">-${step.diffRemoved}</span>` : ""}</span>`
    );
  }
  if (step.variant === "bash" && step.exitCode !== null && step.exitCode !== undefined) {
    if (step.exitCode !== 0) {
      badges.push(`<span class="exit-badge">${esc(sessCopy.toolExitPrefix)}${step.exitCode}</span>`);
    } else {
      badges.push(`<span class="exit-badge is-ok">${esc(sessCopy.exitOk || "exit 0")}</span>`);
    }
  } else if (step.exitCode !== null && step.exitCode !== undefined && step.exitCode !== 0) {
    badges.push(`<span class="exit-badge">${esc(sessCopy.toolExitPrefix)}${step.exitCode}</span>`);
  }
  if (dur) {
    badges.push(`<span class="tool-suffix">${esc(dur)}</span>`);
  }
  if (step.variant === "image" && step.openFilePath) {
    badges.push(
      `<button type="button" class="tool-preview-link" data-action="open-tool-file" data-path="${esc(step.openFilePath)}">${esc(sessCopy.previewImageBtn || "Preview")}</button>`
    );
  }

  const toolMeta = resolveStepToolMeta(step.name, UI_COPY, localizeToolMeta);
  const localizedToolTitle = toolMeta.description
    ? `${toolMeta.name}${step.name && toolMeta.name !== step.name ? ` (${step.name})` : ""} — ${toolMeta.description}`
    : toolMeta.name || step.name || "";
  const fallbackToolDisplay =
    toolMeta.known && toolMeta.name && toolMeta.name !== step.name
      ? `${toolMeta.name} (${step.name})`
      : step.name;
  const targetText = step.target || step.summary || fallbackToolDisplay;
  const canOpenFile = Boolean(step.openFilePath && (step.variant === "read" || step.variant === "image" || step.variant === "edit" || step.variant === "write"));

  const targetHtml = canOpenFile
    ? `<button type="button" class="tool-file-link" data-action="open-tool-file" data-path="${esc(step.openFilePath)}" title="${esc(step.stats?.compactPath || step.openFilePath)} · ${esc(sessCopy.openFileTitle || "")}">${esc(targetText)}</button>`
    : `<span class="tool-target">${esc(targetText)}</span>`;

  const needsFetch = Boolean(hasDetail && !step.inputPreview && !step.outputPreview && !detailEntry?.data);
  const expandBtnHtml = hasDetail
    ? `<button type="button" class="tool-expand-btn" data-action="toggle-step" data-key="${esc(stepKey)}" data-session-id="${esc(detailId)}" data-step-id="${esc(stepId)}" data-needs-fetch="${needsFetch ? "1" : "0"}" aria-label="${esc(open ? sessCopy.collapseSteps : sessCopy.expandSteps)}"><span class="chevron-glyph">${ICONS.chevronRight}</span></button>`
    : "";

  const detailsHtml = open
    ? renderStepDetailDrawer({
        detailId,
        step,
        stepKey,
        detailEntry,
        expandedCodeBlocks,
        renderAnsiHtml,
        UI_COPY,
        localizeToolMeta,
      })
    : "";

  if (canOpenFile) {
    return `
      <div class="tool-row-wrap${open ? " is-open" : ""}" data-step-key="${esc(stepKey)}">
        <div class="tool-row${hasDetail ? " is-expandable" : ""}${stateCls}${variantCls}">
          <button
            type="button"
            class="tool-row-lead"
            ${localizedToolTitle ? `title="${esc(localizedToolTitle)}"` : ""}
            ${hasDetail ? `data-action="toggle-step" data-key="${esc(stepKey)}" data-session-id="${esc(detailId)}" data-step-id="${esc(stepId)}" data-needs-fetch="${needsFetch ? "1" : "0"}"` : "disabled"}
          >
            <span class="tool-icon">${toolVariantIcon(step.variant)}</span>
            <span class="tool-verb">${esc(toolVerbLabel(step.variant))}</span>
            <span class="tool-sep" aria-hidden="true"></span>
          </button>
          ${targetHtml}
          <span class="tool-badges">${badges.join("")}${expandBtnHtml}</span>
        </div>
        ${detailsHtml}
      </div>
    `;
  }

  return `
    <div class="tool-row-wrap${open ? " is-open" : ""}" data-step-key="${esc(stepKey)}">
      <button
        type="button"
        class="tool-row${hasDetail ? " is-expandable" : ""}${stateCls}${variantCls}"
        ${localizedToolTitle ? `title="${esc(localizedToolTitle)}"` : ""}
        ${hasDetail ? `data-action="toggle-step" data-key="${esc(stepKey)}" data-session-id="${esc(detailId)}" data-step-id="${esc(stepId)}" data-needs-fetch="${needsFetch ? "1" : "0"}"` : "disabled"}
      >
        <span class="tool-icon">${toolVariantIcon(step.variant)}</span>
        <span class="tool-verb">${esc(toolVerbLabel(step.variant))}</span>
        <span class="tool-sep" aria-hidden="true"></span>
        ${targetHtml}
        <span class="tool-badges">${badges.join("")}${hasDetail ? `<span class="chevron-glyph">${ICONS.chevronRight}</span>` : ""}</span>
      </button>
      ${detailsHtml}
    </div>
  `;
}

export function renderProcessGroupMarkup(detailId, group, idx, stateCtx) {
  const { UI_COPY, ICONS, formatDurationMs, userToggledGroups, expandedStepDetails, stepDetailCache, toolVerbLabel } = stateCtx;
  const sessCopy = UI_COPY?.session || {};
  const keyToken = group.seq !== undefined && group.seq !== null ? `s${group.seq}` : `i${idx}`;
  const gKey = `${detailId}:pg:${keyToken}`;

  const steps = Array.isArray(group.steps)
    ? group.steps
    : (group.tools || []).map((t) => ({
        stepKind: "tool",
        name: t.name || "tool",
        variant: "others",
        target: t.detail || t.name || "tool",
        summary: t.detail || t.name || "tool",
        status: "ok",
      }));

  const open = isProcessGroupOpen(gKey, group, userToggledGroups);
  const dur = !group.active ? formatDurationMs(group.durationMs) : "";
  const toggleWord = open ? sessCopy.capsuleCollapse || "Collapse" : sessCopy.capsuleExpand || "Expand";

  const collabEntries = [];
  const bodyEntries = [];
  for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
    const st = steps[sIdx];
    if (!st) continue;
    const stepKey = `${gKey}:s:${st.stepId || sIdx}`;
    if (st.stepKind === "collab") {
      collabEntries.push({ st, stepKey });
    } else {
      bodyEntries.push({ st, stepKey });
    }
  }

  const collabStripHtml =
    collabEntries.length > 0
      ? `<div class="process-collab-strip">${collabEntries
          .map(({ st, stepKey }) => renderCollabNodeMarkup(detailId, st, stepKey, stateCtx))
          .join("")}</div>`
      : "";

  return `
    <section class="process-group${open ? " is-open" : ""}${group.active ? " is-active" : ""}${group.unrecoveredError && !group.hasFinalOutput ? " has-error" : ""}" data-turn-seq="${esc(group.seq ?? "")}" data-group-key="${esc(gKey)}" data-settled="${group.settled ? "1" : "0"}">
      <button type="button" class="process-header" data-action="toggle-process" data-key="${esc(gKey)}" data-active="${group.active ? "1" : "0"}">
        <div class="process-header-left">
          <span class="process-icon">${group.active ? `<span class="status-dot" style="background:var(--gold);box-shadow:0 0 0 3px var(--gold-soft)"></span>` : ICONS.layers}</span>
          <span class="process-summary-text">${buildProcessSummaryHtml(group, { UI_COPY, toolVerbLabel })}</span>
        </div>
        <div class="process-header-right">
          ${dur ? `<span class="process-dur">${esc(dur)}</span>` : ""}
          <span class="process-toggle-word">${esc(toggleWord)}</span>
          <span class="chevron-glyph">${ICONS.chevronRight}</span>
        </div>
      </button>
      ${collabStripHtml}
      ${
        open && bodyEntries.length > 0
          ? `<div class="process-steps">
              ${
                (Number(group.omittedStepsCount) || Math.max(0, Number(group.stepCount || 0) - steps.length)) > 0
                  ? `<div class="tool-row-omitted" style="padding:4px 10px;font-size:12px;color:var(--muted);">+${esc(Number(group.omittedStepsCount) || Math.max(0, Number(group.stepCount || 0) - steps.length))} earlier step(s) omitted (${esc(steps.length)}/${esc(group.stepCount || steps.length)})</div>`
                  : ""
              }
              ${bodyEntries
                .map(({ st, stepKey }) => {
                  const stepId = st.stepId || st.id || "";
                  if (st.stepKind === "thinking") {
                    const cacheKey = `${detailId}::${stepId}`;
                    const detailEntry = stepId ? stepDetailCache?.get(cacheKey) : null;
                    const tOpen = expandedStepDetails.has(stepKey);
                    const fullThink = detailEntry?.data?.text || st.text || "";
                    const needsThinkFetch = Boolean(st.hasDetail && !st.text && !detailEntry?.data?.text);
                    return `
                      <div class="thinking-wrap${tOpen ? " is-open" : ""}" data-step-key="${esc(stepKey)}">
                        <button type="button" class="thinking-row" data-action="toggle-step" data-key="${esc(stepKey)}" data-session-id="${esc(detailId)}" data-step-id="${esc(stepId)}" data-needs-fetch="${needsThinkFetch ? "1" : "0"}">
                          <span class="tool-icon">${ICONS.think}</span>
                          <span class="tool-verb">${esc(sessCopy.thinkingTitle)}</span>
                          ${st.preview ? `<span class="tool-sep"></span><span class="thinking-preview">${esc(st.preview)}</span>` : ""}
                          <span class="chevron-glyph">${ICONS.chevronRight}</span>
                        </button>
                        ${
                          tOpen
                            ? detailEntry?.loading
                              ? `<div class="thinking-body">${esc(sessCopy.loadingDetail || "Loading...")}</div>`
                              : `<div class="thinking-body">${esc(fullThink || st.preview || "")}</div>`
                            : ""
                        }
                      </div>
                    `;
                  }
                  if (st.stepKind === "commentary") {
                    const cacheKey = `${detailId}::${stepId}`;
                    const detailEntry = stepId ? stepDetailCache?.get(cacheKey) : null;
                    const cOpen = expandedStepDetails.has(stepKey);
                    const hasFullText = Boolean(st.text || detailEntry?.data?.text);
                    const body = detailEntry?.data?.text || st.text || st.preview || "";
                    const needsFetch = Boolean(st.hasDetail && !hasFullText);
                    const isFolded = Boolean((st.hasDetail || body.length > 520) && !cOpen);
                    return `
                      <div class="stage-commentary-row${isFolded ? " is-folded" : ""}" data-step-key="${esc(stepKey)}">
                        <div class="stage-commentary-wrap${isFolded ? " is-folded" : ""}">
                          <div class="stage-commentary-body${isFolded ? " is-folded" : ""}">${renderMarkdown(body, { copyCodeLabel: sessCopy.copyCode })}</div>
                          ${isFolded ? '<div class="stage-commentary-fade" aria-hidden="true"></div>' : ""}
                        </div>
                        ${
                          st.hasDetail || body.length > 520
                            ? `<button type="button" class="tool-code-fold-btn" data-action="toggle-step" data-key="${esc(stepKey)}" data-session-id="${esc(detailId)}" data-step-id="${esc(stepId)}" data-needs-fetch="${needsFetch ? "1" : "0"}">${
                                detailEntry?.loading
                                  ? esc(sessCopy.loadingDetail || "Loading...")
                                  : esc(cOpen ? sessCopy.collapseLines || "Collapse" : sessCopy.capsuleExpand || "Expand")
                              }</button>`
                            : ""
                        }
                      </div>
                    `;
                  }
                  return renderToolStepMarkup(detailId, st, stepKey, stateCtx);
                })
                .join("")}
            </div>`
          : ""
      }
    </section>
  `;
}

export function renderInboundCollabMarkup(inboundCollab, { UI_COPY, ICONS, engineLabel }) {
  if (!inboundCollab) return "";
  const cCopy = UI_COPY?.session?.collab || {};
  const eng = inboundCollab.fromEngine ? `<span class="collab-engine-badge">${esc(engineLabel(inboundCollab.fromEngine))}</span>` : "";
  const jumpBtn =
    inboundCollab.canNavigate && inboundCollab.fromId
      ? `<button type="button" class="collab-jump-btn" data-action="jump-session" data-session-id="${esc(inboundCollab.fromId)}"><span>${esc(cCopy.openSession || "Open")}</span><span aria-hidden="true">↗</span></button>`
      : "";
  return `
    <div class="inbound-collab-bar">
      <span class="inbound-collab-icon">${ICONS.agent}</span>
      <span class="collab-dir-label">${esc(cCopy.inbound || "From")}</span>
      <span class="collab-peer-title">${esc(inboundCollab.fromTitle || inboundCollab.fromRef || "Agent")}</span>
      ${eng}
      ${jumpBtn}
    </div>
  `;
}

export function renderSessionCollabBadge(session, { UI_COPY }) {
  const sum = session?.collabSummary;
  if (!sum) return "";
  const running = Number(sum.runningSubagentCount ?? sum.runningCount ?? 0);
  if (running <= 0) return "";
  const cCopy = UI_COPY?.session?.collab || {};
  const sourcePeers = Array.isArray(sum.subagents) && sum.subagents.length > 0 ? sum.subagents : sum.peers || [];
  const runningPeers = sourcePeers.filter((p) => p?.status === "running" || p?.status === "waiting");
  const peerNames = (runningPeers.length > 0 ? runningPeers : sourcePeers)
    .map((p) => p?.title || p?.engine)
    .filter(Boolean)
    .join(", ");
  const label = String(cCopy.sidebarRunning || "{n} running").replace("{n}", String(running));
  return `<span class="collab-sidebar-badge is-running" title="${esc(peerNames || label)}">↳ ${esc(label)}</span>`;
}

function shortenRunningToolName(rawName) {
  const raw = String(rawName || "").trim();
  if (!raw) return "";
  let short = raw;
  if (short.includes("__")) short = short.split("__").pop() || short;
  else if (short.includes(":")) short = short.split(":").pop() || short;
  else if (short.includes(".") && !short.includes("/") && !short.includes("\\")) {
    short = short.split(".").pop() || short;
  }
  short = short.trim();
  return short.length > 28 ? `${short.slice(0, 27)}…` : short;
}

function classifyRunningToolStep(step, sessCopy, { UI_COPY, localizeToolMeta } = {}) {
  const variant = String(step?.variant || step?.category || "").toLowerCase();
  const rawName = String(step?.name || "").trim();
  const lowName = rawName.toLowerCase();
  const shortTool = shortenRunningToolName(rawName);
  const toolMeta = shortTool ? resolveStepToolMeta(rawName, UI_COPY, localizeToolMeta) : null;
  const toolDisplayName =
    toolMeta?.known && toolMeta.name && toolMeta.name !== shortTool
      ? `${toolMeta.name} · ${shortTool}`
      : shortTool;
  const toolDescription = toolMeta?.description || "";

  if (variant === "bash" || /(?:shell|command|cmd|bash|pwsh|powershell|exec|terminal|run_checks|run_code)/i.test(lowName)) {
    return {
      phase: "command",
      label: sessCopy.runningCommand || "执行命令中…",
      toolName: shortTool,
      toolDisplayName,
      toolDescription,
    };
  }
  if (variant === "read" || variant === "image" || /(?:read|view|list|cat|head|tail|outline|slices|\bls\b)/i.test(lowName)) {
    return {
      phase: "read",
      label: sessCopy.runningRead || "读取文件中…",
      toolName: shortTool,
      toolDisplayName,
      toolDescription,
    };
  }
  if (variant === "edit" || variant === "write" || /(?:edit|write|patch|replace|delete_file|move_file|create_file)/i.test(lowName)) {
    return {
      phase: "edit",
      label: sessCopy.runningEdit || "编辑文件中…",
      toolName: shortTool,
      toolDisplayName,
      toolDescription,
    };
  }
  if (variant === "search" || (variant !== "web" && /(?:search|grep|glob|find|ripgrep|\brg\b)/i.test(lowName))) {
    return {
      phase: "search",
      label: sessCopy.runningSearch || "搜索代码中…",
      toolName: shortTool,
      toolDisplayName,
      toolDescription,
    };
  }
  return {
    phase: "tool",
    label: sessCopy.runningTool || "调用工具中…",
    toolName: shortTool,
    toolDisplayName,
    toolDescription,
  };
}

/**
 * Infer the current live running phase label from the last active timeline item.
 */
export function resolveRunningPhaseInfo(detail, { UI_COPY, localizeToolMeta } = {}) {
  if (!detail || detail.status !== "running") return null;
  const sessCopy = UI_COPY?.session || {};
  const toolOpts = { UI_COPY, localizeToolMeta };
  const items = Array.isArray(detail.timeline) ? detail.timeline : [];
  if (items.length === 0) {
    return {
      phase: "waiting",
      label: sessCopy.runningWaiting || "等待响应中…",
      toolName: "",
      toolDisplayName: "",
      toolDescription: "",
    };
  }
  const lastItem = items[items.length - 1];
  if (!lastItem || lastItem.kind === "user") {
    return {
      phase: "waiting",
      label: sessCopy.runningWaiting || "等待响应中…",
      toolName: "",
      toolDisplayName: "",
      toolDescription: "",
    };
  }
  if (lastItem.kind === "assistant") {
    return {
      phase: "generating",
      label: sessCopy.runningGenerating || "生成中…",
      toolName: "",
      toolDisplayName: "",
      toolDescription: "",
    };
  }
  if (lastItem.kind === "thinking" || lastItem.kind === "thought") {
    return {
      phase: "thinking",
      label: sessCopy.runningThinking || "思考中…",
      toolName: "",
      toolDisplayName: "",
      toolDescription: "",
    };
  }
  if (lastItem.kind === "process_group" || lastItem.kind === "tool_group") {
    const steps = Array.isArray(lastItem.steps) ? lastItem.steps : [];
    const activeStep =
      steps.slice().reverse().find((s) => s?.status === "running") ||
      (steps.length > 0 ? steps[steps.length - 1] : null);
    if (activeStep) {
      const sk = String(activeStep.stepKind || "").toLowerCase();
      if (sk === "thinking" || sk === "thought") {
        return {
          phase: "thinking",
          label: sessCopy.runningThinking || "思考中…",
          toolName: "",
          toolDisplayName: "",
          toolDescription: "",
        };
      }
      if (sk === "commentary") {
        return {
          phase: "generating",
          label: sessCopy.runningGenerating || "生成中…",
          toolName: "",
          toolDisplayName: "",
          toolDescription: "",
        };
      }
      if (sk === "collab") {
        const peerShort = shortenRunningToolName(activeStep.collab?.peerTitle || activeStep.name || "");
        return {
          phase: "tool",
          label: sessCopy.runningTool || "调用工具中…",
          toolName: peerShort,
          toolDisplayName: peerShort,
          toolDescription: "",
        };
      }
      return classifyRunningToolStep(activeStep, sessCopy, toolOpts);
    }
    const legacyTools = Array.isArray(lastItem.tools) ? lastItem.tools : [];
    if (legacyTools.length > 0) {
      const lastTool = legacyTools[legacyTools.length - 1];
      return classifyRunningToolStep({ name: lastTool?.name || "" }, sessCopy, toolOpts);
    }
    const latestVar = String(lastItem.latestSummary?.variant || "").toLowerCase();
    if (latestVar === "thinking") {
      return {
        phase: "thinking",
        label: sessCopy.runningThinking || "思考中…",
        toolName: "",
        toolDisplayName: "",
        toolDescription: "",
      };
    }
    if (latestVar === "commentary") {
      return {
        phase: "generating",
        label: sessCopy.runningGenerating || "生成中…",
        toolName: "",
        toolDisplayName: "",
        toolDescription: "",
      };
    }
    if (latestVar) {
      return classifyRunningToolStep({ variant: latestVar, name: lastItem.latestSummary?.text || "" }, sessCopy, toolOpts);
    }
  }
  return {
    phase: "waiting",
    label: sessCopy.runningWaiting || "等待响应中…",
    toolName: "",
    toolDisplayName: "",
    toolDescription: "",
  };
}

export function parseAskOptionDisplay(rawLabel) {
  const text = String(rawLabel || "").trim();
  const prefixMatch = text.match(/^(?:\((?:Recommended|recommended|推奨)\)|（推荐）)\s*(.+)$/);
  if (prefixMatch && prefixMatch[1]) {
    return { label: prefixMatch[1].trim(), recommended: true, raw: text };
  }
  const suffixMatch = text.match(/^(.+?)\s*(?:\((?:Recommended|recommended|推奨)\)|（推荐）)$/);
  if (suffixMatch && suffixMatch[1]) {
    return { label: suffixMatch[1].trim(), recommended: true, raw: text };
  }
  return { label: text, recommended: false, raw: text };
}

export function formatAskReplyText(questions, selectedMap) {
  const list = Array.isArray(questions) ? questions : [];
  if (!list.length || !selectedMap || typeof selectedMap.get !== "function") return "";
  const answered = [];
  for (let qIdx = 0; qIdx < list.length; qIdx += 1) {
    const q = list[qIdx];
    const picked = selectedMap.get(qIdx);
    if (!q || !picked || picked.size === 0) continue;
    const opts = Array.isArray(q.options) ? q.options : [];
    const labels = Array.from(picked)
      .sort((a, b) => a - b)
      .map((oIdx) => {
        const opt = opts[oIdx];
        const raw = typeof opt === "string" ? opt : opt?.label || opt?.description || "";
        return parseAskOptionDisplay(raw).label;
      })
      .filter(Boolean);
    if (labels.length > 0) {
      answered.push({ qIdx, q, labels });
    }
  }
  if (answered.length === 0) return "";
  if (list.length === 1) {
    const first = answered[0].labels;
    return first.length === 1 ? first[0] : first.map((l) => `- ${l}`).join("\n");
  }
  return answered
    .map((entry, idx) => {
      const label = entry.q.header || String(entry.q.question || "").slice(0, 48) || `#${entry.qIdx + 1}`;
      return `${idx + 1}. ${label}: ${entry.labels.join(", ")}`;
    })
    .join("\n");
}

export function renderPendingAskCardMarkup(
  detail,
  {
    UI_COPY,
    ICONS,
    selectedAskOptions = null,
    canReply = Boolean(detail?.canReply),
    canStop = Boolean(detail?.canStop),
    sending = false,
    stopping = false,
  } = {}
) {
  if (!detail || detail.status !== "waiting") return "";
  const questions = Array.isArray(detail.pendingQuestion?.questions) ? detail.pendingQuestion.questions : [];
  if (questions.length === 0) return "";

  const sessCopy = UI_COPY?.session || {};
  const title = sessCopy.askCardTitle || "Awaiting Your Input";
  const singleHint = sessCopy.askSingleHint || "Single choice";
  const multiHint = sessCopy.askMultiHint || "Multi-select";
  const recBadge = sessCopy.askRecommended || "Recommended";
  const sendLabel = sessCopy.askSendReply || "Send Selected";
  const fillLabel = sessCopy.askFillInput || "Edit in Input";
  const hintText = sessCopy.askReplyHint || "Pick an option, type a custom reply below, or stop this session";
  const stopLabel = stopping ? sessCopy.stopping || "Stopping..." : sessCopy.stopShort || sessCopy.stop || "Stop";
  const stopIcon = ICONS?.stop || "";

  let hasOptions = false;
  let hasSelection = false;

  const questionsHtml = questions
    .map((q, qIdx) => {
      const opts = Array.isArray(q?.options) ? q.options : [];
      if (opts.length > 0) hasOptions = true;
      const pickedSet = selectedAskOptions && typeof selectedAskOptions.get === "function" ? selectedAskOptions.get(qIdx) : null;
      if (pickedSet && pickedSet.size > 0) hasSelection = true;

      const modeTag = opts.length > 0 ? (q.multiSelect ? multiHint : singleHint) : "";
      const qHeader = String(q?.header || "").trim();
      const qPrompt = String(q?.question || "").trim();

      const optsHtml = opts.length
        ? `<div class="ask-options-list" role="${q.multiSelect ? "group" : "radiogroup"}" aria-label="${esc(qPrompt || title)}">
            ${opts
              .map((opt, oIdx) => {
                const rawLabel = typeof opt === "string" ? opt : opt?.label || "";
                const optDesc = typeof opt === "object" && opt ? String(opt.description || "").trim() : "";
                const parsed = parseAskOptionDisplay(rawLabel);
                const isSelected = Boolean(pickedSet && pickedSet.has(oIdx));
                const checkGlyph = isSelected ? (q.multiSelect ? "✓" : "●") : "";
                const innerHtml = `
                  <span class="ask-opt-indicator${q.multiSelect ? " is-multi" : ""}" aria-hidden="true">${checkGlyph}</span>
                  <span class="ask-opt-content">
                    <span class="ask-opt-main">
                      <span class="ask-opt-index">${oIdx + 1}.</span>
                      <span class="ask-opt-label">${esc(parsed.label)}</span>
                      ${parsed.recommended ? `<span class="ask-opt-badge">${esc(recBadge)}</span>` : ""}
                    </span>
                    ${optDesc ? `<span class="ask-opt-desc">${esc(optDesc)}</span>` : ""}
                  </span>
                `;
                if (!canReply) {
                  return `<div class="ask-option-btn is-readonly">${innerHtml}</div>`;
                }
                return `
                  <button
                    type="button"
                    class="ask-option-btn${isSelected ? " is-selected" : ""}"
                    data-action="toggle-ask-option"
                    data-session-id="${esc(detail.id || "")}"
                    data-q-idx="${qIdx}"
                    data-opt-idx="${oIdx}"
                    aria-pressed="${isSelected ? "true" : "false"}"
                  >${innerHtml}</button>
                `;
              })
              .join("")}
          </div>`
        : "";

      return `
        <div class="ask-question-item">
          ${
            qHeader || modeTag
              ? `<div class="ask-q-meta">
                  ${qHeader ? `<span class="ask-q-header">${esc(qHeader)}</span>` : ""}
                  ${modeTag ? `<span class="ask-q-mode">${esc(modeTag)}</span>` : ""}
                </div>`
              : ""
          }
          ${qPrompt ? `<div class="ask-q-prompt">${esc(qPrompt)}</div>` : ""}
          ${optsHtml}
        </div>
      `;
    })
    .join("");

  const showSendActions = canReply && hasOptions;
  const showStopBtn = Boolean(canStop);
  const actionsHtml =
    showSendActions || showStopBtn
      ? `<div class="ask-card-actions">
          ${
            showSendActions
              ? `<button type="button" class="btn btn-gold btn-compact" data-action="send-ask-reply" data-session-id="${esc(detail.id || "")}" ${
                  hasSelection && !sending ? "" : "disabled"
                }>${esc(sendLabel)}</button>
                <button type="button" class="btn btn-ghost btn-compact" data-action="fill-ask-reply" data-session-id="${esc(detail.id || "")}" ${
                  hasSelection && !sending ? "" : "disabled"
                }>${esc(fillLabel)}</button>`
              : ""
          }
          ${
            showStopBtn
              ? `<button type="button" class="btn btn-danger btn-compact" data-action="stop-session" ${stopping ? "disabled" : ""}>${stopIcon}<span>${esc(
                  stopLabel
                )}</span></button>`
              : ""
          }
        </div>`
      : "";

  const customInputHtml = canReply
    ? `<input type="text" id="ask-custom-input" class="permission-deny-input" data-ask-custom-session="${esc(detail.id || "")}" placeholder="${esc(sessCopy.askCustomPlaceholder || "Optional: type a custom answer or note")}" autocomplete="off" />`
    : "";

  return `
    <section class="ask-question-card" data-ask-session="${esc(detail.id || "")}" role="region" aria-label="${esc(title)}">
      <div class="ask-card-head">
        <span class="ask-card-dot" aria-hidden="true"></span>
        <span class="ask-card-tag">${esc(title)}</span>
        ${questions.length > 1 ? `<span class="ask-card-count">${questions.length}</span>` : ""}
      </div>
      <div class="ask-card-questions">${questionsHtml}</div>
      ${customInputHtml}
      <div class="ask-card-foot">
        <span class="ask-card-hint">${esc(hintText)}</span>
        ${actionsHtml}
      </div>
    </section>
  `;
}

export function renderTimelineRunningBarMarkup(detail, { UI_COPY, localizeToolMeta } = {}) {
  const info = resolveRunningPhaseInfo(detail, { UI_COPY, localizeToolMeta });
  if (!info) return "";
  const toolDisplay = info.toolDisplayName || info.toolName;
  const toolTitle = info.toolDescription || info.toolName;
  const toolHtml = toolDisplay
    ? `<span class="timeline-running-tool" title="${esc(toolTitle)}">${esc(toolDisplay)}</span>`
    : "";
  return `<div class="timeline-running-bar" role="status" aria-live="polite" data-phase="${esc(info.phase)}" data-tool="${esc(info.toolName)}" data-tool-display="${esc(toolDisplay)}"><span class="timeline-running-dot" aria-hidden="true"></span><span class="timeline-running-label">${esc(info.label)}</span>${toolHtml}</div>`;
}
