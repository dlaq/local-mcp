import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// Unambiguous lowercase Base32 alphabet (32 chars, excludes 0, 1, o, l for readability and URL safety).
export const DEVICE_ID_ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";
export const DEVICE_ID_SHORT_LEN = 12;
export const DEVICE_ID_REGEX = /^(?:win|mac|lnx)_[23456789abcdefghijkmnpqrstuvwxyz]{12}$/;

const HASH_DOMAIN = "local-mcp:device:v1:";
const FINGERPRINT_DOMAIN = "local-mcp:fp:v1:";

const cachedMachineIds = new Map();

export function getPlatformPrefix(platform = process.platform) {
  if (platform === "win32") return "win";
  if (platform === "darwin") return "mac";
  return "lnx";
}

export function encodeBase32(bytes, length = DEVICE_ID_SHORT_LEN) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  let out = "";
  let buffer = 0;
  let bitsLeft = 0;

  for (let i = 0; i < buf.length && out.length < length; i++) {
    buffer = (buffer << 8) | buf[i];
    bitsLeft += 8;
    while (bitsLeft >= 5 && out.length < length) {
      bitsLeft -= 5;
      const index = (buffer >> bitsLeft) & 0x1f;
      out += DEVICE_ID_ALPHABET[index];
    }
  }

  if (out.length < length && bitsLeft > 0) {
    const index = (buffer << (5 - bitsLeft)) & 0x1f;
    out += DEVICE_ID_ALPHABET[index];
  }

  while (out.length < length) {
    out += DEVICE_ID_ALPHABET[0];
  }

  return out;
}

export function isValidDeviceId(value, platform = "") {
  const s = String(value || "").trim();
  if (!DEVICE_ID_REGEX.test(s)) return false;
  if (platform) {
    return s.startsWith(`${getPlatformPrefix(platform)}_`);
  }
  return true;
}

export function readSystemMachineId({
  platform = process.platform,
  readFileSyncFn = readFileSync,
  execFileSyncFn = execFileSync,
} = {}) {
  try {
    if (platform === "win32") {
      const output = String(
        execFileSyncFn(
          "reg",
          ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
          { encoding: "utf8", windowsHide: true, timeout: 2500, stdio: ["ignore", "pipe", "ignore"] }
        ) || ""
      );
      const match = output.match(/MachineGuid\s+REG_\w+\s+([^\r\n]+)/i);
      return match ? match[1].trim() : "";
    }

    if (platform === "darwin") {
      const output = String(
        execFileSyncFn(
          "ioreg",
          ["-rd1", "-c", "IOPlatformExpertDevice"],
          { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] }
        ) || ""
      );
      const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/i);
      if (match && match[1]) return match[1].trim();

      const profilerOut = String(
        execFileSyncFn(
          "system_profiler",
          ["SPHardwareDataType"],
          { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] }
        ) || ""
      );
      const hwMatch = profilerOut.match(/Hardware UUID:\s*([^\r\n]+)/i);
      return hwMatch ? hwMatch[1].trim() : "";
    }

    for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      try {
        const content = String(readFileSyncFn(candidate, "utf8") || "").trim();
        if (content) return content;
      } catch {}
    }
    return "";
  } catch {
    return "";
  }
}

function readCachedSystemMachineId(platform) {
  if (cachedMachineIds.has(platform)) {
    return cachedMachineIds.get(platform);
  }
  const value = readSystemMachineId({ platform });
  cachedMachineIds.set(platform, value);
  return value;
}

function normalizeInstanceScope(instanceId) {
  const clean = String(instanceId || "").trim();
  return clean && clean !== "default" ? clean : "";
}

export function computeMachineFingerprint(rawMachineId, platform = process.platform, instanceId = "") {
  const clean = String(rawMachineId || "").trim();
  if (!clean) return "";
  const scope = normalizeInstanceScope(instanceId);
  const input = scope
    ? `${FINGERPRINT_DOMAIN}${platform}:${clean}\0inst:${scope}`
    : `${FINGERPRINT_DOMAIN}${platform}:${clean}`;
  return createHash("sha256")
    .update(input)
    .digest("hex");
}

export function deriveDeviceIdFromMachineId(rawMachineId, platform = process.platform, instanceId = "") {
  const clean = String(rawMachineId || "").trim();
  if (!clean) {
    throw new Error("rawMachineId is required to derive deterministic deviceId.");
  }
  const scope = normalizeInstanceScope(instanceId);
  const input = scope ? `${HASH_DOMAIN}${clean}\0inst:${scope}` : `${HASH_DOMAIN}${clean}`;
  const digest = createHash("sha256").update(input).digest();
  return `${getPlatformPrefix(platform)}_${encodeBase32(digest, DEVICE_ID_SHORT_LEN)}`;
}

export function generateRandomDeviceId(platform = process.platform, randomBytesFn = randomBytes) {
  const entropy = randomBytesFn(10); // 80-bit cryptographic randomness (>= 60 bits encoded)
  return `${getPlatformPrefix(platform)}_${encodeBase32(entropy, DEVICE_ID_SHORT_LEN)}`;
}

function readStoredDeviceRecord(targetPath) {
  if (!targetPath || !existsSync(targetPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(targetPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function persistDeviceRecord(targetPath, record) {
  if (!targetPath) return false;
  try {
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function resolveOrCreateDeviceId({
  artifactDir = "",
  filePath = "",
  platform = process.platform,
  readRawMachineId = null,
  randomBytesFn = randomBytes,
  useCache = true,
  instanceId = process.env.LOCALMCP_INSTANCE_ID || "",
} = {}) {
  const targetPath = filePath || (artifactDir ? path.join(artifactDir, "device-id.json") : "");
  const scope = normalizeInstanceScope(instanceId);
  const rawMachineId = String(
    typeof readRawMachineId === "function"
      ? readRawMachineId(platform)
      : useCache
        ? readCachedSystemMachineId(platform)
        : readSystemMachineId({ platform })
  ).trim();

  const stored = readStoredDeviceRecord(targetPath);

  if (rawMachineId) {
    const expectedId = deriveDeviceIdFromMachineId(rawMachineId, platform, scope);
    const fingerprint = computeMachineFingerprint(rawMachineId, platform, scope);
    if (
      stored &&
      stored.deviceId === expectedId &&
      stored.machineFingerprint === fingerprint &&
      stored.platform === platform &&
      normalizeInstanceScope(stored.instanceId) === scope &&
      isValidDeviceId(stored.deviceId, platform)
    ) {
      return {
        deviceId: stored.deviceId,
        source: "machine-id",
        regenerated: false,
        persisted: true,
        filePath: targetPath,
      };
    }

    const regenerated = Boolean(stored && stored.deviceId && stored.deviceId !== expectedId);
    const persisted = persistDeviceRecord(targetPath, {
      version: 1,
      deviceId: expectedId,
      platform,
      ...(scope ? { instanceId: scope } : {}),
      source: "machine-id",
      machineFingerprint: fingerprint,
      updatedAt: new Date().toISOString(),
    });
    return {
      deviceId: expectedId,
      source: "machine-id",
      regenerated,
      persisted,
      filePath: targetPath,
    };
  }

  if (
    stored &&
    stored.source === "random-fallback" &&
    stored.platform === platform &&
    normalizeInstanceScope(stored.instanceId) === scope &&
    isValidDeviceId(stored.deviceId, platform)
  ) {
    return {
      deviceId: stored.deviceId,
      source: "random-fallback",
      regenerated: false,
      persisted: true,
      filePath: targetPath,
    };
  }

  const fallbackId = generateRandomDeviceId(platform, randomBytesFn);
  const regenerated = Boolean(stored && stored.deviceId);
  const persisted = persistDeviceRecord(targetPath, {
    version: 1,
    deviceId: fallbackId,
    platform,
    ...(scope ? { instanceId: scope } : {}),
    source: "random-fallback",
    machineFingerprint: null,
    updatedAt: new Date().toISOString(),
  });
  return {
    deviceId: fallbackId,
    source: "random-fallback",
    regenerated,
    persisted,
    filePath: targetPath,
  };
}
