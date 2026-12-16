const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8000;
const DEFAULT_PING_TIMEOUT_MS = 3000;
const DEFAULT_QUICK_PROBE_TIMEOUT_MS = 1200;
const DEFAULT_RPC_TIMEOUT_MS = 4500;
const DEFAULT_P2P_HTTP_TIMEOUT_MS = 4000;
const CONSECUTIVE_TIMEOUT_DOWNGRADE_THRESHOLD = 2;
const MAX_P2P_HTTP_CLIENT_BYTES = 10 * 1024 * 1024;
const RETRY_DELAYS_MS = [4500, 12000, 28000];

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function base64ToUint8Array(b64) {
  const str = String(b64 || "");
  if (!str) return new Uint8Array(0);
  if (typeof atob === "function") {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(str, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(0);
}

function concatUint8Arrays(chunks, totalBytes) {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

function normalizeIp(raw) {
  const s = String(raw || "").trim().replace(/^\[|\]$/g, "").split("%")[0];
  if (!s) return "";
  if (s.toLowerCase().startsWith("::ffff:")) return s.slice(7);
  return s;
}

function isLoopbackIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  return ip === "::1" || ip.startsWith("127.");
}

function isPrivateOrLocalIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (isLoopbackIp(ip)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    const [a, b] = ip.split(".").map((n) => Number(n));
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  return (
    lower.startsWith("fe8") ||
    lower.startsWith("fe9") ||
    lower.startsWith("fea") ||
    lower.startsWith("feb") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd")
  );
}

async function readBrowserSelectedPair(pc) {
  if (!pc || typeof pc.getStats !== "function") return null;
  try {
    const stats = await pc.getStats();
    let activePair = null;
    let transportSelectedId = "";
    stats.forEach((report) => {
      if (report.type === "transport" && report.selectedCandidatePairId) {
        transportSelectedId = report.selectedCandidatePairId;
      }
    });
    if (transportSelectedId) {
      activePair = stats.get(transportSelectedId) || null;
    }
    if (!activePair) {
      stats.forEach((report) => {
        if (report.type === "candidate-pair" && (report.nominated || report.state === "succeeded")) {
          if (!activePair || report.nominated) activePair = report;
        }
      });
    }
    if (!activePair) return null;
    const loc = stats.get(activePair.localCandidateId) || null;
    const rem = stats.get(activePair.remoteCandidateId) || null;
    return {
      localType: String(loc?.candidateType || ""),
      remoteType: String(rem?.candidateType || ""),
      localIp: normalizeIp(loc?.address || loc?.ip || ""),
      remoteIp: normalizeIp(rem?.address || rem?.ip || ""),
      rttMs:
        typeof activePair.currentRoundTripTime === "number" && Number.isFinite(activePair.currentRoundTripTime)
          ? Math.max(1, Math.round(activePair.currentRoundTripTime * 1000))
          : null,
    };
  } catch {
    return null;
  }
}

export function resolveFinalRouteKind(serverRouteKind, browserPair, serverPair) {
  const srvKind =
    serverRouteKind === "local"
      ? "local"
      : serverRouteKind === "lan"
        ? "lan"
        : serverRouteKind === "p2p"
          ? "p2p"
          : "";
  const remIp = normalizeIp(serverPair?.remoteIp || browserPair?.remoteIp || "");
  const locIp = normalizeIp(serverPair?.localIp || browserPair?.localIp || "");
  if (srvKind === "local" || isLoopbackIp(remIp) || isLoopbackIp(locIp)) {
    return "local";
  }
  if (locIp && remIp && locIp === remIp && isPrivateOrLocalIp(remIp)) {
    return "local";
  }
  if (
    (browserPair?.localType === "srflx" || browserPair?.remoteType === "srflx") &&
    remIp &&
    !isPrivateOrLocalIp(remIp)
  ) {
    return "p2p";
  }
  if (srvKind) return srvKind;
  if (remIp && isPrivateOrLocalIp(remIp) && (!locIp || isPrivateOrLocalIp(locIp))) {
    return "lan";
  }
  return "p2p";
}

export function createBrowserWebRtcP2pClient({
  sendSignal,
  canUpgrade = () => true,
  getRetryDelaysMs = null,
  onActivated = null,
  onRouteChanged = null,
  onDowngraded = null,
  onMessage = null,
  onStateChange = null,
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
} = {}) {
  let pc = null;
  let dc = null;
  let active = false;
  let state = "idle";
  let peerId = "";
  let attemptSeq = 0;
  let activeAttemptId = "";
  let routeKind = "relay";
  let pairSummary = null;
  let retryAttempt = 0;
  let lastIceServers = [];
  let pendingLocalCandidates = [];
  let pendingRemoteCandidates = [];
  let remoteDescriptionSet = false;
  let handshakeTimer = null;
  let retryTimer = null;
  let disconnectProbeTimer = null;
  let pingSeq = 0;
  let rpcSeq = 0;
  let httpReqSeq = 0;
  let consecutiveTimeouts = 0;
  let quickProbePromise = null;
  const pendingPings = new Map();
  const pendingRpcs = new Map();
  const pendingHttpReqs = new Map();

  function setState(nextState) {
    if (state === nextState) return;
    state = nextState;
    onStateChange?.({ state, active, routeKind, peerId, pair: pairSummary });
  }

  function clearTimers() {
    clearTimeout(handshakeTimer);
    handshakeTimer = null;
    clearTimeout(disconnectProbeTimer);
    disconnectProbeTimer = null;
  }

  function clearRetryTimer() {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function rejectPendingRequests(reason) {
    for (const [, entry] of pendingPings.entries()) {
      clearTimeout(entry.timer);
      try {
        entry.resolve(null);
      } catch {}
    }
    pendingPings.clear();

    const err = new Error(`P2P unavailable: ${reason}`);
    err.code = "P2P_UNAVAILABLE";
    for (const [, entry] of pendingRpcs.entries()) {
      clearTimeout(entry.timer);
      try {
        entry.reject(err);
      } catch {}
    }
    pendingRpcs.clear();

    for (const [, entry] of pendingHttpReqs.entries()) {
      entry.cleanup?.();
      try {
        entry.reject(err);
      } catch {}
    }
    pendingHttpReqs.clear();
  }

  function closePeerObjects({ notifyServer = false } = {}) {
    const oldPeerId = peerId;
    const oldDc = dc;
    const oldPc = pc;
    dc = null;
    pc = null;
    peerId = "";
    activeAttemptId = "";
    remoteDescriptionSet = false;
    pendingLocalCandidates = [];
    pendingRemoteCandidates = [];
    clearTimers();

    if (oldDc) {
      try {
        oldDc.onopen = null;
        oldDc.onmessage = null;
        oldDc.onerror = null;
        oldDc.onclose = null;
        if (oldDc.readyState === "open" || oldDc.readyState === "connecting") {
          oldDc.close();
        }
      } catch {}
    }
    if (oldPc) {
      try {
        oldPc.onicecandidate = null;
        oldPc.oniceconnectionstatechange = null;
        oldPc.onconnectionstatechange = null;
        oldPc.close();
      } catch {}
    }
    if (notifyServer && oldPeerId) {
      try {
        sendSignal?.({ type: "webrtc_close", peerId: oldPeerId });
      } catch {}
    }
  }

  function scheduleQuietRetry() {
    clearRetryTimer();
    const delays =
      typeof getRetryDelaysMs === "function" ? getRetryDelaysMs() : RETRY_DELAYS_MS;
    const list = Array.isArray(delays) && delays.length > 0 ? delays : RETRY_DELAYS_MS;
    if (retryAttempt >= list.length) return;
    const waitMs = Math.max(250, Number(list[retryAttempt]) || RETRY_DELAYS_MS[0]);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (active || pc || !canUpgrade()) return;
      void startUpgrade({ iceServers: lastIceServers, isRetry: true });
    }, waitMs);
  }

  function downgrade(reason = "closed", { notifyServer = true, scheduleRetry = true } = {}) {
    const wasActive = active;
    active = false;
    consecutiveTimeouts = 0;
    quickProbePromise = null;
    routeKind = "relay";
    pairSummary = null;
    rejectPendingRequests(reason);
    closePeerObjects({ notifyServer });
    setState(reason === "handshake_timeout" || reason === "ice_failed" ? "failed" : "closed");
    if (wasActive) {
      onDowngraded?.({ reason });
    }
    if (scheduleRetry && canUpgrade()) {
      scheduleQuietRetry();
    }
  }

  function triggerQuickLossProbe(reason = "p2p_loss_timeout") {
    if (!isActive()) return Promise.resolve(false);
    if (quickProbePromise) return quickProbePromise;
    quickProbePromise = (async () => {
      try {
        const res = await measurePing(DEFAULT_QUICK_PROBE_TIMEOUT_MS, { probe: "loss_check" });
        if (!res && isActive()) {
          downgrade(reason, { notifyServer: true, scheduleRetry: true });
          return false;
        }
        return Boolean(res);
      } finally {
        quickProbePromise = null;
      }
    })();
    return quickProbePromise;
  }

  function noteTransferTimeout(source = "p2p_timeout") {
    if (!active) return;
    consecutiveTimeouts += 1;
    if (consecutiveTimeouts >= CONSECUTIVE_TIMEOUT_DOWNGRADE_THRESHOLD) {
      downgrade(source, { notifyServer: true, scheduleRetry: true });
      return;
    }
    void triggerQuickLossProbe("ping_timeout");
  }

  function noteTransferAlive() {
    consecutiveTimeouts = 0;
  }

  function isActive() {
    return Boolean(active && dc && dc.readyState === "open");
  }

  function sendJson(obj) {
    if (!dc || dc.readyState !== "open") return false;
    try {
      dc.send(JSON.stringify(obj));
      return true;
    } catch {
      downgrade("send_failed", { notifyServer: true, scheduleRetry: true });
      return false;
    }
  }

  function measurePing(timeoutMs = DEFAULT_PING_TIMEOUT_MS, { probe = "", allowUnverified = false } = {}) {
    if (!dc || dc.readyState !== "open") return Promise.resolve(null);
    if (!allowUnverified && !active) return Promise.resolve(null);
    const ts = ++pingSeq;
    const t0 = nowMs();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingPings.delete(ts);
        if (active && !allowUnverified) {
          downgrade("ping_timeout", { notifyServer: true, scheduleRetry: true });
        }
        resolve(null);
      }, timeoutMs);
      pendingPings.set(ts, { t0, timer, resolve });
      try {
        dc.send(JSON.stringify({ type: "ping", ts, ...(probe ? { probe } : {}) }));
      } catch {
        clearTimeout(timer);
        pendingPings.delete(ts);
        if (active) downgrade("ping_send_failed", { notifyServer: true, scheduleRetry: true });
        resolve(null);
      }
    });
  }

  function sendRpc(method, params = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}) {
    if (!isActive()) {
      const err = new Error("P2P channel not active");
      err.code = "P2P_UNAVAILABLE";
      return Promise.reject(err);
    }
    const reqId = `r${++rpcSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(reqId);
        noteTransferTimeout("p2p_timeout");
        const err = new Error("P2P RPC timeout");
        err.code = "P2P_TIMEOUT";
        reject(err);
      }, timeoutMs);
      pendingRpcs.set(reqId, { timer, resolve, reject });
      if (!sendJson({ type: "rpc", reqId, method, params })) {
        clearTimeout(timer);
        pendingRpcs.delete(reqId);
        const err = new Error("P2P send failed");
        err.code = "P2P_UNAVAILABLE";
        reject(err);
      }
    });
  }

  function fetchViaP2p(
    path,
    { timeoutMs = DEFAULT_P2P_HTTP_TIMEOUT_MS, responseType = "json", signal = null } = {}
  ) {
    if (signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      return Promise.reject(abortErr);
    }
    if (!isActive()) {
      const err = new Error("P2P channel not active");
      err.code = "P2P_UNAVAILABLE";
      return Promise.reject(err);
    }
    const cleanPath = String(path || "").trim();
    if (!cleanPath || !cleanPath.startsWith("/")) {
      const err = new Error("Invalid P2P HTTP path");
      err.code = "P2P_INVALID_PATH";
      return Promise.reject(err);
    }
    const id = `h${++httpReqSeq}`;
    const effTimeout = Math.max(500, Number(timeoutMs) || DEFAULT_P2P_HTTP_TIMEOUT_MS);

    return new Promise((resolve, reject) => {
      const entry = {
        id,
        responseType: responseType === "blob" || responseType === "bytes" ? responseType : "json",
        status: 200,
        contentType: "",
        headers: {},
        totalBytes: 0,
        receivedBytes: 0,
        chunks: [],
        headReceived: false,
        timer: null,
        resolve,
        reject,
        cleanup: null,
        armTimer: null,
      };

      const onAbort = () => {
        pendingHttpReqs.delete(id);
        entry.cleanup?.();
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
      };

      entry.cleanup = () => {
        clearTimeout(entry.timer);
        entry.timer = null;
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
      };

      entry.armTimer = () => {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          pendingHttpReqs.delete(id);
          entry.cleanup?.();
          noteTransferTimeout("p2p_timeout");
          const err = new Error("P2P HTTP transfer timeout");
          err.code = "P2P_TIMEOUT";
          reject(err);
        }, effTimeout);
      };

      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      entry.armTimer();
      pendingHttpReqs.set(id, entry);

      if (!sendJson({ type: "p2p_http_req", id, path: cleanPath })) {
        pendingHttpReqs.delete(id);
        entry.cleanup?.();
        const err = new Error("P2P send failed");
        err.code = "P2P_UNAVAILABLE";
        reject(err);
      }
    });
  }

  async function verifyAndActivate(myAttemptId, myDc, myPc) {
    const t0 = nowMs();
    const pong = await measurePing(Math.min(3500, handshakeTimeoutMs), {
      probe: "p2p_verify",
      allowUnverified: true,
    });
    if (activeAttemptId !== myAttemptId || dc !== myDc || pc !== myPc) return;
    if (!pong || typeof pong !== "object") {
      downgrade("verify_ping_timeout", { notifyServer: true, scheduleRetry: false });
      return;
    }
    const browserPair = await readBrowserSelectedPair(myPc);
    if (activeAttemptId !== myAttemptId || dc !== myDc || pc !== myPc) return;
    const finalRoute = resolveFinalRouteKind(pong.routeKind, browserPair, pong.pair);
    const mergedPair = {
      localType: pong.pair?.localType || browserPair?.localType || "host",
      remoteType: pong.pair?.remoteType || browserPair?.remoteType || "host",
      localIp: pong.pair?.localIp || browserPair?.localIp || "",
      remoteIp: pong.pair?.remoteIp || browserPair?.remoteIp || "",
    };
    const rttMs = Math.max(1, Math.round(pong.rttMs || nowMs() - t0));
    clearTimers();
    active = true;
    consecutiveTimeouts = 0;
    quickProbePromise = null;
    retryAttempt = 0;
    routeKind = finalRoute;
    pairSummary = mergedPair;
    setState("open");
    onActivated?.({ routeKind: finalRoute, rttMs, pair: mergedPair, peerId });
  }

  async function startUpgrade({ iceServers = [], isRetry = false } = {}) {
    if (typeof RTCPeerConnection !== "function") return false;
    if (!canUpgrade()) return false;
    if (active || pc) return false;
    if (!isRetry) {
      clearRetryTimer();
    }
    lastIceServers = Array.isArray(iceServers) ? iceServers : [];
    const myAttemptId = `p2p_${++attemptSeq}_${Date.now().toString(36)}`;
    activeAttemptId = myAttemptId;
    pendingLocalCandidates = [];
    pendingRemoteCandidates = [];
    remoteDescriptionSet = false;
    setState("connecting");

    let myPc;
    let myDc;
    try {
      myPc = new RTCPeerConnection({ iceServers: lastIceServers });
      myDc = myPc.createDataChannel("lmcp", { ordered: true });
    } catch {
      closePeerObjects({ notifyServer: false });
      setState("failed");
      return false;
    }

    pc = myPc;
    dc = myDc;

    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      if (activeAttemptId !== myAttemptId || active) return;
      downgrade("handshake_timeout", { notifyServer: true, scheduleRetry: false });
    }, handshakeTimeoutMs);

    myPc.onicecandidate = (ev) => {
      if (pc !== myPc || activeAttemptId !== myAttemptId) return;
      const cand = ev?.candidate?.candidate;
      if (!cand) return;
      if (peerId) {
        try {
          sendSignal?.({ type: "webrtc_ice", peerId, candidate: cand });
        } catch {}
      } else {
        pendingLocalCandidates.push(cand);
      }
    };

    myPc.oniceconnectionstatechange = () => {
      if (pc !== myPc || activeAttemptId !== myAttemptId) return;
      const st = myPc.iceConnectionState;
      if (st === "failed" || st === "closed") {
        downgrade(`ice_${st}`, { notifyServer: true, scheduleRetry: true });
      } else if (st === "disconnected" && active) {
        clearTimeout(disconnectProbeTimer);
        disconnectProbeTimer = setTimeout(() => {
          disconnectProbeTimer = null;
          if (pc !== myPc || !active) return;
          void measurePing(1500).then((res) => {
            if (!res && pc === myPc && active) {
              downgrade("ice_disconnected", { notifyServer: true, scheduleRetry: true });
            }
          });
        }, 350);
      } else if ((st === "connected" || st === "completed") && disconnectProbeTimer) {
        clearTimeout(disconnectProbeTimer);
        disconnectProbeTimer = null;
      }
    };

    myPc.onconnectionstatechange = () => {
      if (pc !== myPc || activeAttemptId !== myAttemptId) return;
      const st = myPc.connectionState;
      if (st === "failed" || st === "closed") {
        downgrade(`conn_${st}`, { notifyServer: true, scheduleRetry: true });
      }
    };

    myDc.onopen = () => {
      if (dc !== myDc || activeAttemptId !== myAttemptId) return;
      void verifyAndActivate(myAttemptId, myDc, myPc);
    };

    myDc.onmessage = (ev) => {
      if (dc !== myDc) return;
      let msg;
      try {
        msg = JSON.parse(String(ev.data || ""));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "pong") {
        noteTransferAlive();
        const entry = msg.ts !== undefined && msg.ts !== null ? pendingPings.get(msg.ts) : null;
        if (entry) {
          clearTimeout(entry.timer);
          pendingPings.delete(msg.ts);
          const rttMs = Math.max(1, Math.round(nowMs() - entry.t0));
          entry.resolve({ rttMs, routeKind: msg.routeKind || "", pair: msg.pair || null });
        }
        return;
      }

      if (msg.type === "rpc_res") {
        noteTransferAlive();
        const entry = msg.reqId ? pendingRpcs.get(msg.reqId) : null;
        if (entry) {
          clearTimeout(entry.timer);
          pendingRpcs.delete(msg.reqId);
          entry.resolve({
            status: Number(msg.status || 200),
            ok: Boolean(msg.ok),
            data: msg.data ?? {},
          });
        }
        return;
      }

      if (msg.type === "p2p_http_head") {
        noteTransferAlive();
        const entry = msg.id ? pendingHttpReqs.get(msg.id) : null;
        if (entry) {
          entry.headReceived = true;
          entry.status = Number(msg.status || 200);
          entry.contentType = String(msg.contentType || "");
          entry.headers = msg.headers && typeof msg.headers === "object" ? msg.headers : {};
          entry.totalBytes = Math.max(0, Number(msg.totalBytes || 0));
          entry.armTimer?.();
        }
        return;
      }

      if (msg.type === "p2p_http_chunk") {
        noteTransferAlive();
        const entry = msg.id ? pendingHttpReqs.get(msg.id) : null;
        if (entry) {
          const bytes = base64ToUint8Array(msg.data);
          entry.receivedBytes += bytes.byteLength;
          if (entry.receivedBytes > MAX_P2P_HTTP_CLIENT_BYTES) {
            pendingHttpReqs.delete(msg.id);
            entry.cleanup?.();
            const err = new Error("P2P payload exceeded client cap");
            err.code = "P2P_TOO_LARGE";
            entry.reject(err);
            return;
          }
          if (bytes.byteLength > 0) {
            entry.chunks.push(bytes);
          }
          entry.armTimer?.();
        }
        return;
      }

      if (msg.type === "p2p_http_end") {
        noteTransferAlive();
        const entry = msg.id ? pendingHttpReqs.get(msg.id) : null;
        if (entry) {
          pendingHttpReqs.delete(msg.id);
          entry.cleanup?.();
          const ok = entry.status >= 200 && entry.status < 300;
          if (entry.responseType === "blob") {
            const blob = new Blob(entry.chunks, {
              type: entry.contentType || "application/octet-stream",
            });
            entry.resolve({
              ok,
              status: entry.status,
              contentType: entry.contentType,
              headers: entry.headers,
              blob,
              bytes: entry.receivedBytes,
            });
          } else if (entry.responseType === "bytes") {
            entry.resolve({
              ok,
              status: entry.status,
              contentType: entry.contentType,
              headers: entry.headers,
              bytes: concatUint8Arrays(entry.chunks, entry.receivedBytes),
            });
          } else {
            try {
              const raw = concatUint8Arrays(entry.chunks, entry.receivedBytes);
              const text = new TextDecoder("utf-8").decode(raw);
              const data = text ? JSON.parse(text) : {};
              entry.resolve({
                ok,
                status: entry.status,
                contentType: entry.contentType,
                headers: entry.headers,
                data,
                bytes: entry.receivedBytes,
              });
            } catch (parseErr) {
              const err = new Error(`Invalid P2P JSON payload: ${parseErr?.message || parseErr}`);
              err.code = "P2P_PARSE_ERROR";
              entry.reject(err);
            }
          }
        }
        return;
      }

      if (msg.type === "p2p_http_err") {
        const entry = msg.id ? pendingHttpReqs.get(msg.id) : null;
        if (entry) {
          pendingHttpReqs.delete(msg.id);
          entry.cleanup?.();
          const err = new Error(String(msg.error || "P2P HTTP error"));
          err.code = String(msg.code || "P2P_HTTP_ERROR");
          err.status = Number(msg.status || 0);
          entry.reject(err);
        }
        return;
      }

      if (msg.type === "p2p_route" && active) {
        const nextKind = msg.routeKind === "lan" ? "lan" : "p2p";
        routeKind = nextKind;
        if (msg.pair) pairSummary = msg.pair;
        onRouteChanged?.({ routeKind: nextKind, pair: pairSummary });
        return;
      }

      if (active) {
        onMessage?.(msg);
      }
    };

    myDc.onerror = () => {
      if (dc !== myDc) return;
      if (active) {
        downgrade("dc_error", { notifyServer: true, scheduleRetry: true });
      }
    };

    myDc.onclose = () => {
      if (dc !== myDc) return;
      downgrade("dc_closed", { notifyServer: true, scheduleRetry: true });
    };

    try {
      const offer = await myPc.createOffer();
      if (pc !== myPc || activeAttemptId !== myAttemptId) return false;
      await myPc.setLocalDescription(offer);
      if (pc !== myPc || activeAttemptId !== myAttemptId) return false;
      const sent = sendSignal?.({
        type: "webrtc_offer",
        attemptId: myAttemptId,
        sdp: offer.sdp,
      });
      if (sent === false) {
        downgrade("signal_send_failed", { notifyServer: false, scheduleRetry: false });
        return false;
      }
      return true;
    } catch {
      downgrade("offer_failed", { notifyServer: false, scheduleRetry: false });
      return false;
    }
  }

  async function handleSignalMessage(msg) {
    if (!msg || typeof msg !== "object") return false;
    if (msg.type === "webrtc_answer") {
      if (!pc || (msg.attemptId && msg.attemptId !== activeAttemptId)) return true;
      peerId = String(msg.peerId || "").trim();
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: String(msg.sdp || "") });
        remoteDescriptionSet = true;
        if (pendingLocalCandidates.length > 0 && peerId) {
          const toFlush = pendingLocalCandidates.splice(0);
          for (const cand of toFlush) {
            try {
              sendSignal?.({ type: "webrtc_ice", peerId, candidate: cand });
            } catch {}
          }
        }
        if (pendingRemoteCandidates.length > 0 && pc) {
          const remoteToFlush = pendingRemoteCandidates.splice(0);
          for (const cand of remoteToFlush) {
            try {
              await pc.addIceCandidate({ candidate: cand, sdpMid: "0", sdpMLineIndex: 0 });
            } catch {}
          }
        }
      } catch {
        downgrade("answer_failed", { notifyServer: true, scheduleRetry: false });
      }
      return true;
    }

    if (msg.type === "webrtc_ice") {
      if (!pc || (peerId && msg.peerId && msg.peerId !== peerId)) return true;
      const cand = String(msg.candidate || "").trim();
      if (!cand) return true;
      if (!remoteDescriptionSet) {
        pendingRemoteCandidates.push(cand);
      } else {
        try {
          await pc.addIceCandidate({ candidate: cand, sdpMid: "0", sdpMLineIndex: 0 });
        } catch {}
      }
      return true;
    }

    if (msg.type === "webrtc_error") {
      if (msg.attemptId && msg.attemptId !== activeAttemptId) return true;
      downgrade("server_signal_error", { notifyServer: false, scheduleRetry: false });
      return true;
    }

    if (msg.type === "p2p_downgraded") {
      if (active || (peerId && msg.peerId === peerId)) {
        downgrade(msg.reason || "server_downgraded", { notifyServer: false, scheduleRetry: true });
      }
      return true;
    }
    return false;
  }

  function resetRetries() {
    retryAttempt = 0;
    clearRetryTimer();
  }

  function destroy() {
    clearRetryTimer();
    downgrade("destroyed", { notifyServer: true, scheduleRetry: false });
    setState("idle");
  }

  return {
    startUpgrade,
    handleSignalMessage,
    isActive,
    sendJson,
    sendRpc,
    fetchViaP2p,
    measurePing,
    triggerQuickLossProbe,
    downgrade,
    resetRetries,
    destroy,
    getStatus: () => ({
      active,
      state,
      routeKind,
      peerId,
      pair: pairSummary,
      consecutiveTimeouts,
    }),
  };
}
