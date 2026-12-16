import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import net from "node:net";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import dotenv from "dotenv";
import { TUNNEL_PROVIDERS, startTunnel } from "./tunnel.js";
import { isQuickTunnelMode } from "../core/config.js";
import { isLinuxDesktopEnabled } from "../tools/linux-desktop.js";
import { renderQrTerminal } from "../ui/qr.js";

const require = createRequire(import.meta.url);
const {
  pickAvailablePort,
  registerActiveInstancePort,
  resolveCoordDir,
  sanitizeProfileSlug,
  unregisterActiveInstancePort,
} = require("../core/instance-coordination.cjs");

export const home = path.join(os.homedir(), ".local-mcp");
export const entry = fileURLToPath(new URL("../../bin/cli.js", import.meta.url));
export function resolveCliDesktopCapabilities({ platform = process.platform, mode = "read", env = process.env } = {}) {
  const enabled = platform === "linux" && mode === "full" && isLinuxDesktopEnabled(env) ? "1" : "0";
  return {
    ALLOW_GUI: enabled,
    ALLOW_SCREENSHOT: enabled,
    ALLOW_OPEN: enabled,
  };
}
export function resolveCliHome(profile = "") {
  const slug = sanitizeProfileSlug(profile);
  return slug ? path.join(home, "profiles", slug) : home;
}
export function resolveCliInstanceId(profile = "") {
  const slug = sanitizeProfileSlug(profile);
  return slug ? `cli:${slug}` : "cli";
}
export function resolveStartSocketPath(
  profileHome,
  {
    platform = process.platform,
    tmpdir = os.tmpdir(),
    hasTmp = null,
    uid = typeof process.getuid === "function" ? process.getuid() : "",
  } = {}
) {
  if (platform === "win32") {
    return "\\\\.\\pipe\\localmcp-start-" + createHash("sha256").update(profileHome).digest("hex");
  }
  const rawSock = path.join(profileHome, "cli-start.sock");
  // Keep POSIX domain socket path comfortably within macOS 104-byte sockaddr_un.sun_path limit.
  if (Buffer.byteLength(rawSock, "utf8") <= 92) {
    return rawSock;
  }
  const hash = createHash("sha256").update(`${profileHome}|${uid}`).digest("hex").slice(0, 24);
  const sockName = `lmcp-${hash}.sock`;
  const tmpCandidate = path.join(tmpdir, sockName);
  if (Buffer.byteLength(tmpCandidate, "utf8") <= 92) {
    return tmpCandidate;
  }
  const shortDir = (typeof hasTmp === "boolean" ? hasTmp : fs.existsSync("/tmp")) ? "/tmp" : tmpdir;
  return path.join(shortDir, sockName);
}
const file = (name, baseDir = home) => path.join(baseDir, name);
function read(name, baseDir = home) {
  try { return JSON.parse(fs.readFileSync(file(name, baseDir), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
function save(name, data, baseDir = home) {
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const temp = file(randomUUID() + ".tmp", baseDir);
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try { fs.renameSync(temp, file(name, baseDir)); }
  finally { fs.rmSync(temp, { force: true }); }
}
export function configFor(opts, t) {
  const profile = opts.overrides?.profile || "";
  const baseDir = resolveCliHome(profile);
  const prior = opts.resume ? read("cli.json", baseDir) : {};
  if (!prior) throw Error(t("No saved configuration", "尚无已保存的配置", "保存済みの設定がありません"));
  return { mode: "read", root: process.cwd(), daemon: true, port: 8787, tunnel: "local", ...prior, ...opts.overrides };
}
async function state(profile = "") {
  const baseDir = resolveCliHome(profile);
  const record = read("cli.pid.json", baseDir);
  if (!record) return;
  const url = "http://127.0.0.1:" + record.port;
  try {
    const res = await fetch(url + "/__local_admin/state", { headers: { "x-secret-key": record.key },
      redirect: "error", signal: AbortSignal.timeout(1500) });
    const data = res.ok ? await res.json() : null;
    if (data && data.pid === record.pid) {
      return {
        pid: record.pid,
        port: record.port,
        key: record.key,
        deviceId: data.deviceId || "",
        provider: record.provider || "local",
        url: record.url || (url + "/mcp"),
      };
    }
  } catch {}
}
export async function running(profile = "") {
  return state(profile);
}
export async function manage(command, t, profile = "") {
  const instance = await state(profile);
  if (!instance) {
    if (command === "url" || command === "ui") throw Error(t("No running instance", "没有运行中的实例", "稼働中のインスタンスがありません"));
    console.log(t("Stopped", "已停止", "停止済み"));
    return;
  }
  if (command === "stop") {
    process.kill(instance.pid);
    for (let i = 0; i < 120 && await state(profile); i++) await delay(100);
    if (await state(profile)) {
      try { process.kill(instance.pid, "SIGKILL"); } catch {}
      for (let i = 0; i < 30 && await state(profile); i++) await delay(100);
    }
    if (await state(profile)) throw Error(t("Stop timed out", "停止超时", "停止がタイムアウトしました"));
    console.log(t("Stopped", "已停止", "停止しました"));
  } else if (command === "ui") {
    const origin = new URL(instance.url).origin;
    const isLocal = instance.provider === "local" || !instance.url.includes("secret-key=");
    const chatBase = instance.deviceId
      ? `${origin}/remote/chat/${encodeURIComponent(instance.deviceId)}`
      : `${origin}/remote/chat`;
    const uiUrl = isLocal ? chatBase : `${chatBase}#k=${encodeURIComponent(instance.key)}`;
    console.log(uiUrl + "\n\n" + renderQrTerminal(uiUrl));
  } else console.log(command === "url" ? instance.url : t("Running", "运行中", "稼働中") + " PID " + instance.pid + " " + instance.url);
}
async function cleanupStaleUnixSocket(socketPath) {
  if (process.platform === "win32" || !socketPath || !fs.existsSync(socketPath)) return;
  const alive = await new Promise((resolve) => {
    const probe = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      probe.destroy();
      resolve(false);
    }, 500);
    probe.once("connect", () => {
      clearTimeout(timer);
      probe.end();
      resolve(true);
    });
    probe.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (!alive) {
    try { fs.rmSync(socketPath, { force: true }); } catch {}
  }
}

export async function start(config, lang, t) {
  if (!["read", "write", "full"].includes(config.mode) || !TUNNEL_PROVIDERS.includes(config.tunnel) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      !path.isAbsolute(config.root) || config.root.includes(path.delimiter) || !fs.statSync(config.root).isDirectory())
    throw Error(t("Invalid configuration", "配置无效", "設定が無効です"));
  const profileHome = resolveCliHome(config.profile);
  const instanceId = resolveCliInstanceId(config.profile);
  fs.mkdirSync(profileHome, { recursive: true, mode: 0o700 });
  if (await state(config.profile)) throw Error(t("Already running", "已有实例运行中", "すでにインスタンスが稼働中です"));
  if (config.daemon && !process.send) {
    const daemonArgs = [entry, "--lang", lang, ...(config.profile ? ["--profile", config.profile] : [])];
    const child = spawn(process.execPath, daemonArgs, { cwd: process.cwd(), detached: true, windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const waitMs = config.tunnel === "local" ? 30000 : config.tunnel === "tailscale_funnel" ? 180000 : 60000;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(Error(t("Startup timed out", "启动超时", "起動がタイムアウトしました"))); }, waitMs);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(Error(t("Startup failed, see ", "启动失败，查看 ", "起動に失敗しました。ログを確認してください: ") + file("cli.log", profileHome))); });
      child.on("message", msg => {
        if (msg?.info) {
          console.error(msg.info);
          return;
        }
        clearTimeout(timer);
        console.log(msg.url);
        child.disconnect();
        child.unref();
        resolve();
      });
      child.send(config);
    });
    return;
  }
  const socket = resolveStartSocketPath(profileHome);
  const lock = net.createServer(connection => connection.end());
  await new Promise((resolve, reject) => {
    lock.once("error", reject);
    lock.listen(socket, resolve);
  });
  try {
    if (await state(config.profile)) throw Error(t("Already running", "已有实例运行中", "すでにインスタンスが稼働中です"));
    await runServer(config, profileHome, instanceId, t);
  } finally { lock.close(); }
}

async function runServer(config, profileHome = home, instanceId = "cli", t = (en) => en) {
  const coordDir = resolveCoordDir();
  const reportInfo = (msg) => {
    if (process.send) process.send({ info: msg });
    else console.error(msg);
  };
  const portPick = await pickAvailablePort({
    preferredPort: config.port,
    min: 20000,
    max: 45000,
    coordDir,
    selfPid: process.pid,
    selfDataDir: profileHome,
    extraPidFiles: [file("cli.pid.json", home), file("cli.pid.json", profileHome)],
  });
  let boundPort = portPick.port;
  if (portPick.changed) {
    const ownerTag = portPick.conflict?.ownerKind === "localmcp-instance"
      ? t("another active LocalMCP instance", "己方活跃 LocalMCP 实例", "別の稼働中 LocalMCP インスタンス")
      : t("another program", "外部进程", "外部プロセス");
    reportInfo(
      t(
        `Port ${portPick.previousPort} is occupied by ${ownerTag}; switched to ${boundPort}`,
        `端口 ${portPick.previousPort} 已被${ownerTag}占用，已自动切换至 ${boundPort}`,
        `ポート ${portPick.previousPort} は${ownerTag}に使用中のため ${boundPort} に切り替えました`
      )
    );
  }

  let isLocal = config.tunnel === "local";
  const key = config.secretKey || randomUUID();
  const full = config.mode === "full" ? "1" : "0";
  const desktopCaps = resolveCliDesktopCapabilities({ platform: process.platform, mode: config.mode, env: process.env });
  Object.assign(process.env, { PORT: String(boundPort), CONNECTION_MODE: isLocal ? "local" : "tunnel", MCP_PATH: "/mcp",
    PUBLIC_MCP_URL: "", DOTENV_CONFIG_PATH: file("unused-" + key, profileHome), SECRET_KEY: key, LOCAL_CONTROL_ROOTS: config.root,
    LOCALMCP_INSTANCE_ID: instanceId, LOCAL_MCP_CLI_MANAGED: "1",
    ALLOW_WRITES: config.mode === "read" ? "0" : "1", ALLOW_SHELL: full, ALLOW_UNSAFE_SHELL: full,
    ALLOW_AGENTS: full, ALLOW_APPLESCRIPT: "0", ...desktopCaps });
  process.env.LOCALMCP_RUNTIME_DIR = profileHome;
  process.chdir(config.root);
  const { httpServer, config: serverConfig } = await import("../server.js");

  for (let bindTry = 0; bindTry < 4 && !httpServer.listening; bindTry += 1) {
    try {
      await new Promise((resolve, reject) => {
        const onListen = () => {
          httpServer.off("error", onErr);
          resolve();
        };
        const onErr = (err) => {
          httpServer.off("listening", onListen);
          reject(err);
        };
        httpServer.once("error", onErr);
        httpServer.once("listening", onListen);
      });
      break;
    } catch (err) {
      if (err?.code !== "EADDRINUSE" || bindTry === 3) throw err;
      const retryPick = await pickAvailablePort({
        preferredPort: null,
        excludePorts: [boundPort],
        min: 20000,
        max: 45000,
        coordDir,
        selfPid: process.pid,
        selfDataDir: profileHome,
      });
      const prev = boundPort;
      boundPort = retryPick.port;
      serverConfig.state.port = boundPort;
      process.env.PORT = String(boundPort);
      reportInfo(`Port ${prev} failed (EADDRINUSE); switched to ${boundPort}`);
      httpServer.listen(boundPort, serverConfig.state.host);
    }
  }

  let tunnelHandle = null;
  let url = "http://127.0.0.1:" + boundPort + "/mcp";
  let activeProvider = "local";
  const cleanupAll = () => {
    try { tunnelHandle?.stop?.(); } catch {}
    unregisterActiveInstancePort({ coordDir, instanceKey: profileHome, pid: process.pid });
  };
  process.once("SIGTERM", () => { cleanupAll(); process.exit(0); });
  process.once("SIGINT", () => { cleanupAll(); process.exit(0); });
  process.once("exit", cleanupAll);

  registerActiveInstancePort({
    coordDir,
    instanceKey: profileHome,
    pid: process.pid,
    mode: "cli",
    instanceId,
    deviceId: serverConfig.state.deviceId || "",
    dataDir: profileHome,
    port: boundPort,
    provider: activeProvider,
  });

  try {
    if (!isLocal) {
      let cliDotEnv = {};
      try {
        const envPath = file(".env", profileHome);
        if (fs.existsSync(envPath)) {
          cliDotEnv = dotenv.parse(fs.readFileSync(envPath, "utf8"));
        }
      } catch {}
      const tunnelConfig = {
        ...config,
        port: boundPort,
        coordDir,
        instanceId,
        deviceId: serverConfig.state.deviceId || "",
        tsAuthKey: config.tsAuthKey || process.env.TS_AUTHKEY || cliDotEnv.TS_AUTHKEY || "",
        tsHostname:
          config.tsHostname ||
          process.env.LOCAL_MCP_TSFUNNEL_HOSTNAME ||
          cliDotEnv.LOCAL_MCP_TSFUNNEL_HOSTNAME ||
          "",
        tsStateReady: fs.existsSync(path.join(profileHome, "tsfunnel-state", "tailscaled.state")),
        onStatus: reportInfo,
      };
      tunnelHandle = await startTunnel(tunnelConfig, boundPort, profileHome);
      activeProvider = tunnelHandle.provider;
      if (activeProvider === "local") {
        isLocal = true;
        url = `http://127.0.0.1:${boundPort}/mcp`;
        serverConfig.state.connectionMode = "local";
        serverConfig.state.publicMcpUrl = "";
        serverConfig.state.quickTunnel = false;
      } else {
        url = `${tunnelHandle.origin}/mcp?secret-key=${encodeURIComponent(key)}`;
        serverConfig.state.publicMcpUrl = url;
        serverConfig.state.quickTunnel = isQuickTunnelMode(activeProvider);
      }
    }
    const runtimeConfig = { ...config, port: boundPort };
    const savedCfg = isLocal ? runtimeConfig : { ...runtimeConfig, secretKey: key };
    save("cli.json", savedCfg, profileHome);
    save("cli.pid.json", { pid: process.pid, port: boundPort, key, url, provider: activeProvider }, profileHome);
    registerActiveInstancePort({
      coordDir,
      instanceKey: profileHome,
      pid: process.pid,
      mode: "cli",
      instanceId,
      deviceId: serverConfig.state.deviceId || "",
      dataDir: profileHome,
      port: boundPort,
      provider: activeProvider,
      publicOrigin: isLocal ? "" : (tunnelHandle?.origin || ""),
    });
  } catch (error) {
    cleanupAll();
    httpServer.close();
    throw error;
  }
  if (process.send) process.send({ url, provider: activeProvider });
  else console.log(url);
}
