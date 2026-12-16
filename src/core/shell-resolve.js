import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";

export const VALID_DEFAULT_SHELLS = ["auto", "pwsh", "powershell", "cmd", "gitbash"];

export function normalizeDefaultShell(rawValue) {
  const clean = String(rawValue ?? "").trim().toLowerCase();
  return VALID_DEFAULT_SHELLS.includes(clean) ? clean : "auto";
}

let cachedPwsh7 = null;
let cachedPs51 = null;
let cachedCmd = null;
let cachedGitBash = null;

export function resetShellDetectionCache() {
  cachedPwsh7 = null;
  cachedPs51 = null;
  cachedCmd = null;
  cachedGitBash = null;
}

function pathPresent(filePath, existsFn = existsSync, lstatFn = lstatSync) {
  if (!filePath) return false;
  try {
    if (existsFn(filePath)) return true;
  } catch {}
  // WindowsApps execution aliases are AppExecLink reparse points where existsSync can fail in some contexts.
  if (existsFn === existsSync) {
    try {
      lstatFn(filePath);
      return true;
    } catch (err) {
      if (
        /microsoft[\\/]windowsapps[\\/]/i.test(filePath) &&
        err &&
        err.code &&
        err.code !== "ENOENT" &&
        err.code !== "ENOTDIR"
      ) {
        return true;
      }
    }
  }
  return false;
}

function dedupeWindowsPaths(paths) {
  const seen = new Set();
  const out = [];
  for (const item of paths) {
    const clean = String(item || "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function queryWhere(exeName, { env = process.env, spawnSyncFn = spawnSync } = {}) {
  try {
    const res = spawnSyncFn("where.exe", [exeName], {
      timeout: 3000,
      windowsHide: true,
      encoding: "utf8",
      env,
    });
    if (res && res.status === 0 && res.stdout) {
      return String(res.stdout)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
  } catch {}
  return [];
}

function parseFirstLine(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || "";
}

export function probePwsh7Binary({
  env = process.env,
  existsFn = existsSync,
  lstatFn = lstatSync,
  spawnSyncFn = spawnSync,
  probeTimeoutMs = 10000,
  useCache = true,
} = {}) {
  if (useCache && cachedPwsh7 && pathPresent(cachedPwsh7.bin, existsFn, lstatFn)) {
    return { ...cachedPwsh7, available: true };
  }

  const staticCandidates = [
    path.join(env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
    path.join(env.ProgramFiles || "C:\\Program Files", "PowerShell", "7-preview", "pwsh.exe"),
    env["ProgramFiles(x86)"] ? path.join(env["ProgramFiles(x86)"], "PowerShell", "7", "pwsh.exe") : "",
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "pwsh.exe") : "",
  ];
  const whereCandidates = queryWhere("pwsh.exe", { env, spawnSyncFn });
  const candidates = dedupeWindowsPaths([...staticCandidates, ...whereCandidates]);

  let hadProbeFailure = false;
  let timedOut = false;

  for (const bin of candidates) {
    const isFromWhere = whereCandidates.some((w) => w.toLowerCase() === bin.toLowerCase());
    if (!pathPresent(bin, existsFn, lstatFn) && !isFromWhere) {
      continue;
    }
    try {
      const check = spawnSyncFn(
        bin,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"],
        {
          timeout: probeTimeoutMs,
          windowsHide: true,
          encoding: "utf8",
          env,
        }
      );
      if (check && check.status === 0) {
        const version = parseFirstLine(check.stdout);
        const resolved = { bin, edition: "pwsh", version };
        if (useCache) {
          cachedPwsh7 = resolved;
        }
        return { ...resolved, available: true };
      }
      hadProbeFailure = true;
      if (check?.error?.code === "ETIMEDOUT") {
        timedOut = true;
      }
    } catch {
      hadProbeFailure = true;
    }
  }

  // Never permanently cache a failed pwsh probe or fallback so transient cold-start timeouts recover cleanly.
  return { bin: "", edition: "pwsh", version: "", available: false, probeFailed: hadProbeFailure, timedOut };
}

export function resolveWindowsPowerShell51({
  env = process.env,
  existsFn = existsSync,
  lstatFn = lstatSync,
  spawnSyncFn = spawnSync,
  useCache = true,
} = {}) {
  if (useCache && cachedPs51) {
    return { ...cachedPs51, available: true };
  }
  const sysRoot = env.SystemRoot || "C:\\Windows";
  const sysPs = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const bin = pathPresent(sysPs, existsFn, lstatFn) ? sysPs : "powershell.exe";

  let version = "";
  let ok = false;
  try {
    const check = spawnSyncFn(
      bin,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"],
      {
        timeout: 5000,
        windowsHide: true,
        encoding: "utf8",
        env,
      }
    );
    if (check && check.status === 0) {
      version = parseFirstLine(check.stdout);
      ok = true;
    }
  } catch {}

  if (!ok && bin === "powershell.exe" && !pathPresent(sysPs, existsFn, lstatFn)) {
    const wherePs = queryWhere("powershell.exe", { env, spawnSyncFn });
    if (wherePs.length === 0) {
      return { bin: "", edition: "powershell", version: "", available: false };
    }
  }

  const resolved = { bin, edition: "powershell", version: version || "5.1" };
  if (useCache && ok) {
    cachedPs51 = resolved;
  }
  return { ...resolved, available: true };
}

export function resolvePowerShellBinary(options = {}) {
  const prefer = normalizeDefaultShell(options.prefer || "auto");
  if (prefer === "powershell") {
    return resolveWindowsPowerShell51(options);
  }
  const pwsh = probePwsh7Binary(options);
  if (pwsh.available) {
    return pwsh;
  }
  if (prefer === "pwsh") {
    return pwsh;
  }
  return resolveWindowsPowerShell51(options);
}

export function resolveCmdBinary({
  env = process.env,
  existsFn = existsSync,
  lstatFn = lstatSync,
  spawnSyncFn = spawnSync,
  useCache = true,
} = {}) {
  if (useCache && cachedCmd) {
    return { ...cachedCmd, available: true };
  }
  const sysCmd = path.join(env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  const comSpec = String(env.ComSpec || "").trim();
  const bin = comSpec && pathPresent(comSpec, existsFn, lstatFn)
    ? comSpec
    : pathPresent(sysCmd, existsFn, lstatFn)
    ? sysCmd
    : "cmd.exe";

  let version = "";
  let ok = false;
  try {
    const check = spawnSyncFn(bin, ["/d", "/c", "ver"], {
      timeout: 3000,
      windowsHide: true,
      encoding: "utf8",
      env,
    });
    if (check && check.status === 0) {
      ok = true;
      const out = String(check.stdout || "");
      const m = out.match(/\[Version\s+([0-9.]+)\]/i) || out.match(/([0-9]+\.[0-9]+\.[0-9.]+)/);
      version = m?.[1] || "";
    }
  } catch {}

  const resolved = { bin, edition: "cmd", version };
  if (useCache && ok) {
    cachedCmd = resolved;
  }
  return { ...resolved, available: true };
}

function isWslStubBashPath(candidatePath) {
  return /[\\/](?:system32|syswow64|windowsapps)[\\/]bash\.exe$/i.test(String(candidatePath || ""));
}

export function resolveGitBashBinary({
  env = process.env,
  existsFn = existsSync,
  lstatFn = lstatSync,
  spawnSyncFn = spawnSync,
  useCache = true,
} = {}) {
  if (useCache && cachedGitBash && pathPresent(cachedGitBash.bin, existsFn, lstatFn)) {
    return { ...cachedGitBash, available: true };
  }

  const gitCandidates = queryWhere("git.exe", { env, spawnSyncFn }).flatMap((gitBin) => {
    const root = path.resolve(path.dirname(gitBin), "..");
    return [
      path.join(root, "bin", "bash.exe"),
      path.join(root, "usr", "bin", "bash.exe"),
    ];
  });

  const staticCandidates = [
    path.join(env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"),
    path.join(env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin", "bash.exe"),
    env["ProgramFiles(x86)"] ? path.join(env["ProgramFiles(x86)"], "Git", "bin", "bash.exe") : "",
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe") : "",
    env.USERPROFILE ? path.join(env.USERPROFILE, "scoop", "apps", "git", "current", "bin", "bash.exe") : "",
  ];

  const whereBash = queryWhere("bash.exe", { env, spawnSyncFn }).filter((p) => !isWslStubBashPath(p));
  const candidates = dedupeWindowsPaths([...staticCandidates, ...gitCandidates, ...whereBash]).filter(
    (p) => !isWslStubBashPath(p)
  );

  for (const bin of candidates) {
    if (!pathPresent(bin, existsFn, lstatFn)) continue;
    try {
      const check = spawnSyncFn(bin, ["--version"], {
        timeout: 5000,
        windowsHide: true,
        encoding: "utf8",
        env,
      });
      if (check && check.status === 0 && /GNU bash/i.test(String(check.stdout || ""))) {
        const m = String(check.stdout).match(/version\s+([0-9]+(?:\.[0-9]+)*)/i);
        const version = m?.[1] || "";
        const resolved = { bin, edition: "gitbash", version };
        if (useCache) {
          cachedGitBash = resolved;
        }
        return { ...resolved, available: true };
      }
    } catch {}
  }

  return { bin: "", edition: "gitbash", version: "", available: false };
}

export function resolvePosixShellBinary({ existsFn = existsSync } = {}) {
  for (const candidate of ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/bin/sh"]) {
    if (existsFn(candidate)) {
      return { bin: candidate, shell: path.basename(candidate) };
    }
  }
  return { bin: "sh", shell: "sh" };
}

function formatShellVersion(edition, version) {
  return version ? `${edition} ${version}` : edition;
}

export function resolveActiveShellInfo(state = {}, options = {}) {
  const platform = state?.platform || process.platform;
  const defaultShell = normalizeDefaultShell(state?.defaultShell || "auto");
  const requested = options.shellOverride ? normalizeDefaultShell(options.shellOverride) : defaultShell;

  if (platform !== "win32") {
    const posix = resolvePosixShellBinary(options);
    return {
      platform,
      defaultShell,
      activeShell: posix.shell,
      shellVersion: posix.shell,
      bin: posix.bin,
      available: true,
    };
  }

  if (requested === "gitbash") {
    const gb = resolveGitBashBinary(options);
    return {
      platform,
      defaultShell,
      activeShell: "gitbash",
      shellVersion: gb.available ? formatShellVersion("gitbash", gb.version) : "gitbash (unavailable)",
      bin: gb.bin,
      available: gb.available,
    };
  }

  if (requested === "cmd") {
    const cmd = resolveCmdBinary(options);
    return {
      platform,
      defaultShell,
      activeShell: "cmd",
      shellVersion: formatShellVersion("cmd", cmd.version),
      bin: cmd.bin,
      available: cmd.available,
    };
  }

  if (requested === "powershell") {
    const ps51 = resolveWindowsPowerShell51(options);
    return {
      platform,
      defaultShell,
      activeShell: "powershell",
      shellVersion: formatShellVersion("powershell", ps51.version),
      bin: ps51.bin,
      available: ps51.available,
    };
  }

  if (requested === "pwsh") {
    const pwsh = probePwsh7Binary(options);
    return {
      platform,
      defaultShell,
      activeShell: "pwsh",
      shellVersion: pwsh.available ? formatShellVersion("pwsh", pwsh.version) : "pwsh (unavailable)",
      bin: pwsh.bin,
      available: pwsh.available,
    };
  }

  // auto: pwsh -> powershell -> cmd
  const pwsh = probePwsh7Binary(options);
  if (pwsh.available) {
    return {
      platform,
      defaultShell,
      activeShell: "pwsh",
      shellVersion: formatShellVersion("pwsh", pwsh.version),
      bin: pwsh.bin,
      available: true,
    };
  }
  const ps51 = resolveWindowsPowerShell51(options);
  if (ps51.available) {
    return {
      platform,
      defaultShell,
      activeShell: "powershell",
      shellVersion: formatShellVersion("powershell", ps51.version),
      bin: ps51.bin,
      available: true,
    };
  }
  const cmd = resolveCmdBinary(options);
  return {
    platform,
    defaultShell,
    activeShell: "cmd",
    shellVersion: formatShellVersion("cmd", cmd.version),
    bin: cmd.bin,
    available: cmd.available,
  };
}
