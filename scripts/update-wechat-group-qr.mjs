#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    input: "",
    expiresDays: 7,
    expiresAt: "",
    push: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--push") {
      opts.push = true;
    } else if (arg === "--expires-days" && argv[i + 1]) {
      opts.expiresDays = Math.max(1, Math.min(30, Number.parseInt(argv[i + 1], 10) || 7));
      i += 1;
    } else if (arg === "--expires-at" && argv[i + 1]) {
      opts.expiresAt = String(argv[i + 1]).trim();
      i += 1;
    } else if (!arg.startsWith("-") && !opts.input) {
      opts.input = path.resolve(arg);
    }
  }
  return opts;
}

function formatLocalIso(date) {
  const tzOffsetMin = -date.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(tzOffsetMin);
  const hh = String(Math.floor(absMin / 60)).padStart(2, "0");
  const mm = String(absMin % 60).padStart(2, "0");
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${hh}:${mm}`
  );
}

function cropQrToWebp(inputPath, outputPath) {
  const pyCode = [
    "import os, sys",
    "from PIL import Image",
    "import numpy as np",
    "src, dst = sys.argv[1], sys.argv[2]",
    "im = Image.open(src).convert('RGB')",
    "arr = np.array(im)",
    "dark = (arr[:,:,0] < 80) & (arr[:,:,1] < 80) & (arr[:,:,2] < 80)",
    "row_counts = dark.sum(axis=1)",
    "dense = np.where(row_counts > max(40, int(im.width * 0.14)))[0]",
    "if len(dense) == 0:",
    "    raise RuntimeError('Unable to detect QR matrix in input image')",
    "_, qxs = np.where(dark[dense.min():dense.max()+1, :])",
    "x0, x1 = int(qxs.min()), int(qxs.max())",
    "band = max(12, int((x1 - x0) * 0.05))",
    "edge = dark[:, x0:x0+band].any(axis=1) | dark[:, max(0, x1-band+1):x1+1].any(axis=1)",
    "qys = np.where(edge)[0]",
    "y0, y1 = int(qys.min()), int(qys.max())",
    "side = max(x1 - x0 + 1, y1 - y0 + 1)",
    "cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0",
    "bx0, by0 = int(round(cx - side / 2.0)), int(round(cy - side / 2.0))",
    "crop = im.crop((bx0, by0, bx0 + side, by0 + side)).resize((318, 318), Image.Resampling.LANCZOS)",
    "canvas = Image.new('RGB', (360, 360), (255, 255, 255))",
    "canvas.paste(crop, (21, 21))",
    "os.makedirs(os.path.dirname(dst), exist_ok=True)",
    "canvas.save(dst, 'WEBP', quality=90, method=6)",
  ].join("\n");

  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let lastErr = "";
  for (const bin of candidates) {
    const res = spawnSync(bin, ["-c", pyCode, inputPath, outputPath], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (res.status === 0 && existsSync(outputPath)) return;
    lastErr = (res.stderr || res.stdout || res.error?.message || "").trim();
  }
  throw new Error(`Failed to crop QR image via Python Pillow/NumPy: ${lastErr}`);
}

function findExistingAssetsWorktree() {
  const out = execFileSync("git", ["-C", REPO_ROOT, "worktree", "list", "--porcelain"], {
    encoding: "utf8",
  });
  let currentPath = "";
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length).trim();
    } else if (line === "branch refs/heads/assets" && currentPath) {
      return currentPath;
    }
  }
  return "";
}

const ALLOWED_ASSET_DIRS = ["demos", "tutorials", "community", "screenshots"];

export function commitSingleSnapshotOnAssets(wtDir, message, push = false) {
  const tmpBranch = `assets-snap-${process.pid}`;
  execFileSync("git", ["-C", wtDir, "checkout", "--orphan", tmpBranch], { stdio: "inherit" });
  execFileSync("git", ["-C", wtDir, "rm", "-rf", "--cached", "--ignore-unmatch", "."], { stdio: "ignore" });
  const stageDirs = ALLOWED_ASSET_DIRS.filter((dir) => existsSync(path.join(wtDir, dir)));
  if (stageDirs.length === 0) {
    throw new Error("No allowlisted asset directories (demos/tutorials/community) found to stage.");
  }
  execFileSync("git", ["-C", wtDir, "add", "--", ...stageDirs], { stdio: "inherit" });
  execFileSync("git", ["-C", wtDir, "commit", "-m", message], { stdio: "inherit" });
  execFileSync("git", ["-C", wtDir, "branch", "-M", tmpBranch, "assets"], { stdio: "inherit" });
  if (push) {
    execFileSync("git", ["-C", wtDir, "push", "--force-with-lease", "origin", "assets"], {
      stdio: "inherit",
    });
  }
}

async function purgeJsDelivr() {
  const urls = [
    "https://purge.jsdelivr.net/gh/ssesweb/local-mcp@assets/community/wechat-group-qr.webp",
    "https://purge.jsdelivr.net/gh/ssesweb/local-mcp@assets/community/wechat-group-meta.json",
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url);
      console.log(`[purge] ${res.status} ${url}`);
    } catch (err) {
      console.warn(`[purge] skipped ${url}: ${err?.message || err}`);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.input || !existsSync(opts.input)) {
    console.error("Usage: node scripts/update-wechat-group-qr.mjs <qr-image-path> [--expires-days 7] [--expires-at ISO] [--push]");
    process.exit(1);
  }

  const now = new Date();
  let expDate;
  if (opts.expiresAt) {
    expDate = new Date(opts.expiresAt);
    if (Number.isNaN(expDate.getTime())) {
      throw new Error(`Invalid --expires-at timestamp: ${opts.expiresAt}`);
    }
  } else {
    expDate = new Date(now.getTime() + opts.expiresDays * 24 * 3600 * 1000);
    expDate.setHours(0, 0, 0, 0);
  }

  const updatedAt = formatLocalIso(now);
  const expiresAt = formatLocalIso(expDate);
  const expDayLabel = expiresAt.slice(0, 10);

  let wtDir = findExistingAssetsWorktree();
  let createdTempWt = false;
  execFileSync("git", ["-C", REPO_ROOT, "fetch", "origin", "assets"], { stdio: "inherit" });
  if (!wtDir) {
    wtDir = path.join(os.tmpdir(), `local-mcp-wt-assets-${process.pid}`);
    execFileSync("git", ["-C", REPO_ROOT, "worktree", "add", "-B", "assets", wtDir, "origin/assets"], {
      stdio: "inherit",
    });
    createdTempWt = true;
  } else {
    execFileSync("git", ["-C", wtDir, "reset", "--hard", "origin/assets"], { stdio: "inherit" });
  }

  try {
    const outWebp = path.join(wtDir, "community", "wechat-group-qr.webp");
    const outMeta = path.join(wtDir, "community", "wechat-group-meta.json");
    cropQrToWebp(opts.input, outWebp);

    const meta = {
      groupName: "LocalMCP",
      updatedAt,
      expiresAt,
      fallbackWechat: "Quiet_Phoenix",
    };
    writeFileSync(outMeta, `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    const msg = [
      `chore(assets): 更新外部媒体快照与微信交流群二维码（有效期至 ${expDayLabel}）`,
      "",
      `单提交无历史快照更新 assets 分支媒体资源（demos/、tutorials/、community/），微信群码有效期至 ${expiresAt}。`,
    ].join("\n");
    commitSingleSnapshotOnAssets(wtDir, msg, opts.push);

    if (opts.push) {
      await purgeJsDelivr();
    }

    const localStateDir = path.join(os.homedir(), ".local-mcp", "qr-reminder");
    mkdirSync(localStateDir, { recursive: true });
    writeFileSync(
      path.join(localStateDir, "state.json"),
      `${JSON.stringify({ ...meta, lastRemindedDate: "" }, null, 2)}\n`,
      "utf8"
    );
    console.log(`[ok] WeChat group QR updated (expiresAt: ${expiresAt}, pushed: ${opts.push})`);
  } finally {
    if (createdTempWt) {
      try {
        execFileSync("git", ["-C", REPO_ROOT, "worktree", "remove", "--force", wtDir], { stdio: "ignore" });
      } catch {
        rmSync(wtDir, { recursive: true, force: true });
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
