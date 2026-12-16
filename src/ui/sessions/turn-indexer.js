import { Worker } from "node:worker_threads";

import { stripTimelineStepPayloads } from "../step-details.js";
import {
  isFallbackSessionTitle,
  loadFullParsedDetailByEngine,
  resolveSourceFingerprint,
} from "./controller-helpers.js";
import { TURNS_PARSER_VERSION } from "./io-cache.js";

const DEFAULT_INITIAL_DELAY_MS = 3000;
const DEFAULT_TICK_DELAY_MS = 350;
const DEFAULT_BATCH_SIZE = 2;
const DEFAULT_TIME_BUDGET_MS = 80;
const DEFAULT_WORKER_COOLDOWN_MS = 10_000;
const WORKER_SCRIPT_URL = new URL("./turn-indexer-worker.js", import.meta.url);

function pickSerializableEnv(env) {
  if (!env || typeof env !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function createTurnIndexer({
  uiDb,
  homeDir,
  env = process.env,
  isClosed = () => false,
  enabled = true,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  tickDelayMs = DEFAULT_TICK_DELAY_MS,
  batchSize = DEFAULT_BATCH_SIZE,
  timeBudgetMs = DEFAULT_TIME_BUDGET_MS,
} = {}) {
  let timer = null;
  let running = false;
  let startedOnce = false;
  let worker = null;
  let lastWorkerFinishedAt = 0;
  const skipFingerprints = new Map();

  function isEnabled() {
    if (!enabled || !uiDb || isClosed()) return false;
    if (String(env?.LOCALMCP_DISABLE_TURN_INDEXER || "").trim() === "1") return false;
    return true;
  }

  function canUseWorkerThread() {
    if (String(env?.LOCALMCP_INLINE_TURN_INDEXER || "").trim() === "1") return false;
    const dbPath = String(uiDb?.dbPath || "").trim();
    return Boolean(dbPath && dbPath !== ":memory:");
  }

  function indexOneSession(session) {
    if (!session?.id || !uiDb || isClosed()) return false;
    const cleanId = String(session.id).trim();
    const colonIdx = cleanId.indexOf(":");
    const engine = session.engine || (colonIdx > 0 ? cleanId.slice(0, colonIdx) : "");
    const sid = session.sessionId || (colonIdx > 0 ? cleanId.slice(colonIdx + 1) : cleanId);
    if (!engine || !sid) return false;

    const fp = resolveSourceFingerprint(homeDir, engine, sid, session);
    const sessionMtime = Number(session.sourceMtimeMs || session.mtimeMs) || 0;
    const sessionSize = Number(session.sourceSize) || 0;
    const effMtime = fp.isSqlite && sessionMtime > 0 ? sessionMtime : Number(fp.mtimeMs || sessionMtime) || 0;
    const effSize = fp.isSqlite && sessionMtime > 0 ? sessionSize : Number(fp.size ?? sessionSize) || 0;
    const fpKey = `${effMtime}|${effSize}|${TURNS_PARSER_VERSION}`;

    if (skipFingerprints.get(cleanId) === fpKey) {
      return false;
    }

    if (uiDb.hasValidTurns(cleanId, effMtime, effSize, TURNS_PARSER_VERSION)) {
      skipFingerprints.set(cleanId, fpKey);
      return false;
    }

    let detailed = null;
    try {
      detailed = loadFullParsedDetailByEngine(homeDir, engine, sid, session, {
        collabCtx: null,
        tailOnly: false,
        allowIncremental: true,
        env,
      });
    } catch {
      detailed = null;
    }

    const fullTimeline = Array.isArray(detailed?.timeline) ? detailed.timeline : [];
    const { timeline: slimTimeline } = stripTimelineStepPayloads(fullTimeline);
    const finalMtime = fp.isSqlite
      ? (sessionMtime > 0 ? sessionMtime : Math.max(effMtime, Number(detailed?.sourceMtimeMs || detailed?.mtimeMs || 0)))
      : Number(detailed?.sourceMtimeMs || effMtime) || 0;
    const finalSize = fp.isSqlite
      ? sessionSize
      : Number(detailed?.sourceSize ?? effSize) || 0;
    const nextTitle =
      detailed?.title && (!isFallbackSessionTitle(detailed.title) || !session.title)
        ? detailed.title
        : session.title || detailed?.title || "";

    try {
      const wrote = uiDb.saveSessionTurns(cleanId, {
        sessionObj: session,
        turns: slimTimeline,
        sourceMtimeMs: finalMtime,
        sourceSize: finalSize,
        parserVer: TURNS_PARSER_VERSION,
        usage: detailed?.usage || session.usage,
        title: nextTitle,
        preview: detailed?.preview || session.preview || "",
        status: detailed?.status || session.status || "",
        syncSourceFingerprint: !fp.isSqlite && finalMtime > 0,
      });
      skipFingerprints.set(cleanId, `${finalMtime}|${finalSize}|${TURNS_PARSER_VERSION}`);
      return Boolean(wrote);
    } catch {
      skipFingerprints.set(cleanId, fpKey);
      return false;
    }
  }

  function indexPendingBatch({ maxSessions = batchSize, maxMs = timeBudgetMs } = {}) {
    if (!uiDb || isClosed()) {
      return { indexed: 0, remaining: 0 };
    }
    const candidates = uiDb.getUnindexedSessions({
      limit: Math.max(1, Number(maxSessions) || batchSize),
      parserVer: TURNS_PARSER_VERSION,
    });
    if (candidates.length === 0) {
      return { indexed: 0, remaining: 0 };
    }

    const startMs = Date.now();
    let indexed = 0;
    let processed = 0;
    for (const s of candidates) {
      if (isClosed()) break;
      if (processed > 0 && Date.now() - startMs >= maxMs) break;
      processed += 1;
      if (indexOneSession(s)) {
        indexed += 1;
      }
    }

    const nextPending = uiDb.getUnindexedSessions({ limit: 1, parserVer: TURNS_PARSER_VERSION });
    return { indexed, remaining: nextPending.length };
  }

  function launchWorker() {
    if (!isEnabled() || worker || running) return;
    let hasPending = false;
    try {
      const pending = uiDb.getUnindexedSessions({ limit: 1, parserVer: TURNS_PARSER_VERSION });
      hasPending = pending.length > 0;
    } catch {
      hasPending = false;
    }
    if (!hasPending) return;

    running = true;
    let w = null;
    let remainingAfterExit = 0;
    try {
      w = new Worker(WORKER_SCRIPT_URL, {
        workerData: {
          dbPath: uiDb.dbPath,
          homeDir,
          env: pickSerializableEnv(env),
          tickDelayMs,
        },
      });
      w.unref?.();
      worker = w;
    } catch {
      worker = null;
      running = false;
      return;
    }

    w.on("message", (msg) => {
      if (msg && msg.type === "done") {
        remainingAfterExit = Number(msg.remaining || 0);
      }
    });

    const onFinish = () => {
      if (worker === w) worker = null;
      running = false;
      lastWorkerFinishedAt = Date.now();
      if (remainingAfterExit > 0 && isEnabled()) {
        schedule({ immediate: false });
      }
    };

    w.once("error", onFinish);
    w.once("exit", onFinish);
  }

  function schedule({ immediate = false } = {}) {
    if (!isEnabled() || running || worker || timer) return;
    if (canUseWorkerThread()) {
      const sinceLast = lastWorkerFinishedAt > 0 ? Date.now() - lastWorkerFinishedAt : Infinity;
      const delay = immediate
        ? 50
        : !startedOnce
          ? initialDelayMs
          : Math.max(tickDelayMs, DEFAULT_WORKER_COOLDOWN_MS - sinceLast);
      timer = setTimeout(() => {
        timer = null;
        if (!isEnabled() || running || worker) return;
        startedOnce = true;
        launchWorker();
      }, delay);
      timer.unref?.();
      return;
    }

    const delay = immediate ? 10 : startedOnce ? tickDelayMs : initialDelayMs;
    timer = setTimeout(() => {
      timer = null;
      if (!isEnabled() || running) return;
      startedOnce = true;
      running = true;
      let res = { indexed: 0, remaining: 0 };
      try {
        res = indexPendingBatch({ maxSessions: batchSize, maxMs: timeBudgetMs });
      } catch {
        // non-fatal background indexing error
      } finally {
        running = false;
      }
      if (res.remaining > 0 && res.indexed > 0 && isEnabled()) {
        schedule({ immediate: false });
      }
    }, delay);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (worker) {
      const w = worker;
      worker = null;
      running = false;
      try {
        w.postMessage({ type: "stop" });
      } catch {}
      try {
        void w.terminate();
      } catch {}
    }
  }

  function getStats() {
    return uiDb ? uiDb.getTurnIndexStats() : { totalSessions: 0, indexedSessions: 0, totalIndexedTurns: 0, ftsMode: "none" };
  }

  return {
    schedule,
    stop,
    indexOneSession,
    indexPendingBatch,
    getStats,
  };
}
