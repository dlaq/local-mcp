import { parentPort, workerData } from "node:worker_threads";

import { scanAgentEcosystem } from "../../agents/ecosystem-discovery.js";
import { discoverAgentProjects } from "../../agents/projects.js";
import { scanAccioSessions } from "./accio.js";
import { scanAntigravitySessions } from "./antigravity.js";
import { scanClaudeSessions } from "./claude.js";
import { scanCodexSessions } from "./codex.js";
import { scanCursorSessions } from "./cursor.js";
import { scanDshSessions } from "./dsh.js";
import {
  scanClawShellAndDesktopSessions,
  scanCoPawSessions,
  scanMoonClawSessions,
  scanQoderSessions,
} from "./ecosystem.js";
import { scanFactorySessions } from "./factory.js";
import { scanGeminiSessions } from "./gemini.js";
import { scanHermesSessions } from "./hermes.js";
import { scanOpenClawSessions } from "./openclaw.js";
import { scanOpenCodeSessions } from "./opencode.js";
import { scanWorkBuddySessions } from "./workbuddy.js";
import { scanZCodeSessions } from "./zcode.js";

function runScan(req = {}) {
  const {
    homeDir = "",
    env = {},
    disabledList = [],
    allowedRoots = [],
    registryDir = "",
    includeProjects = false,
    cachedEcoAgents = null,
  } = req || {};
  const effectiveEnv = { ...process.env, ...(env || {}) };
  const disabledSet = new Set(
    (Array.isArray(disabledList) ? disabledList : [])
      .map((e) => String(e || "").trim().toLowerCase())
      .filter(Boolean)
  );

  const engineBuckets = [
    ["antigravity", disabledSet.has("antigravity") ? [] : scanAntigravitySessions(homeDir, "")],
    ["codex", disabledSet.has("codex") ? [] : scanCodexSessions(homeDir, "")],
    ["claude", disabledSet.has("claude") ? [] : scanClaudeSessions(homeDir, "")],
    ["dsh", disabledSet.has("dsh") ? [] : scanDshSessions(homeDir, "")],
    ["opencode", disabledSet.has("opencode") ? [] : scanOpenCodeSessions(homeDir, "", { env: effectiveEnv })],
    ["zcode", disabledSet.has("zcode") ? [] : scanZCodeSessions(homeDir, "")],
    ["workbuddy", disabledSet.has("workbuddy") ? [] : scanWorkBuddySessions(homeDir)],
    ["gemini", disabledSet.has("gemini") ? [] : scanGeminiSessions(homeDir)],
    ["cursor", disabledSet.has("cursor") ? [] : scanCursorSessions(homeDir, "", { env: effectiveEnv })],
    ["accio", disabledSet.has("accio") ? [] : scanAccioSessions(homeDir, "")],
    ["factory-droid", disabledSet.has("factory-droid") ? [] : scanFactorySessions(homeDir, "")],
    ["hermes", disabledSet.has("hermes") ? [] : scanHermesSessions(homeDir, "")],
    ["openclaw", disabledSet.has("openclaw") ? [] : scanOpenClawSessions(homeDir, "", { env: effectiveEnv })],
    ["moonclaw", disabledSet.has("moonclaw") ? [] : scanMoonClawSessions(homeDir, "", { env: effectiveEnv })],
    ["qoder", disabledSet.has("qoder") ? [] : scanQoderSessions(homeDir, "")],
    ["copaw", disabledSet.has("copaw") ? [] : scanCoPawSessions(homeDir, "")],
  ];

  const coveredBucketEngines = new Set(engineBuckets.map(([eng]) => eng));
  let ecoAgents = Array.isArray(cachedEcoAgents) ? cachedEcoAgents : null;
  try {
    if (!ecoAgents) {
      const ecoScan = scanAgentEcosystem({ home: homeDir, env: effectiveEnv });
      ecoAgents = Array.isArray(ecoScan?.agents)
        ? ecoScan.agents.map((ag) => ({ engine: ag.engine }))
        : [];
    }
    for (const ag of ecoAgents) {
      if (!ag?.engine || coveredBucketEngines.has(ag.engine) || disabledSet.has(ag.engine)) continue;
      coveredBucketEngines.add(ag.engine);
      const list = scanClawShellAndDesktopSessions(homeDir, ag.engine, { env: effectiveEnv });
      if (list.length > 0) engineBuckets.push([ag.engine, list]);
    }
  } catch {}

  let projectsRaw = null;
  if (includeProjects) {
    try {
      const flatSessions = engineBuckets.flatMap(([, list]) => list);
      projectsRaw = discoverAgentProjects({
        homeDir,
        allowedRoots: Array.isArray(allowedRoots) ? allowedRoots : [],
        sessions: flatSessions,
        registryDir: String(registryDir || ""),
      });
    } catch {
      projectsRaw = null;
    }
  }

  return {
    ok: true,
    engineBuckets,
    ecoAgents: ecoAgents || [],
    projectsRaw,
  };
}

if (workerData?.persistent && parentPort) {
  parentPort.on("message", (msg) => {
    const seq = Number(msg?.seq) || 0;
    try {
      const result = runScan(msg);
      parentPort.postMessage({ seq, ...result });
    } catch (err) {
      try {
        parentPort.postMessage({ seq, ok: false, error: err?.message || String(err) });
      } catch {}
    }
  });
} else {
  try {
    const result = runScan(workerData);
    parentPort?.postMessage(result);
  } catch (err) {
    try {
      parentPort?.postMessage({ ok: false, error: err?.message || String(err) });
    } catch {}
  }
}
