#!/usr/bin/env node
// mesh-inbox-send.mjs
// Engine-agnostic sender for armed Claude Code / ZCode / CLI sessions.
//
// Usage:
//   node mesh-inbox-send.mjs --to <engine:sessionId|sessionId> [--engine <claude|zcode>] \
//        --from <agentId> --title <title> (--body <text> | --body-file <path>) [--root <dir>] [--wait 10]

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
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

function usage(error) {
  console.error(
    `usage: node mesh-inbox-send.mjs --to <engine:sessionId|sessionId> [--engine <claude|zcode>] --from <agentId> --title <title> (--body <text> | --body-file <path>) [--root <dir>] [--wait 10]\n${error ?? ""}`.trim()
  );
  process.exit(2);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawTo = String(args.to ?? "").trim();
  let engine = String(args.engine ?? "").trim().toLowerCase();
  let to = rawTo;
  const prefixMatch = rawTo.match(/^([a-z0-9_-]+):(.+)$/i);
  if (prefixMatch) {
    if (!engine) engine = prefixMatch[1].toLowerCase();
    to = prefixMatch[2].trim();
  }
  if (!engine) engine = "claude";

  const from = String(args.from ?? "").trim();
  const title = String(args.title ?? "").trim();
  if (!to || !from) usage("--to and --from are required");
  let body;
  if (args["body-file"]) {
    try {
      body = readFileSync(String(args["body-file"]), "utf8");
    } catch (error) {
      usage(`failed to read --body-file: ${String(error?.message ?? error)}`);
    }
  } else {
    body = String(args.body ?? "");
  }
  if (!body.trim()) usage("--body or --body-file must provide non-empty content");
  if (!title) usage("--title is required");

  const root = args.root ? resolve(String(args.root)) : defaultRootFor(engine);
  const waitSec = Number(args.wait ?? 10);
  const staleMs = Math.max(3, Number(args["stale-sec"] ?? 15)) * 1000;
  const sessionDir = join(root, to);
  const inboxDir = join(sessionDir, "inbox");
  const armedPath = join(sessionDir, "armed.json");

  const armed = readJson(armedPath);
  if (!armed || armed.session !== to || !isAlive(armed.pid)) {
    console.error(`NOT_ARMED engine=${engine} session=${to} reason=${armed ? "watcher_not_alive" : "no_armed_record"}`);
    process.exit(3);
  }
  if (Date.now() - Number(armed.heartbeatAt ?? 0) > staleMs) {
    console.error(`NOT_ARMED engine=${engine} session=${to} reason=heartbeat_stale pid=${armed.pid}`);
    process.exit(3);
  }

  mkdirSync(inboxDir, { recursive: true });
  const id = `msg_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const envelope = {
    v: 1,
    engine,
    id,
    from,
    to,
    title,
    body,
    sentAt: new Date().toISOString(),
  };
  const finalPath = join(inboxDir, `${id}.json`);
  const tempPath = join(inboxDir, `${id}.json.tmp`);
  writeFileSync(tempPath, JSON.stringify(envelope), "utf8");
  renameSync(tempPath, finalPath);

  const receivedPath = join(sessionDir, "received", `${id}.json`);
  const deadline = Date.now() + waitSec * 1000;
  for (;;) {
    if (existsSync(receivedPath)) {
      const receipt = readJson(receivedPath);
      console.log(
        JSON.stringify({
          status: "delivered",
          engine,
          id,
          to,
          watcherPid: armed.pid,
          receivedAt: receipt?.receivedAt ?? null,
        })
      );
      process.exit(0);
    }
    if (!isAlive(armed.pid)) {
      console.log(JSON.stringify({ status: "queued", engine, id, to, note: "watcher_exited_before_receipt" }));
      process.exit(0);
    }
    if (Date.now() > deadline) {
      console.log(JSON.stringify({ status: "queued", engine, id, to, watcherPid: armed.pid }));
      process.exit(0);
    }
    await sleep(200);
  }
}

main().catch((error) => {
  console.error(`MESH_INBOX_SEND_FAILED ${String(error?.stack ?? error)}`);
  process.exit(1);
});
