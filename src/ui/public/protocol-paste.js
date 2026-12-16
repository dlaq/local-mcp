import { buildPeerJoinRequestBody, extractLocalMcpUriFromText, parseLocalMcpUri } from "./peer-uri.js";

export const DEFAULT_PROTOCOL_PAIR_COPY = Object.freeze({
  tag: "PEER // JOIN",
  title: "设备互联配对",
  prompt: "检测到设备配对口令，是否立即关联该设备？",
  targetLabel: "目标节点",
  deviceLabel: "设备 ID",
  codeLabel: "配对口令",
  uriLabel: "协议地址",
  confirmBtn: "立即关联",
  connectingBtn: "关联中...",
  cancelBtn: "取消",
  closeLabel: "关闭",
  successToast: "已发起设备关联请求",
  pendingToast: "已检测到配对口令并派发关联事件",
  errorToast: "设备关联失败",
});

const EXCLUDED_INPUT_TYPES = new Set([
  "password",
  "hidden",
  "file",
  "checkbox",
  "radio",
  "submit",
  "button",
  "reset",
  "range",
  "color",
  "date",
  "time",
  "number",
]);

const FALLBACK_STYLE_ID = "lmcp-protocol-join-styles";
const MODAL_DOM_ID = "lmcp-protocol-join-modal";

const LUCIDE_LINK_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/></svg>';

const LUCIDE_CLOSE_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';

function escHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function resolveCopy(getCopy) {
  const custom = typeof getCopy === "function" ? getCopy() : getCopy;
  return {
    ...DEFAULT_PROTOCOL_PAIR_COPY,
    ...(custom && typeof custom === "object" ? custom : {}),
  };
}

export function detectProtocolJoinInText(text, options = {}) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const direct = parseLocalMcpUri(raw, options);
  if (direct.ok) return direct;
  const extracted = extractLocalMcpUriFromText(raw, { ...options, returnParsed: true });
  return extracted && extracted.ok ? extracted : null;
}

export function isInterceptableInputElement(el, options = {}) {
  if (!el || typeof el !== "object") return false;
  if (el.disabled || el.readOnly) return false;
  const attrIgnore = typeof el.getAttribute === "function" ? el.getAttribute("data-protocol-paste-ignore") : "";
  if (attrIgnore === "1" || el.dataset?.protocolPasteIgnore === "1") return false;
  if (typeof options.shouldInterceptElement === "function") {
    return Boolean(options.shouldInterceptElement(el));
  }
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const inputType = String(el.type || "text").trim().toLowerCase();
    return !EXCLUDED_INPUT_TYPES.has(inputType);
  }
  return Boolean(el.isContentEditable);
}

function readElementTextValue(el) {
  if (!el || typeof el !== "object") return "";
  if (typeof el.value === "string") return el.value;
  if (el.isContentEditable && typeof el.textContent === "string") return el.textContent;
  return "";
}

function clearElementTextValue(el, win) {
  if (!el || typeof el !== "object") return;
  if (typeof el.value === "string") {
    el.value = "";
    try {
      const InputEvt = win?.Event || Event;
      el.dispatchEvent?.(new InputEvt("input", { bubbles: true }));
    } catch {}
  } else if (el.isContentEditable) {
    el.textContent = "";
  }
}

export async function dispatchProtocolJoinRequest(parsed, options = {}) {
  if (!parsed || !parsed.ok || !parsed.protocolUri) {
    return { ok: false, error: "Invalid protocol pairing URI" };
  }
  const win = options.win || (typeof window !== "undefined" ? window : globalThis);
  const fetchImpl = options.fetchImpl || (typeof win?.fetch === "function" ? win.fetch.bind(win) : globalThis.fetch);
  const joinEndpoint = String(options.joinEndpoint || "/api/peers/join").trim() || "/api/peers/join";
  const detail = {
    uri: parsed.protocolUri,
    parsed,
    source: options.trigger || options.source || "paste",
    targetId: options.targetId || "",
  };

  let eventDefaultPrevented = false;
  try {
    const EventCtor = win?.CustomEvent || globalThis.CustomEvent;
    if (typeof EventCtor === "function" && typeof win?.dispatchEvent === "function") {
      const evt = new EventCtor("localmcp:join-uri", {
        detail,
        cancelable: true,
        bubbles: true,
      });
      win.dispatchEvent(evt);
      eventDefaultPrevented = Boolean(evt.defaultPrevented);
    }
  } catch {}

  if (typeof options.onConfirmJoin === "function") {
    return await options.onConfirmJoin(parsed, { ...options, eventDefaultPrevented });
  }

  if (typeof fetchImpl !== "function") {
    return { ok: true, pendingBackend: true, handledByEvent: eventDefaultPrevented, status: 0 };
  }

  try {
    const requestBody = buildPeerJoinRequestBody(parsed) || {
      uri: parsed.protocolUri,
      code: parsed.code,
      token: parsed.token,
      targetOrigin: parsed.origin || "",
      origin: parsed.origin,
      host: parsed.host,
      deviceId: parsed.deviceId,
      name: parsed.name,
      payload: parsed.payload,
    };
    const res = await fetchImpl(joinEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(requestBody),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      return { ok: true, mode: "api", status: res.status, data, handledByEvent: eventDefaultPrevented };
    }
    if (res.status === 404 || res.status === 501) {
      return {
        ok: true,
        pendingBackend: true,
        status: res.status,
        handledByEvent: eventDefaultPrevented,
        data,
      };
    }
    return {
      ok: false,
      status: res.status,
      error: String(data?.error || `HTTP ${res.status}`),
      data,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err?.message || "Network error",
    };
  }
}

function ensureFallbackStyles(doc) {
  if (!doc || !doc.head || doc.getElementById?.(FALLBACK_STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = FALLBACK_STYLE_ID;
  style.textContent = [
    ".lmcp-proto-backdrop{position:fixed;top:var(--app-vtop,0px);left:0;right:0;bottom:auto;height:var(--app-vh,100dvh);z-index:95;background:rgba(0,0,0,0.62);display:flex;align-items:center;justify-content:center;padding:16px;}",
    ".lmcp-proto-card{width:100%;max-width:460px;max-height:min(88dvh,calc(var(--app-vh,100dvh) - 32px));display:flex;flex-direction:column;background:var(--card,#191815);color:var(--fg,#f2efe9);border:1px solid var(--border-strong,rgba(242,239,233,0.22));border-top:2px solid var(--gold,#dfb053);border-radius:3px;box-shadow:0 16px 40px -16px rgba(0,0,0,0.72);overflow:hidden;font-family:var(--font-sans,system-ui,sans-serif);}",
    ".lmcp-proto-head{padding:11px 16px;border-bottom:1px solid var(--border,rgba(242,239,233,0.11));display:flex;align-items:center;justify-content:space-between;gap:10px;flex-shrink:0;}",
    ".lmcp-proto-head-left{display:flex;align-items:center;gap:10px;min-width:0;}",
    ".lmcp-proto-tag{font-family:var(--font-mono,monospace);font-size:13px;font-weight:600;color:var(--muted,#9e988e);white-space:nowrap;}",
    ".lmcp-proto-title{margin:0;font-size:15.5px;font-weight:600;line-height:1.3;color:var(--fg,#f2efe9);}",
    ".lmcp-proto-close{appearance:none;width:28px;height:28px;border:1px solid var(--border,rgba(242,239,233,0.12));border-radius:2px;background:transparent;color:var(--muted,#9e988e);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;}",
    ".lmcp-proto-close:hover{color:var(--fg,#f2efe9);border-color:var(--gold,#dfb053);}",
    ".lmcp-proto-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:12px;font-size:14px;}",
    ".lmcp-proto-prompt-row{display:flex;align-items:flex-start;gap:10px;font-size:14px;line-height:1.5;}",
    ".lmcp-proto-icon{width:28px;height:28px;border-radius:2px;background:var(--gold-soft,rgba(223,176,83,0.16));color:var(--gold,#dfb053);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;}",
    ".lmcp-proto-prompt{margin:2px 0 0;font-size:14px;font-weight:600;color:var(--fg,#f2efe9);}",
    ".lmcp-proto-meta{padding:10px 12px;border:1px solid var(--border,rgba(242,239,233,0.11));border-radius:2px;background:var(--elevated,#22201c);display:flex;flex-direction:column;gap:6px;}",
    ".lmcp-proto-meta-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-size:13px;}",
    ".lmcp-proto-meta-k{color:var(--muted,#9e988e);flex-shrink:0;}",
    ".lmcp-proto-meta-v{font-family:var(--font-mono,monospace);color:var(--fg,#f2efe9);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}",
    ".lmcp-proto-err{padding:8px 10px;border-left:2px solid #e55353;background:rgba(229,83,83,0.12);color:#e55353;font-size:13px;border-radius:2px;}",
    ".lmcp-proto-foot{padding:12px 16px calc(12px + var(--safe-area-bottom,env(safe-area-inset-bottom,0px)));border-top:1px solid var(--border,rgba(242,239,233,0.11));display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-shrink:0;}",
    ".lmcp-proto-btn{appearance:none;height:32px;padding:0 14px;border-radius:2px;border:1px solid var(--border-strong,rgba(242,239,233,0.22));background:var(--elevated,#22201c);color:var(--fg,#f2efe9);font-size:13.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;}",
    ".lmcp-proto-btn:disabled{opacity:0.6;cursor:not-allowed;}",
    ".lmcp-proto-btn-gold{background:var(--gold,#dfb053);color:#16130d;border-color:rgba(22,21,19,0.16);}",
  ].join("\n");
  doc.head.appendChild(style);
}

export function showProtocolJoinConfirmModal(options = {}) {
  const {
    parsed,
    trigger = "paste",
    targetElement = null,
    clearOnConfirm = false,
    getCopy,
    doc = typeof document !== "undefined" ? document : null,
    win = typeof window !== "undefined" ? window : globalThis,
    onConfirmJoin,
    onToast,
    joinEndpoint = "/api/peers/join",
    fetchImpl,
  } = options;

  if (!doc || !doc.body || !parsed?.ok) return null;
  ensureFallbackStyles(doc);

  const existing = doc.getElementById?.(MODAL_DOM_ID);
  if (existing) existing.remove();

  const c = resolveCopy(getCopy);
  const backdrop = doc.createElement("div");
  backdrop.id = MODAL_DOM_ID;
  backdrop.className = "modal-backdrop lmcp-proto-backdrop";
  backdrop.setAttribute("data-protocol-join-modal", "1");

  const metaRows = [];
  const targetLabelVal = parsed.name || parsed.host || parsed.origin || "";
  if (targetLabelVal) {
    metaRows.push(
      `<div class="lmcp-proto-meta-row"><span class="lmcp-proto-meta-k">${escHtml(c.targetLabel)}</span><span class="lmcp-proto-meta-v">${escHtml(targetLabelVal)}</span></div>`
    );
  }
  if (parsed.deviceId) {
    metaRows.push(
      `<div class="lmcp-proto-meta-row"><span class="lmcp-proto-meta-k">${escHtml(c.deviceLabel)}</span><span class="lmcp-proto-meta-v">${escHtml(parsed.deviceId)}</span></div>`
    );
  }
  if (parsed.code) {
    metaRows.push(
      `<div class="lmcp-proto-meta-row"><span class="lmcp-proto-meta-k">${escHtml(c.codeLabel)}</span><span class="lmcp-proto-meta-v">${escHtml(parsed.code)}</span></div>`
    );
  }
  metaRows.push(
    `<div class="lmcp-proto-meta-row"><span class="lmcp-proto-meta-k">${escHtml(c.uriLabel)}</span><span class="lmcp-proto-meta-v">${escHtml(parsed.protocolUri)}</span></div>`
  );

  backdrop.innerHTML = `
    <div class="modal-card lmcp-proto-card" role="dialog" aria-modal="true" aria-labelledby="lmcp-proto-title">
      <div class="modal-head hg-hatch lmcp-proto-head">
        <div class="modal-head-left lmcp-proto-head-left">
          <span class="modal-tag lmcp-proto-tag">[ ${escHtml(c.tag)} ]</span>
          <h3 class="modal-title lmcp-proto-title" id="lmcp-proto-title">${escHtml(c.title)}</h3>
        </div>
        <button type="button" class="btn btn-icon btn-compact lmcp-proto-close" data-proto-action="cancel" aria-label="${escHtml(c.closeLabel)}">${LUCIDE_CLOSE_SVG}</button>
      </div>
      <div class="modal-body lmcp-proto-body">
        <div class="lmcp-proto-prompt-row">
          <span class="lmcp-proto-icon">${LUCIDE_LINK_SVG}</span>
          <p class="lmcp-proto-prompt">${escHtml(c.prompt)}</p>
        </div>
        <div class="lmcp-proto-meta">${metaRows.join("")}</div>
        <div class="lmcp-proto-err" id="lmcp-proto-error" hidden></div>
      </div>
      <div class="modal-foot lmcp-proto-foot">
        <button type="button" class="btn lmcp-proto-btn" data-proto-action="cancel">${escHtml(c.cancelBtn)}</button>
        <button type="button" class="btn btn-gold lmcp-proto-btn lmcp-proto-btn-gold" data-proto-action="confirm">${escHtml(c.confirmBtn)}</button>
      </div>
    </div>
  `;

  let busy = false;
  const closeModal = () => {
    doc.removeEventListener?.("keydown", onEscKey, true);
    backdrop.remove();
  };
  const onEscKey = (ev) => {
    if (ev.key === "Escape" && !busy) {
      ev.preventDefault();
      ev.stopPropagation();
      closeModal();
    }
  };
  doc.addEventListener?.("keydown", onEscKey, true);

  const confirmBtn = backdrop.querySelector('[data-proto-action="confirm"]');
  const cancelBtns = backdrop.querySelectorAll('[data-proto-action="cancel"]');
  const errEl = backdrop.querySelector("#lmcp-proto-error");

  backdrop.addEventListener("click", async (ev) => {
    const target = ev.target;
    if (target === backdrop && !busy) {
      closeModal();
      return;
    }
    const actionBtn = target?.closest?.("[data-proto-action]");
    if (!actionBtn) return;
    const action = actionBtn.getAttribute("data-proto-action");
    if (action === "cancel") {
      if (!busy) closeModal();
      return;
    }
    if (action === "confirm" && !busy) {
      busy = true;
      if (errEl) {
        errEl.hidden = true;
        errEl.textContent = "";
      }
      if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = c.connectingBtn;
      }
      for (const btn of cancelBtns) btn.disabled = true;

      const result = await dispatchProtocolJoinRequest(parsed, {
        trigger,
        targetId: targetElement?.id || "",
        win,
        onConfirmJoin,
        joinEndpoint,
        fetchImpl,
      });

      busy = false;
      if (result?.ok) {
        if (clearOnConfirm && targetElement) {
          clearElementTextValue(targetElement, win);
        }
        closeModal();
        const toastText =
          result.pendingBackend && !result.handledByEvent ? c.pendingToast : c.successToast;
        onToast?.(toastText, false);
      } else {
        if (confirmBtn) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = c.confirmBtn;
        }
        for (const btn of cancelBtns) btn.disabled = false;
        const msg = String(result?.error || c.errorToast);
        if (errEl) {
          errEl.textContent = msg;
          errEl.hidden = false;
        }
        onToast?.(msg, true);
      }
    }
  });

  doc.body.appendChild(backdrop);
  try {
    confirmBtn?.focus?.();
  } catch {}
  return {
    el: backdrop,
    close: closeModal,
  };
}

export function installProtocolPasteInterceptor(options = {}) {
  const root = options.root || (typeof document !== "undefined" ? document : null);
  const win = options.win || (typeof window !== "undefined" ? window : globalThis);
  const doc = options.doc || (root && root.body ? root : typeof document !== "undefined" ? document : null);
  if (!root || typeof root.addEventListener !== "function") {
    return {
      dispose() {},
      detect: (text) => detectProtocolJoinInText(text, options),
      promptJoin: () => null,
    };
  }

  const triggerPrompt = (context) => {
    if (typeof options.showConfirmPrompt === "function") {
      return options.showConfirmPrompt({
        ...context,
        confirm: () =>
          dispatchProtocolJoinRequest(context.parsed, {
            trigger: context.trigger,
            targetId: context.targetElement?.id || "",
            win,
            onConfirmJoin: options.onConfirmJoin,
            joinEndpoint: options.joinEndpoint,
            fetchImpl: options.fetchImpl,
          }),
      });
    }
    return showProtocolJoinConfirmModal({
      ...context,
      getCopy: options.getCopy,
      doc,
      win,
      onConfirmJoin: options.onConfirmJoin,
      onToast: options.onToast,
      joinEndpoint: options.joinEndpoint,
      fetchImpl: options.fetchImpl,
    });
  };

  const onPaste = (e) => {
    const target = e.target;
    if (!isInterceptableInputElement(target, options)) return;
    const text = e.clipboardData?.getData?.("text/plain") || "";
    const parsed = detectProtocolJoinInText(text, options);
    if (!parsed) return;
    e.preventDefault?.();
    e.stopImmediatePropagation?.();
    e.stopPropagation?.();
    triggerPrompt({ parsed, trigger: "paste", targetElement: target, clearOnConfirm: false });
  };

  const onSubmit = (e) => {
    const form = e.target;
    if (!form || typeof form.querySelectorAll !== "function") return;
    const fields = form.querySelectorAll("input, textarea");
    for (const field of fields) {
      if (!isInterceptableInputElement(field, options)) continue;
      const parsed = detectProtocolJoinInText(readElementTextValue(field), options);
      if (parsed) {
        e.preventDefault?.();
        e.stopImmediatePropagation?.();
        e.stopPropagation?.();
        triggerPrompt({ parsed, trigger: "submit", targetElement: field, clearOnConfirm: true });
        return;
      }
    }
  };

  const onKeyDown = (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    const target = e.target;
    if (!isInterceptableInputElement(target, options)) return;
    const parsed = detectProtocolJoinInText(readElementTextValue(target), options);
    if (!parsed) return;
    e.preventDefault?.();
    e.stopImmediatePropagation?.();
    e.stopPropagation?.();
    triggerPrompt({ parsed, trigger: "enter", targetElement: target, clearOnConfirm: true });
  };

  root.addEventListener("paste", onPaste, true);
  root.addEventListener("submit", onSubmit, true);
  root.addEventListener("keydown", onKeyDown, true);

  return {
    detect: (text) => detectProtocolJoinInText(text, options),
    promptJoin(rawOrParsed, extra = {}) {
      const parsed =
        rawOrParsed && typeof rawOrParsed === "object" && rawOrParsed.ok
          ? rawOrParsed
          : detectProtocolJoinInText(rawOrParsed, options);
      if (!parsed) return null;
      return triggerPrompt({
        parsed,
        trigger: extra.trigger || "deeplink",
        targetElement: extra.targetElement || null,
        clearOnConfirm: Boolean(extra.clearOnConfirm),
      });
    },
    dispose() {
      root.removeEventListener("paste", onPaste, true);
      root.removeEventListener("submit", onSubmit, true);
      root.removeEventListener("keydown", onKeyDown, true);
    },
  };
}
