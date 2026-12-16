import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createRuntimeConfig } from "../../src/core/config.js";
import {
  DEVICE_ID_ALPHABET,
  DEVICE_ID_REGEX,
  deriveDeviceIdFromMachineId,
  encodeBase32,
  getPlatformPrefix,
  isValidDeviceId,
  readSystemMachineId,
  resolveOrCreateDeviceId,
} from "../../src/core/device-id.js";

test("device-id alphabet, prefix mapping, and Base32 format validation", () => {
  assert.equal(DEVICE_ID_ALPHABET.length, 32);
  for (const ambiguous of ["0", "1", "o", "l"]) {
    assert.equal(DEVICE_ID_ALPHABET.includes(ambiguous), false);
  }
  assert.equal(DEVICE_ID_ALPHABET, DEVICE_ID_ALPHABET.toLowerCase());

  assert.equal(getPlatformPrefix("win32"), "win");
  assert.equal(getPlatformPrefix("darwin"), "mac");
  assert.equal(getPlatformPrefix("linux"), "lnx");
  assert.equal(getPlatformPrefix("freebsd"), "lnx");

  const winId = deriveDeviceIdFromMachineId("machine-uuid-alpha", "win32");
  const macId = deriveDeviceIdFromMachineId("machine-uuid-alpha", "darwin");
  const lnxId = deriveDeviceIdFromMachineId("machine-uuid-alpha", "linux");

  assert.match(winId, /^win_[23456789abcdefghijkmnpqrstuvwxyz]{12}$/);
  assert.match(macId, /^mac_[23456789abcdefghijkmnpqrstuvwxyz]{12}$/);
  assert.match(lnxId, /^lnx_[23456789abcdefghijkmnpqrstuvwxyz]{12}$/);
  assert.equal(winId.slice(4), macId.slice(4));
  assert.equal(macId.slice(4), lnxId.slice(4));

  assert.equal(isValidDeviceId(winId, "win32"), true);
  assert.equal(isValidDeviceId(winId, "darwin"), false);
  assert.equal(isValidDeviceId("win_01olabcd2345"), false);
  assert.equal(encodeBase32(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), 12), "zzzzzzzzzzzz");
});

test("readSystemMachineId parses Windows Registry, macOS IOPlatformUUID, and Linux machine-id", () => {
  const winVal = readSystemMachineId({
    platform: "win32",
    execFileSyncFn: () =>
      "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    11111111-2222-3333-4444-555555555555\r\n",
  });
  assert.equal(winVal, "11111111-2222-3333-4444-555555555555");

  const macVal = readSystemMachineId({
    platform: "darwin",
    execFileSyncFn: () =>
      '{\n  "IOPlatformSerialNumber" = "C02XYZ",\n  "IOPlatformUUID" = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"\n}\n',
  });
  assert.equal(macVal, "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE");

  const lnxVal = readSystemMachineId({
    platform: "linux",
    readFileSyncFn: (filePath) => {
      if (filePath === "/etc/machine-id") throw new Error("ENOENT");
      if (filePath === "/var/lib/dbus/machine-id") return "  deadbeef00112233445566778899aabb \n";
      return "";
    },
  });
  assert.equal(lnxVal, "deadbeef00112233445566778899aabb");
});

test("resolveOrCreateDeviceId is deterministic on same machine and self-heals on copied config", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-device-id-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const artifactDir = path.join(tmpDir, ".mcp-artifacts");

  const first = resolveOrCreateDeviceId({
    artifactDir,
    platform: "win32",
    readRawMachineId: () => "uuid-host-A",
    useCache: false,
  });
  assert.equal(first.source, "machine-id");
  assert.equal(first.regenerated, false);
  assert.equal(first.persisted, true);
  assert.match(first.deviceId, DEVICE_ID_REGEX);
  assert.ok(first.deviceId.startsWith("win_"));

  const second = resolveOrCreateDeviceId({
    artifactDir,
    platform: "win32",
    readRawMachineId: () => "uuid-host-A",
    useCache: false,
  });
  assert.equal(second.deviceId, first.deviceId);
  assert.equal(second.regenerated, false);

  // Copy config directory to Machine B -> fingerprint mismatch triggers automatic recompute
  const onHostB = resolveOrCreateDeviceId({
    artifactDir,
    platform: "win32",
    readRawMachineId: () => "uuid-host-B",
    useCache: false,
  });
  assert.equal(onHostB.source, "machine-id");
  assert.equal(onHostB.regenerated, true);
  assert.notEqual(onHostB.deviceId, first.deviceId);
  assert.ok(onHostB.deviceId.startsWith("win_"));

  const persistedJson = JSON.parse(await readFile(path.join(artifactDir, "device-id.json"), "utf8"));
  assert.equal(persistedJson.deviceId, onHostB.deviceId);

  // Cross-OS config migration (Windows -> macOS) also recomputes cleanly
  const onMacHost = resolveOrCreateDeviceId({
    artifactDir,
    platform: "darwin",
    readRawMachineId: () => "uuid-host-mac",
    useCache: false,
  });
  assert.equal(onMacHost.regenerated, true);
  assert.ok(onMacHost.deviceId.startsWith("mac_"));
});

test("resolveOrCreateDeviceId uses 80-bit cryptographic random fallback when machine UUID is unavailable", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-device-fallback-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const artifactDir = path.join(tmpDir, ".mcp-artifacts");

  let observedRandomBytesCount = 0;
  const first = resolveOrCreateDeviceId({
    artifactDir,
    platform: "linux",
    readRawMachineId: () => "",
    randomBytesFn: (n) => {
      observedRandomBytesCount = n;
      return Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    },
    useCache: false,
  });
  assert.equal(observedRandomBytesCount, 10);
  assert.equal(first.source, "random-fallback");
  assert.ok(first.deviceId.startsWith("lnx_"));
  assert.match(first.deviceId, DEVICE_ID_REGEX);

  // Subsequent restart in same container keeps persisted fallback ID
  const second = resolveOrCreateDeviceId({
    artifactDir,
    platform: "linux",
    readRawMachineId: () => "",
    randomBytesFn: () => Buffer.from([99, 99, 99, 99, 99, 99, 99, 99, 99, 99]),
    useCache: false,
  });
  assert.equal(second.deviceId, first.deviceId);
  assert.equal(second.regenerated, false);

  // If a hardware-fingerprinted config is copied into a machine-id-less container, do not reuse foreign machine ID
  await writeFile(
    path.join(artifactDir, "device-id.json"),
    JSON.stringify({
      version: 1,
      deviceId: "win_abcdef234567",
      platform: "win32",
      source: "machine-id",
      machineFingerprint: "foreign-fp",
    }),
    "utf8"
  );
  const isolated = resolveOrCreateDeviceId({
    artifactDir,
    platform: "linux",
    readRawMachineId: () => "",
    useCache: false,
  });
  assert.equal(isolated.source, "random-fallback");
  assert.equal(isolated.regenerated, true);
  assert.ok(isolated.deviceId.startsWith("lnx_"));
  assert.notEqual(isolated.deviceId, "win_abcdef234567");
});

test("createRuntimeConfig exposes valid config.state.deviceId", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-cfg-devid-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const config = createRuntimeConfig({
    cwd: tmpDir,
    env: {
      SECRET_KEY: "cfg-device-id-secret",
      LOCALMCP_RUNTIME_DIR: tmpDir,
      LOCAL_CONTROL_ROOTS: tmpDir,
    },
  });
  assert.ok(isValidDeviceId(config.state.deviceId, process.platform));
});

test("resolveOrCreateDeviceId derives distinct persistent deviceIds per isolated instanceId while preserving default", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-inst-devid-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const defArt = path.join(tmpDir, "def", ".mcp-artifacts");
  const workArt = path.join(tmpDir, "work", ".mcp-artifacts");
  const cliArt = path.join(tmpDir, "cli", ".mcp-artifacts");
  const fakeRead = () => "same-host-machine-guid-001";

  const defId = resolveOrCreateDeviceId({ artifactDir: defArt, platform: "win32", readRawMachineId: fakeRead, useCache: false });
  const explicitDefault = resolveOrCreateDeviceId({ artifactDir: path.join(tmpDir, "def2", ".mcp-artifacts"), platform: "win32", instanceId: "default", readRawMachineId: fakeRead, useCache: false });
  const workId = resolveOrCreateDeviceId({ artifactDir: workArt, platform: "win32", instanceId: "desktop:work", readRawMachineId: fakeRead, useCache: false });
  const cliId = resolveOrCreateDeviceId({ artifactDir: cliArt, platform: "win32", instanceId: "cli", readRawMachineId: fakeRead, useCache: false });

  assert.equal(defId.deviceId, explicitDefault.deviceId);
  assert.notEqual(workId.deviceId, defId.deviceId);
  assert.notEqual(cliId.deviceId, defId.deviceId);
  assert.notEqual(workId.deviceId, cliId.deviceId);
  assert.match(workId.deviceId, DEVICE_ID_REGEX);
  assert.match(cliId.deviceId, DEVICE_ID_REGEX);

  // Re-reading workArt with same instanceId is stable, changing instanceId self-heals
  const workRepeat = resolveOrCreateDeviceId({ artifactDir: workArt, platform: "win32", instanceId: "desktop:work", readRawMachineId: fakeRead, useCache: false });
  assert.equal(workRepeat.deviceId, workId.deviceId);
  assert.equal(workRepeat.regenerated, false);

  const workReassigned = resolveOrCreateDeviceId({ artifactDir: workArt, platform: "win32", instanceId: "desktop:other", readRawMachineId: fakeRead, useCache: false });
  assert.notEqual(workReassigned.deviceId, workId.deviceId);
  assert.equal(workReassigned.regenerated, true);
});
