import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import {
  ANDROID_UPDATE_CHANNELS,
  ANDROID_UPDATE_MAX_APK_BYTES,
  buildAndroidVersionManifest,
  computeAndroidVersionCode,
  computePrereleaseAndroidVersionCode,
  computeStableAndroidVersionCode,
  createAndroidUpdateProxy,
  fetchAllowlistedAsset,
  isAllowedGitHubReleaseUrl,
  normalizeAndroidUpdateChannel,
  validateAndroidVersionManifest,
  validatePhasedPrereleaseSemver,
} from "../../src/core/android-update-proxy.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { UI_LOCALES } from "../../src/ui/copy.js";
import {
  generateAndroidVersionManifestFile,
  verifyAndroidVersionManifestAgainstApk,
} from "../generate-android-version.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRepoFile(relPath) {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function makeFakeApkBuffer(payloadText = "localmcp-android-apk-body") {
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), Buffer.from(payloadText, "utf8")]);
}

function makeMockResponse({ status = 200, headers = {}, body = Buffer.alloc(0) } = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [String(k).toLowerCase(), String(v)])
  );
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  return {
    status,
    headers: {
      get: (k) => normalizedHeaders.get(String(k).toLowerCase()) ?? null,
    },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
      async cancel() {},
    },
  };
}

async function startMobileProxyServer(t, { proxy, secret = "mobile-updater-secret-2026" }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-android-updater-"));
  const home = path.join(dir, "home");
  const workspace = path.join(dir, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      MCP_SERVER_NAME: "Updater-Proxy-Host",
      LOCAL_CONTROL_ROOTS: workspace,
    },
  });
  config.state.deviceId = "dev-updater-host-1";
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspace, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });
  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(dir, "ui.db"),
    imgCacheDir: path.join(dir, "img-cache"),
    attachmentsDir: path.join(dir, "attachments"),
    androidUpdateProxy: proxy,
  });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await uiRouter.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    try {
      uiRouter.close();
    } catch {}
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return { origin: `http://127.0.0.1:${srv.address().port}`, secret };
}

test("SSRF allowlist strictly permits only dlaq/local-mcp GitHub Releases and safe CDN redirects", async () => {
  assert.equal(normalizeAndroidUpdateChannel(undefined), "preview");
  assert.equal(normalizeAndroidUpdateChannel(""), "preview");
  assert.equal(normalizeAndroidUpdateChannel("preview"), "preview");
  assert.equal(normalizeAndroidUpdateChannel("STABLE"), "stable");
  assert.equal(normalizeAndroidUpdateChannel("http://127.0.0.1"), null);
  assert.equal(normalizeAndroidUpdateChannel("../preview"), null);
  assert.equal(normalizeAndroidUpdateChannel("nightly"), null);

  assert.equal(
    isAllowedGitHubReleaseUrl(ANDROID_UPDATE_CHANNELS.preview.manifestUrl, { isInitial: true }),
    true
  );
  assert.equal(
    isAllowedGitHubReleaseUrl(ANDROID_UPDATE_CHANNELS.stable.apkUrl, { isInitial: true }),
    true
  );
  assert.equal(
    isAllowedGitHubReleaseUrl("https://objects.githubusercontent.com/github-production-release-asset/foo.apk", {
      isInitial: false,
    }),
    true
  );
  assert.equal(
    isAllowedGitHubReleaseUrl("https://objects.githubusercontent.com/github-production-release-asset/foo.apk", {
      isInitial: true,
    }),
    false
  );

  for (const badUrl of [
    "http://github.com/dlaq/local-mcp/releases/download/preview/LocalMCP-android-preview.apk",
    "https://github.com/attacker/local-mcp/releases/download/preview/LocalMCP-android-preview.apk",
    "https://github.com/dlaq/local-mcp/releases/download/../../attacker/repo/evil.apk",
    "https://github.com/dlaq/local-mcp/releases/download/%2e%2e/evil.apk",
    "https://user:pass@github.com/dlaq/local-mcp/releases/download/preview/a.apk",
    "https://github.com:8443/dlaq/local-mcp/releases/download/preview/a.apk",
    "https://127.0.0.1/latest/meta-data/",
    "https://169.254.169.254/latest/meta-data/",
    "https://evil.example/LocalMCP-android-preview.apk",
    "file:///etc/passwd",
  ]) {
    assert.equal(isAllowedGitHubReleaseUrl(badUrl, { isInitial: true }), false, `Expected initial block: ${badUrl}`);
    assert.equal(isAllowedGitHubReleaseUrl(badUrl, { isInitial: false }), false, `Expected redirect block: ${badUrl}`);
  }

  // Redirect to cloud metadata / evil host must be rejected with SSRF_BLOCKED
  await assert.rejects(
    () =>
      fetchAllowlistedAsset(ANDROID_UPDATE_CHANNELS.preview.manifestUrl, {
        fetchImpl: async () =>
          makeMockResponse({
            status: 302,
            headers: { location: "https://169.254.169.254/latest/meta-data/" },
          }),
      }),
    (err) => err?.code === "SSRF_BLOCKED"
  );

  // Redirect from official GitHub Release to objects.githubusercontent.com succeeds
  let calls = 0;
  const ok = await fetchAllowlistedAsset(ANDROID_UPDATE_CHANNELS.preview.manifestUrl, {
    fetchImpl: async (url) => {
      calls += 1;
      if (calls === 1) {
        assert.equal(url, ANDROID_UPDATE_CHANNELS.preview.manifestUrl);
        return makeMockResponse({
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/release-assets/android-version.json" },
        });
      }
      assert.equal(url, "https://objects.githubusercontent.com/release-assets/android-version.json");
      return makeMockResponse({ status: 200, body: '{"ok":true}' });
    },
  });
  assert.equal(calls, 2);
  assert.equal(ok.buffer.toString("utf8"), '{"ok":true}');

  // Oversized payload is rejected
  await assert.rejects(
    () =>
      fetchAllowlistedAsset(ANDROID_UPDATE_CHANNELS.preview.manifestUrl, {
        maxBytes: 16,
        fetchImpl: async () => makeMockResponse({ status: 200, body: "0123456789abcdef0123456789" }),
      }),
    (err) => err?.code === "PAYLOAD_TOO_LARGE"
  );
});

test("android-version.json generator, schema validator, SemVer 2.0 phased & stable versionCode math, and tamper verification", () => {
  const c0210 = computeStableAndroidVersionCode("0.2.10");
  const c030 = computeStableAndroidVersionCode("0.3.0");
  const c031 = computeStableAndroidVersionCode("v0.3.1");
  const c100 = computeStableAndroidVersionCode("1.0.0");
  assert.equal(c030, 30100);
  assert.equal(computePrereleaseAndroidVersionCode("0.3.0-alpha.1"), 30001);
  assert.equal(computePrereleaseAndroidVersionCode("0.3.0-alpha.2"), 30002);
  assert.equal(computePrereleaseAndroidVersionCode("0.3.0-beta.1"), 30034);
  assert.equal(computePrereleaseAndroidVersionCode("0.3.0-beta.2"), 30035);
  assert.equal(computePrereleaseAndroidVersionCode("0.3.0-rc.1"), 30067);
  assert.equal(computePrereleaseAndroidVersionCode("0.3.0-rc.33"), 30099);
  assert.equal(computeAndroidVersionCode("0.3.0-beta.1"), 30034);
  assert.equal(computeAndroidVersionCode("0.3.0"), 30100);
  assert.ok(
    c0210 < computeAndroidVersionCode("0.3.0-alpha.1") &&
      computeAndroidVersionCode("0.3.0-alpha.1") < computeAndroidVersionCode("0.3.0-beta.1") &&
      computeAndroidVersionCode("0.3.0-beta.1") < computeAndroidVersionCode("0.3.0-rc.1") &&
      computeAndroidVersionCode("0.3.0-rc.33") < c030 &&
      c030 < c031 &&
      c031 < c100
  );
  assert.throws(() => validatePhasedPrereleaseSemver("0.3.0-beta10"), /dot-separated/i);
  assert.throws(() => validatePhasedPrereleaseSemver("0.3.0-beta.0"), /dot-separated/i);
  assert.throws(() => validatePhasedPrereleaseSemver("0.3.0-preview.1"), /alpha\|beta\|rc/i);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-manifest-gen-"));
  try {
    const apkPath = path.join(tmpDir, "LocalMCP-android-preview.apk");
    const manifestPath = path.join(tmpDir, "android-version.json");
    const apkBytes = makeFakeApkBuffer("preview-apk-payload-v30123");
    writeFileSync(apkPath, apkBytes);

    const manifest = generateAndroidVersionManifestFile({
      channel: "preview",
      versionCode: 30123,
      versionName: "0.3.0-preview.123",
      apkPath,
      apkName: "LocalMCP-android-preview.apk",
      downloadUrl: ANDROID_UPDATE_CHANNELS.preview.apkUrl,
      publishedAt: "2026-12-14T00:00:00.000Z",
      outPath: manifestPath,
    });

    const expectedSha = createHash("sha256").update(apkBytes).digest("hex");
    assert.deepEqual(manifest, {
      channel: "preview",
      versionCode: 30123,
      versionName: "0.3.0-preview.123",
      apkName: "LocalMCP-android-preview.apk",
      downloadUrl: ANDROID_UPDATE_CHANNELS.preview.apkUrl,
      sha256: expectedSha,
      sizeBytes: apkBytes.length,
      publishedAt: "2026-12-14T00:00:00.000Z",
    });

    const verified = verifyAndroidVersionManifestAgainstApk(manifestPath, apkPath, { expectedChannel: "preview" });
    assert.equal(verified.sha256, expectedSha);

    // Tampering 1 byte in APK must fail verification immediately
    const tampered = Buffer.from(apkBytes);
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(apkPath, tampered);
    assert.throws(
      () => verifyAndroidVersionManifestAgainstApk(manifestPath, apkPath, { expectedChannel: "preview" }),
      /SHA-256 mismatch/
    );

    // Invalid manifest contracts rejected
    assert.throws(
      () =>
        validateAndroidVersionManifest(
          { ...manifest, downloadUrl: "https://evil.example/LocalMCP-android-preview.apk" },
          { expectedChannel: "preview" }
        ),
      /downloadUrl/
    );
    assert.throws(
      () => validateAndroidVersionManifest({ ...manifest, sha256: "not-a-hex-sha" }),
      /sha256/
    );
    assert.throws(
      () => validateAndroidVersionManifest({ ...manifest, sizeBytes: ANDROID_UPDATE_MAX_APK_BYTES + 1 }),
      /sizeBytes/
    );
    assert.throws(
      () => validateAndroidVersionManifest({ ...manifest, channel: "stable" }, { expectedChannel: "preview" }),
      /channel mismatch/
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Authenticated /api/mobile/update-manifest and /api/mobile/update-apk enforce auth, CORS, channel allowlist, and SHA-256 integrity", async (t) => {
  const apkBytes = makeFakeApkBuffer("official-preview-apk-binary-data");
  const apkSha = createHash("sha256").update(apkBytes).digest("hex");
  const validManifest = buildAndroidVersionManifest({
    channel: "preview",
    versionCode: 30555,
    versionName: "0.3.0-preview.555",
    apkName: "LocalMCP-android-preview.apk",
    downloadUrl: ANDROID_UPDATE_CHANNELS.preview.apkUrl,
    sha256: apkSha,
    sizeBytes: apkBytes.length,
    publishedAt: "2026-12-14T01:00:00.000Z",
  });

  let tamperApk = false;
  let redirectEvil = false;
  const proxy = createAndroidUpdateProxy({
    manifestCacheTtlMs: 0,
    fetchImpl: async (url) => {
      if (redirectEvil) {
        return makeMockResponse({ status: 302, headers: { location: "http://127.0.0.1:24892/health" } });
      }
      if (url === ANDROID_UPDATE_CHANNELS.preview.manifestUrl) {
        return makeMockResponse({
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(validManifest),
        });
      }
      if (url === ANDROID_UPDATE_CHANNELS.preview.apkUrl) {
        return makeMockResponse({
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/localmcp/LocalMCP-android-preview.apk" },
        });
      }
      if (url === "https://objects.githubusercontent.com/localmcp/LocalMCP-android-preview.apk") {
        return makeMockResponse({
          status: 200,
          headers: { "content-type": "application/vnd.android.package-archive" },
          body: tamperApk ? makeFakeApkBuffer("tampered-bytes") : apkBytes,
        });
      }
      return makeMockResponse({ status: 404, body: "Not Found" });
    },
  });

  const { origin, secret } = await startMobileProxyServer(t, { proxy });
  const appOrigin = "https://appassets.androidplatform.net";

  // 1. Unauthenticated requests rejected with 401
  const unauthManifest = await fetch(`${origin}/api/mobile/update-manifest?channel=preview`);
  assert.equal(unauthManifest.status, 401);
  const unauthApk = await fetch(`${origin}/api/mobile/update-apk?channel=preview`);
  assert.equal(unauthApk.status, 401);

  // 2. Obtain valid mobile Bearer token
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const { token } = await loginRes.json();
  assert.match(String(token || ""), /^lmcp_ui_v3\./);

  // 3. CORS preflight succeeds for Android shell origin
  const preflight = await fetch(`${origin}/api/mobile/update-manifest?channel=preview`, {
    method: "OPTIONS",
    headers: {
      origin: appOrigin,
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), appOrigin);

  // 4. Invalid channel rejected with 400; POST rejected with 405
  const badChannel = await fetch(`${origin}/api/mobile/update-manifest?channel=https://evil.example`, {
    headers: { origin: appOrigin, authorization: `Bearer ${token}` },
  });
  assert.equal(badChannel.status, 400);
  const badMethod = await fetch(`${origin}/api/mobile/update-manifest?channel=preview`, {
    method: "POST",
    headers: { origin: appOrigin, authorization: `Bearer ${token}` },
  });
  assert.equal(badMethod.status, 405);

  // 5. Authenticated manifest proxy returns validated JSON
  const okManifest = await fetch(`${origin}/api/mobile/update-manifest?channel=preview`, {
    headers: { origin: appOrigin, authorization: `Bearer ${token}` },
  });
  assert.equal(okManifest.status, 200);
  assert.equal(okManifest.headers.get("cache-control"), "no-store");
  assert.deepEqual(await okManifest.json(), validManifest);

  // 6. Authenticated APK proxy streams verified binary with matching SHA-256 header
  const okApk = await fetch(`${origin}/api/mobile/update-apk?channel=preview`, {
    headers: { origin: appOrigin, authorization: `Bearer ${token}` },
  });
  assert.equal(okApk.status, 200);
  assert.equal(okApk.headers.get("content-type"), "application/vnd.android.package-archive");
  assert.equal(okApk.headers.get("x-localmcp-apk-sha256"), apkSha);
  const downloaded = Buffer.from(await okApk.arrayBuffer());
  assert.deepEqual(downloaded, apkBytes);

  // 7. Tampered upstream APK rejected with 502 APK_SHA256_MISMATCH
  tamperApk = true;
  const tamperedRes = await fetch(`${origin}/api/mobile/update-apk?channel=preview`, {
    headers: { origin: appOrigin, authorization: `Bearer ${token}` },
  });
  assert.equal(tamperedRes.status, 502);
  const tamperedBody = await tamperedRes.json();
  assert.equal(tamperedBody.code, "APK_SHA256_MISMATCH");
  tamperApk = false;

  // 8. Evil redirect blocked with 502 SSRF_BLOCKED
  redirectEvil = true;
  const ssrfRes = await fetch(`${origin}/api/mobile/update-manifest?channel=preview`, {
    headers: { origin: appOrigin, authorization: `Bearer ${token}` },
  });
  assert.equal(ssrfRes.status, 502);
  const ssrfBody = await ssrfRes.json();
  assert.equal(ssrfBody.code, "SSRF_BLOCKED");
});

test("AndroidManifest FileProvider/REQUEST_INSTALL_PACKAGES, Kotlin AppUpdater, Gradle channel, and workflows satisfy in-app self-updater contract", () => {
  const manifest = readRepoFile("android/app/src/main/AndroidManifest.xml");
  assert.match(manifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  assert.match(manifest, /androidx\.core\.content\.FileProvider/);
  assert.match(manifest, /android:authorities="\$\{applicationId\}\.fileprovider"/);
  assert.match(manifest, /android:exported="false"/);
  assert.match(manifest, /android:grantUriPermissions="true"/);
  assert.match(manifest, /android:resource="@xml\/file_paths"/);

  const filePaths = readRepoFile("android/app/src/main/res/xml/file_paths.xml");
  assert.match(filePaths, /<cache-path[\s\S]*path="updates\/"/);

  const gradle = readRepoFile("android/app/build.gradle.kts");
  assert.match(gradle, /ANDROID_UPDATE_CHANNEL/);
  assert.match(gradle, /resValue\("string",\s*"app_update_channel"/);
  assert.doesNotMatch(gradle, /okhttp|retrofit|bugly|firebase|appcenter|pgyer/i);

  const updaterKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/AppUpdater.kt");
  assert.match(updaterKt, /MessageDigest\.getInstance\("SHA-256"\)/);
  assert.match(updaterKt, /MessageDigest\.isEqual\(/);
  assert.match(updaterKt, /tmpFile\.delete\(\)/);
  assert.match(updaterKt, /canRequestPackageInstalls\(\)/);
  assert.match(updaterKt, /ACTION_MANAGE_UNKNOWN_APP_SOURCES/);
  assert.match(updaterKt, /fun onActivityResumed\(/);
  assert.match(updaterKt, /FileProvider\.getUriForFile\(/);
  assert.match(updaterKt, /FLAG_GRANT_READ_URI_PERMISSION/);
  assert.match(updaterKt, /application\/vnd\.android\.package-archive/);
  assert.match(updaterKt, /6L \* 60L \* 60L \* 1000L/);
  assert.match(updaterKt, /\/api\/mobile\/update-manifest\?channel=/);
  assert.match(updaterKt, /\/api\/mobile\/update-apk\?channel=/);
  assert.match(updaterKt, /cleanupUpdatesDir/);

  const mainKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MainActivity.kt");
  assert.match(mainKt, /appUpdater\.checkIfDue\(manual = false\)\s*\},\s*3000L\)/);
  assert.match(mainKt, /appUpdater\.onActivityResumed\(this\)/);
  assert.match(mainKt, /window\.__lmcpOnAppUpdateState/);

  const bridgeKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MobileBridge.kt");
  for (const fn of [
    "getAppVersionCode",
    "getUpdateChannel",
    "setUpdateChannel",
    "getAppUpdateStateJson",
    "checkForAppUpdate",
    "startAppUpdate",
    "dismissAppUpdate",
  ]) {
    assert.match(bridgeKt, new RegExp(`fun\\s+${fn}\\s*\\(`), `MobileBridge missing ${fn}()`);
  }

  const previewWf = readRepoFile(".github/workflows/preview-release.yml");
  assert.match(previewWf, /ANDROID_UPDATE_CHANNEL:\s*preview/);
  assert.match(previewWf, /scripts\/generate-android-version\.mjs/);
  assert.match(previewWf, /android-version\.json/);

  const releaseWf = readRepoFile(".github/workflows/release.yml");
  assert.match(releaseWf, /build-android:/);
  assert.match(releaseWf, /ANDROID_UPDATE_CHANNEL=stable/);
  assert.match(releaseWf, /scripts\/generate-android-version\.mjs/);
  assert.match(releaseWf, /LocalMCP-android\.apk/);
  assert.match(releaseWf, /android-version\.json/);

  const serverSrc = readRepoFile("src/server.js");
  assert.match(serverSrc, /url\.pathname\.startsWith\("\/api\/mobile\/"\)/);
});

test("Trilingual workbench copy, connect.html, and remote chat update banner satisfy DESIGN.md and non-blocking interaction contract", () => {
  const requiredKeys = [
    "appUpdateAvailable",
    "appUpdateNow",
    "appUpdateCheck",
    "appUpdateChecking",
    "appUpdateDownloading",
    "appUpdateVerifying",
    "appUpdateInstalling",
    "appUpdatePermRequired",
    "appUpdateUpToDate",
    "appUpdateChannelEmpty",
    "appUpdateShaMismatch",
    "appUpdateFailed",
    "appUpdateChannelLabel",
    "appUpdateChannelPreview",
    "appUpdateChannelStable",
    "appUpdateChannelSwitched",
  ];
  for (const locale of ["zh", "en", "ja"]) {
    for (const key of requiredKeys) {
      assert.ok(UI_LOCALES[locale]?.workbench?.[key], `Missing workbench.${key} for locale ${locale}`);
    }
  }

  const appSrc = readRepoFile("src/ui/public/app.js");
  assert.match(appSrc, /window\.__lmcpOnAppUpdateState\s*=/);
  assert.match(appSrc, /id="mobile-app-update-slot"/);
  assert.match(appSrc, /id="topbar-more-update-slot"/);
  assert.match(appSrc, /data-action="start-app-update"/);
  assert.match(appSrc, /action === "check-app-update"/);
  assert.match(appSrc, /data-action="dismiss-app-update"/);
  assert.match(appSrc, /data-action="toggle-app-update-channel"/);
  assert.match(appSrc, /patchMobileAppUpdateSlot\(\)/);

  const cssSrc = readRepoFile("src/ui/public/styles.css");
  assert.match(cssSrc, /\.mobile-app-update-bar\b/);
  assert.match(cssSrc, /\.mobile-app-update-progress\b/);
  assert.match(cssSrc, /\.topbar-more-btn\.has-update-dot::after/);
  assert.match(cssSrc, /\.topbar-more-item-meta\b/);

  const connectHtml = readRepoFile("android/shell-src/connect.html");
  assert.match(connectHtml, /id="app-update-bar"/);
  assert.match(connectHtml, /id="panel-app-update"/);
  assert.match(connectHtml, /id="btn-ch-preview"/);
  assert.match(connectHtml, /id="btn-ch-stable"/);
  assert.match(connectHtml, /id="btn-check-update"/);
  assert.match(connectHtml, /window\.__lmcpOnAppUpdateState\s*=/);
  assert.doesNotMatch(connectHtml, /font-size\s*:\s*(?:[0-9]|1[0-2])(?:\.[0-9]+)?px/i);
  for (const m of connectHtml.matchAll(/border-radius\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*px/gi)) {
    const r = Number(m[1]);
    assert.ok(r <= 3 || r === 999 || r === 9999, `connect.html border-radius exceeds 3px: ${m[0]}`);
  }
});

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, { encoding: "utf8", windowsHide: true, timeout: 15000 });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) return bin;
  }
  return "";
}

test("Browser E2E verifies connect.html and /remote/chat in-app update banner, channel switch, dismiss, and non-blocking typing", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const proxy = createAndroidUpdateProxy({ manifestCacheTtlMs: 0, fetchImpl: async () => makeMockResponse({ status: 404 }) });
  const { origin, secret } = await startMobileProxyServer(t, { proxy });
  const connectFilePath = path.join(REPO_ROOT, "android", "shell-src", "connect.html");

  const pyScript = `
import json, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
secret = sys.argv[2]
connect_file = sys.argv[3]

with open(connect_file, "rb") as f:
    CONNECT_HTML_BYTES = f.read()

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context(viewport={"width": 375, "height": 812}, locale="zh-CN")
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    login_res = page.request.post(
        origin + "/api/ui/login",
        data=json.dumps({"key": secret}),
        headers={"content-type": "application/json", "origin": "https://appassets.androidplatform.net"},
    )
    assert login_res.status == 200
    tok = login_res.json()["token"]

    def serve_embedded(route):
        parsed = urlparse(route.request.url)
        req_path = parsed.path or "/"
        suffix = req_path + (("?" + parsed.query) if parsed.query else "")
        if req_path == "/connect.html":
            route.fulfill(status=200, body=CONNECT_HTML_BYTES, content_type="text/html; charset=utf-8")
            return
        headers = dict(route.request.headers)
        headers["origin"] = "https://appassets.androidplatform.net"
        if not headers.get("authorization") and (req_path.startswith("/remote/chat") or req_path.startswith("/api/")):
            headers["authorization"] = "Bearer " + tok
        resp = route.fetch(url=origin + suffix, headers=headers)
        route.fulfill(response=resp)

    ctx.route("https://appassets.androidplatform.net/**", serve_embedded)

    page.add_init_script(f"""
      window.__bridgeCalls = [];
      window.__mockUpdateState = {{
        status: "idle",
        channel: "preview",
        buildChannel: "preview",
        currentVersionName: "0.3.0-preview.100",
        currentVersionCode: 30100,
        latestVersionName: "",
        latestVersionCode: 0,
        sizeBytes: 0,
        downloadedBytes: 0,
        progress: 0,
        dismissed: false,
        manual: false,
        errorCode: "",
        errorMessage: ""
      }};
      window.mcpMobile = {{
        getPlatform: () => "android",
        getAppVersion: () => "0.3.0-preview.100",
        getAppVersionCode: () => 30100,
        getApiBaseUrl: () => "https://appassets.androidplatform.net",
        getAuthToken: () => {json.dumps(tok)},
        listDevicesJson: () => "[]",
        getActiveDeviceJson: () => JSON.stringify({{ deviceId: "dev-updater-host-1", alias: "Host", origin: "https://appassets.androidplatform.net", token: {json.dumps(tok)} }}),
        getUpdateChannel: () => window.__mockUpdateState.channel,
        setUpdateChannel: (ch) => {{
          window.__bridgeCalls.push(["setUpdateChannel", ch]);
          window.__mockUpdateState = {{ ...window.__mockUpdateState, channel: ch, status: "checking", manual: true }};
          if (window.__lmcpOnAppUpdateState) window.__lmcpOnAppUpdateState(JSON.stringify(window.__mockUpdateState));
          return ch;
        }},
        getAppUpdateStateJson: () => JSON.stringify(window.__mockUpdateState),
        checkForAppUpdate: (manual) => {{
          window.__bridgeCalls.push(["checkForAppUpdate", Boolean(manual)]);
        }},
        startAppUpdate: () => {{
          window.__bridgeCalls.push(["startAppUpdate"]);
        }},
        dismissAppUpdate: () => {{
          window.__bridgeCalls.push(["dismissAppUpdate"]);
          window.__mockUpdateState = {{ ...window.__mockUpdateState, dismissed: true }};
          if (window.__lmcpOnAppUpdateState) window.__lmcpOnAppUpdateState(JSON.stringify(window.__mockUpdateState));
        }},
        startLanDiscovery: () => {{}},
        stopLanDiscovery: () => {{}},
        syncTheme: () => {{}},
        hapticTick: () => {{}},
        consumePendingDeepLink: () => "",
        consumePendingRouteJson: () => "",
        peekPendingRouteJson: () => "",
        setPendingRouteJson: () => {{}},
        getSafeInsetsJson: () => '{{"top":0,"bottom":0,"left":0,"right":0,"imeBottom":0}}'
      }};
    """)

    # 1. Verify connect.html on real embedded origin
    page.goto("https://appassets.androidplatform.net/connect.html", wait_until="domcontentloaded")
    page.wait_for_selector("#panel-app-update")
    assert page.locator("#app-ver-badge").inner_text().strip() == "v0.3.0-preview.100"
    assert not page.locator("#app-update-bar").is_visible()

    page.evaluate("""() => {
      window.__lmcpOnAppUpdateState(JSON.stringify({
        status: "available",
        channel: "preview",
        currentVersionName: "0.3.0-preview.100",
        currentVersionCode: 30100,
        latestVersionName: "0.3.0-preview.101",
        latestVersionCode: 30101,
        sizeBytes: 501760,
        downloadedBytes: 0,
        progress: 0,
        dismissed: false
      }));
    }""")
    assert page.locator("#app-update-bar").is_visible()
    bar_text = page.locator("#app-update-bar-text").inner_text()
    assert "490 KB" in bar_text, f"Unexpected bar text: {bar_text}"

    overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert overflow <= 1, f"connect.html horizontal overflow: {overflow}px"

    page.click("#btn-update-bar-action")
    page.click("#btn-update-bar-close")
    assert not page.locator("#app-update-bar").is_visible()

    page.click("#btn-ch-stable")
    calls = page.evaluate("() => window.__bridgeCalls")
    assert ["startAppUpdate"] in calls
    assert ["dismissAppUpdate"] in calls
    assert ["setUpdateChannel", "stable"] in calls

    # 2. Verify /remote/chat on real embedded origin + More menu + zero typing interruption
    page.goto("https://appassets.androidplatform.net/remote/chat", wait_until="domcontentloaded")
    page.wait_for_selector(".topbar-more-btn", timeout=15000)

    page.click(".topbar-more-btn")
    page.wait_for_selector("#topbar-more-update-slot", timeout=5000)
    more_text = page.locator("#topbar-more-update-slot").inner_text()
    assert "检查更新" in more_text or "Check for Updates" in more_text, f"Missing check item: {more_text}"
    assert "更新通道" in more_text or "Update Channel" in more_text, f"Missing channel item: {more_text}"
    page.click("[data-action='toggle-app-update-channel']")
    assert not page.locator(".topbar-more-popover").is_visible()

    page.evaluate("""() => {
      const inp = document.createElement("textarea");
      inp.id = "__test_typing_box";
      document.body.appendChild(inp);
      inp.focus();
      window.__lmcpOnAppUpdateState(JSON.stringify({
        status: "available",
        channel: "preview",
        currentVersionName: "0.3.0-preview.100",
        currentVersionCode: 30100,
        latestVersionName: "0.3.0-preview.102",
        latestVersionCode: 30102,
        sizeBytes: 501760,
        downloadedBytes: 0,
        progress: 0,
        dismissed: false
      }));
    }""")
    active_id = page.evaluate("() => document.activeElement && document.activeElement.id")
    assert active_id == "__test_typing_box", f"Update banner interrupted active typing focus: {active_id}"
    assert page.locator(".mobile-app-update-bar").is_visible()
    chat_bar_text = page.locator(".mobile-app-update-text").inner_text()
    assert "490 KB" in chat_bar_text, f"Unexpected chat bar text: {chat_bar_text}"

    overflow_chat = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert overflow_chat <= 1, f"/remote/chat horizontal overflow: {overflow_chat}px"

    page.click(".mobile-app-update-cta")
    page.click(".mobile-app-update-close")
    assert not page.locator(".mobile-app-update-bar").is_visible()

    assert len(errors) == 0, f"Console page errors: {errors}"
    browser.close()
print("PLAYWRIGHT_UPDATER_OK")
`;

  const result = await new Promise((resolve) => {
    const args = pyBin === "py" ? ["-3", "-c", pyScript, origin, secret, connectFilePath] : ["-c", pyScript, origin, secret, connectFilePath];
    const child = spawn(pyBin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
    }, 60000);
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
  assert.equal(result.code, 0, `Playwright updater test failed:\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`);
  assert.match(result.stdout, /PLAYWRIGHT_UPDATER_OK/);
});
