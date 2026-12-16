import { parentPort, workerData } from "node:worker_threads";

import { stripTimelineStepPayloads } from "../step-details.js";
import { openUiDb } from "../ui-db.js";
import {
  isFallbackSessionTitle,
  loadFullParsedDetailByEngine,
  resolveSourceFingerprint,
} from "./controller-helpers.js";
import { TURNS_PARSER_VERSION } from "./io-cache.js";

const {
  dbPath = "",
  homeDir = "",
  env = {},
  tickDelayMs = 350,
  maxBatchesPerRun = 80,
} = workerData || {};

let stopping = false;
let timer = null;
let uiDb = null;
const skipFingerprints = new Map();

function cleanupAndExit() {
  stopping = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  try {
    uiDb?.close?.();
  } catch {}
  uiDb = null;
}

if (parentPort) {
  parentPort.on("message", (msg) => {
    if (msg && msg.type === "stop") {
      cleanupAndExit();
      process.exit(0);
    }
  });
}

function indexOneSession(session) {
  if (!session?.id || !uiDb || stopping) return { ok: false, skipped: false };
  const cleanId = String(session.id).trim();
  const colonIdx = cleanId.indexOf(":");
  const engine = session.engine || (colonIdx > 0 ? cleanId.slice(0, colonIdx) : "");
  const sid = session.sessionId || (colonIdx > 0 ? cleanId.slice(colonIdx + 1) : cleanId);
  if (!engine || !sid) return { ok: false, skipped: true };

  const fp = resolveSourceFingerprint(homeDir, engine, sid, session);
  const sessionMtime = Number(session.sourceMtimeMs || session.mtimeMs) || 0;
  const sessionSize = Number(session.sourceSize) || 0;
  const effMtime = fp.isSqlite && sessionMtime > 0 ? sessionMtime : Number(fp.mtimeMs || sessionMtime) || 0;
  const effSize = fp.isSqlite && sessionMtime > 0 ? sessionSize : Number(fp.size ?? sessionSize) || 0;
  const fpKey = `${effMtime}|${effSize}|${TURNS_PARSER_VERSION}`;

  if (skipFingerprints.get(cleanId) === fpKey) {
    return { ok: false, skipped: true };
  }

  if (uiDb.hasValidTurns(cleanId, effMtime, effSize, TURNS_PARSER_VERSION)) {
    skipFingerprints.set(cleanId, fpKey);
    return { ok: false, skipped: true };
  }

  let detailed = null;
  try {
    detailed = loadFullParsedDetailByEngine(homeDir, engine, sid, session, {
      collabCtx: null,
      tailOnly: false,
      allowIncremental: true,
      env: { ...process.env, ...(env || {}) },
    });
  } catch {
    detailed = null;
  }

  if (stopping || !uiDb) return { ok: false, skipped: false };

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
    return { ok: Boolean(wrote), skipped: !wrote };
  } catch {
    skipFingerprints.set(cleanId, fpKey);
    return { ok: false, skipped: true };
  }
}

function runWorkerLoop() {
  if (!dbPath || dbPath === ":memory:") {
    cleanupAndExit();
    return;
  }
  try {
    uiDb = openUiDb(dbPath);
  } catch {
    cleanupAndExit();
    return;
  }
  if (!uiDb) {
    cleanupAndExit();
    return;
  }

  let rounds = 0;
  const step = () => {
    timer = null;
    if (stopping || !uiDb) return;
    rounds += 1;
    let indexed = 0;
    let remaining = 0;
    try {
      const candidates = uiDb.getUnindexedSessions({
        limit: 8,
        parserVer: TURNS_PARSER_VERSION,
      });
      for (const s of candidates) {
        if (stopping) break;
        const r = indexOneSession(s);
        if (r.ok) {
          indexed += 1;
          break;
        }
      }
      if (!stopping) {
        const nextPending = uiDb.getUnindexedSessions({ limit: 1, parserVer: TURNS_PARSER_VERSION });
        remaining = nextPending.length;
      }
    } catch {
      indexed = 0;
      remaining = 0;
    }

    if (!stopping && remaining > 0 && indexed > 0 && rounds < maxBatchesPerRun) {
      timer = setTimeout(step, Math.max(150, Number(tickDelayMs) || 350));
      return;
    }
    try {
      parentPort?.postMessage({ type: "done", remaining, rounds });
    } catch {}
    cleanupAndExit();
  };

  timer = setTimeout(step, 50);
}

runWorkerLoop();
