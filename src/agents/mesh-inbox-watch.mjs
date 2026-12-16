#!/usr/bin/env node
// mesh-inbox-watch.mjs
// Engine-agnostic inbox watcher for Claude Code, ZCode, and other CLI agents
// that wake on background shell task completion.
//
// Usage:
//   node mesh-inbox-watch.mjs --engine <claude|zcode> --session <sessionId> [--root <dir>] [--poll-ms 500] [--batch-ms 1500]

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith("--")) {
      out._.push(item);
      continue;
    }
    const eq = item.indexOf("=");
    if (eq > 0) {
      out[item.slice(2, eq)] = item.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[item.slice(2)] = next;
      i += 1;
    } else {
      out[item.slice(2)] = "true";
    }
  }
  return out;
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function listInbox(inboxDir) {
  return readdirSync(inboxDir)
    .filter((name) => name.endsWith(".json"))
    .sort();
}

function defaultRootFor(engine) {
  if (engine === "zcode") {
    return process.env.ZCODE_INBOX_ROOT
      ? resolve(process.env.ZCODE_INBOX_ROOT)
      : join(homedir(), ".zcode", "mesh-inbox");
  }
  if (process.env.LOCALMCP_MESH_INBOX_ROOT) {
    return join(resolve(process.env.LOCALMCP_MESH_INBOX_ROOT), engine);
  }
  return join(homedir(), ".local-mcp", "mesh-inbox", engine);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawSession = String(args.session ?? process.env.CLAUDE_SESSION_ID ?? process.env.ZCODE_SESSION_ID ?? "").trim();
  let engine = String(args.engine ?? "").trim().toLowerCase();
  let session = rawSession;
  const prefixMatch = rawSession.match(/^([a-z0-9_-]+):(.+)$/i);
  if (prefixMatch) {
    if (!engine) engine = prefixMatch[1].toLowerCase();
    session = prefixMatch[2].trim();
  }
  if (!engine) engine = "claude";
  if (!session) {
    console.error(
      "usage: node mesh-inbox-watch.mjs --engine <claude|zcode> --session <sessionId> [--root <dir>] [--poll-ms 500] [--batch-ms 1500]"
    );
    process.exit(2);
  }

  const root = args.root ? resolve(String(args.root)) : defaultRootFor(engine);
  const pollMs = Math.max(50, Number(args["poll-ms"] ?? 500));
  const batchMs = Math.max(0, Number(args["batch-ms"] ?? 1500));
  const maxWaitMs = Number(args["max-wait-ms"] ?? 0);
  const sessionDir = join(root, session);
  const inboxDir = join(sessionDir, "inbox");
  const receivedDir = join(sessionDir, "received");
  const armedPath = join(sessionDir, "armed.json");
  const logPath = join(sessionDir, "log.jsonl");

  mkdirSync(inboxDir, { recursive: true });
  mkdirSync(receivedDir, { recursive: true });

  const current = readJson(armedPath);
  if (current && current.pid !== process.pid && isAlive(current.pid)) {
    console.error(`ALREADY_ARMED engine=${engine} session=${session} pid=${current.pid}`);
    process.exit(4);
  }

  const startedAt = new Date().toISOString();
  let lastHeartbeatAt = 0;
  const writeArmed = (force = false) => {
    const now = Date.now();
    if (!force && lastHeartbeatAt > 0 && now - lastHeartbeatAt < 2000 && existsSync(armedPath)) {
      return;
    }
    const record = {
      v: 1,
      engine,
      session,
      pid: process.pid,
      startedAt,
      heartbeatAt: now,
      workspace: process.env.CLAUDE_PROJECT_DIR ?? process.env.ZCODE_PROJECT_DIR ?? process.cwd(),
    };
    const tmpPath = `${armedPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(record, null, 2));
    renameSync(tmpPath, armedPath);
    lastHeartbeatAt = now;
  };

  const disarm = () => {
    try {
      const latest = readJson(armedPath);
      if (latest && latest.pid === process.pid) rmSync(armedPath, { force: true });
    } catch {
      // Ignore cleanup errors on exit.
    }
  };

  writeArmed();
  process.on("exit", disarm);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => process.exit(0));
  }

  const deliver = (names) => {
    const receivedAt = new Date().toISOString();
    const messages = [];
    for (const name of names) {
      const source = join(inboxDir, name);
      let target = join(receivedDir, name);
      try {
        const envelope = readJson(source);
        if (!envelope || typeof envelope !== "object" || typeof envelope.body !== "string") {
          throw new Error("invalid envelope");
        }
        if (existsSync(target)) target = join(receivedDir, `${Date.now()}-${name}`);
        renameSync(source, target);
        envelope.receivedAt = receivedAt;
        writeFileSync(target, JSON.stringify(envelope));
        messages.push(envelope);
        appendFileSync(
          logPath,
          `${JSON.stringify({
            at: receivedAt,
            event: "delivered",
            engine,
            id: envelope.id ?? name,
            from: envelope.from ?? "",
            title: envelope.title ?? "",
            bodyChars: envelope.body.length,
          })}\n`
        );
      } catch (error) {
        try {
          renameSync(source, join(receivedDir, `invalid-${Date.now()}-${name}`));
        } catch {
          // Already consumed.
        }
        appendFileSync(
          logPath,
          `${JSON.stringify({ at: receivedAt, event: "invalid", engine, file: name, error: String(error?.message ?? error) })}\n`
        );
      }
    }
    console.log(`MESH_INBOX_DELIVERY engine=${engine} session=${session} count=${messages.length}`);
    for (const message of messages) console.log(JSON.stringify(message));
    return messages.length;
  };

  const run = async () => {
    const deadline = maxWaitMs > 0 ? Date.now() + maxWaitMs : 0;
    for (;;) {
      writeArmed();
      const pending = listInbox(inboxDir);
      if (pending.length > 0) {
        const hasUrgent = pending.some((name) => {
          const env = readJson(join(inboxDir, name));
          return env?.priority === "high" || env?.mode === "steer" || env?.mode === "interrupt";
        });
        if (batchMs > 0 && !hasUrgent) await sleep(batchMs);
        const names = listInbox(inboxDir);
        if (names.length > 0) {
          deliver(names);
          process.exit(0);
        }
      }
      if (deadline && Date.now() > deadline) {
        console.log(`MESH_INBOX_TIMEOUT engine=${engine} session=${session}`);
        process.exit(5);
      }
      await sleep(pollMs);
    }
  };

  run().catch((error) => {
    disarm();
    console.error(`MESH_INBOX_WATCH_FAILED ${String(error?.stack ?? error)}`);
    process.exit(1);
  });
}

main();
