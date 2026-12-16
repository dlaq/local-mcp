import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "../..");
const {
  buildProxyTunnelEnv,
  clearSystemProxyCache,
  createCloudflareEdgeProxyRelay,
  createProxyAwareFetch,
  detectSystemProxy,
  fetchViaProxy,
  parseElectronProxyString,
  parseEnvProxy,
  parseMacScutilProxy,
  parseWindowsRegProxy,
  shouldBypassProxy,
} = require(path.join(root, "src/core/system-proxy.cjs"));
const { RuntimeManager } = require(path.join(root, "desktop/runtime-manager.cjs"));
const { startTunnel } = await import(pathToFileURL(path.join(root, "src/cli/tunnel.js")).href);

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-cf-proxy-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function startMockHttpConnectProxy(t, onConnectTarget = null) {
  const seenRequests = [];
  const seenConnects = [];
  const server = http.createServer((req, res) => {
    seenRequests.push({ method: req.method, url: req.url, headers: req.headers });
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const targetUrl = new URL(req.url);
      if (targetUrl.pathname === "/204") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (targetUrl.pathname === "/redirect") {
        res.writeHead(302, { location: `${targetUrl.origin}/final` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          proxied: true,
          method: req.method,
          path: targetUrl.pathname,
          body: Buffer.concat(chunks).toString("utf8"),
          customHeader: req.headers["x-test-header"] || "",
        })
      );
    });
  });

  server.on("connect", (req, clientSocket, head) => {
    seenConnects.push({ authority: req.url, auth: req.headers["proxy-authorization"] || "" });
    const target = onConnectTarget ? onConnectTarget(req.url, req) : null;
    if (!target) {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(target.port, target.host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      t.after(() => server.close());
      resolve({ server, port, seenRequests, seenConnects });
    });
  });
}

function startMockSocks5Proxy(t, { requireAuth = null, onTarget }) {
  const seenTargets = [];
  const server = net.createServer((sock) => {
    let stage = "greeting";
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (stage === "greeting") {
          if (buf.length < 2) return;
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) return;
          const methods = Array.from(buf.subarray(2, 2 + nMethods));
          buf = buf.subarray(2 + nMethods);
          if (requireAuth) {
            if (!methods.includes(0x02)) {
              sock.write(Buffer.from([0x05, 0xff]));
              sock.destroy();
              return;
            }
            sock.write(Buffer.from([0x05, 0x02]));
            stage = "auth";
          } else {
            sock.write(Buffer.from([0x05, 0x00]));
            stage = "connect";
          }
        } else if (stage === "auth") {
          if (buf.length < 2) return;
          const uLen = buf[1];
          if (buf.length < 3 + uLen) return;
          const pLen = buf[2 + uLen];
          if (buf.length < 3 + uLen + pLen) return;
          const user = buf.subarray(2, 2 + uLen).toString("utf8");
          const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
          buf = buf.subarray(3 + uLen + pLen);
          if (user === requireAuth.user && pass === requireAuth.pass) {
            sock.write(Buffer.from([0x01, 0x00]));
            stage = "connect";
          } else {
            sock.write(Buffer.from([0x01, 0x01]));
            sock.destroy();
            return;
          }
        } else if (stage === "connect") {
          if (buf.length < 5) return;
          const atyp = buf[3];
          if (atyp !== 0x03) {
            sock.destroy();
            return;
          }
          const hLen = buf[4];
          if (buf.length < 5 + hLen + 2) return;
          const host = buf.subarray(5, 5 + hLen).toString("utf8");
          const port = buf.readUInt16BE(5 + hLen);
          const rest = buf.subarray(5 + hLen + 2);
          buf = Buffer.alloc(0);
          seenTargets.push(`${host}:${port}`);
          sock.removeListener("data", onData);
          const resolved = onTarget(host, port);
          if (!resolved) {
            sock.write(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            sock.destroy();
            return;
          }
          const upstream = net.connect(resolved.port, resolved.host, () => {
            sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (rest.length > 0) upstream.write(rest);
            sock.pipe(upstream);
            upstream.pipe(sock);
          });
          upstream.on("error", () => sock.destroy());
          sock.on("error", () => upstream.destroy());
          return;
        }
      }
    };
    sock.on("data", onData);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      t.after(() => server.close());
      resolve({ server, port, seenTargets });
    });
  });
}

test("system proxy parsers handle Electron, macOS scutil, Windows registry, env vars, and bypass rules", async () => {
  clearSystemProxyCache();

  assert.equal(parseElectronProxyString("DIRECT"), null);
  const el = parseElectronProxyString("PROXY 127.0.0.1:7890; SOCKS5 127.0.0.1:7891; DIRECT");
  assert.equal(el.httpUrl, "http://127.0.0.1:7890");
  assert.equal(el.socksUrl, "socks5://127.0.0.1:7891");
  assert.equal(el.preferredHttpUrl, "http://127.0.0.1:7890");
  assert.equal(el.source, "electron");

  const macSample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
    2 : *.local
  }
  HTTPEnable : 1
  HTTPPort : 7880
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7880
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7881
  SOCKSProxy : 127.0.0.1
}`;
  const mac = parseMacScutilProxy(macSample);
  assert.equal(mac.httpUrl, "http://127.0.0.1:7880");
  assert.equal(mac.httpsUrl, "http://127.0.0.1:7880");
  assert.equal(mac.socksUrl, "socks5://127.0.0.1:7881");
  assert.deepEqual(mac.bypass, ["127.0.0.1", "localhost", "*.local"]);

  const winDisabled = parseWindowsRegProxy(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
  `);
  assert.equal(winDisabled, null);

  const winEnabled = parseWindowsRegProxy(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
    ProxyOverride  REG_SZ    localhost;127.*;192.168.*;10.*;*.corp.internal;<local>
  `);
  assert.equal(winEnabled.httpUrl, "http://127.0.0.1:7890");
  assert.equal(winEnabled.httpsUrl, "http://127.0.0.1:7891");
  assert.equal(winEnabled.socksUrl, "socks5://127.0.0.1:7892");
  assert.equal(shouldBypassProxy("http://192.168.1.50:8080/api", winEnabled), true);
  assert.equal(shouldBypassProxy("http://10.0.0.12/health", winEnabled), true);
  assert.equal(shouldBypassProxy("http://api.corp.internal/v1", winEnabled), true);
  assert.equal(shouldBypassProxy("https://api.cloudflare.com/client/v4", winEnabled), false);

  const builtWinEnv = buildProxyTunnelEnv(
    winEnabled,
    { Http_Proxy: "http://stale:1", No_Proxy: "corp.local" },
    { platform: "win32" }
  );
  assert.equal(builtWinEnv.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(builtWinEnv.HTTPS_PROXY, "http://127.0.0.1:7891");
  assert.equal(builtWinEnv.Http_Proxy, undefined);
  assert.equal(builtWinEnv.http_proxy, undefined);
  assert.equal(builtWinEnv.No_Proxy, undefined);
  assert.equal(builtWinEnv.no_proxy, undefined);
  assert.match(builtWinEnv.NO_PROXY, /corp\.local/);
  assert.match(builtWinEnv.NO_PROXY, /127\.0\.0\.1/);

  let invokedWinRegBin = "";
  const detectedWin = await detectSystemProxy({
    platform: "win32",
    env: { SystemRoot: "D:\\Win" },
    execFileFn: async (bin) => {
      invokedWinRegBin = bin;
      return {
        stdout: "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n",
      };
    },
  });
  assert.equal(invokedWinRegBin, "D:\\Win\\System32\\reg.exe");
  assert.equal(detectedWin.primaryUrl, "http://127.0.0.1:7890");

  const envSocks = parseEnvProxy({ ALL_PROXY: "socks5h://127.0.0.1:1080" });
  assert.equal(envSocks.socksUrl, "socks5://127.0.0.1:1080");
  assert.equal(envSocks.primaryUrl, "socks5://127.0.0.1:1080");

  const builtHttpEnv = buildProxyTunnelEnv(mac, { PATH: "/usr/bin", NO_PROXY: "internal.example" });
  assert.equal(builtHttpEnv.HTTP_PROXY, "http://127.0.0.1:7880");
  assert.equal(builtHttpEnv.HTTPS_PROXY, "http://127.0.0.1:7880");
  assert.match(builtHttpEnv.NO_PROXY, /127\.0\.0\.1/);
  assert.match(builtHttpEnv.NO_PROXY, /localhost/);
  assert.match(builtHttpEnv.NO_PROXY, /::1/);
  assert.match(builtHttpEnv.NO_PROXY, /internal\.example/);

  const builtSocksEnv = buildProxyTunnelEnv(envSocks, {});
  assert.equal(builtSocksEnv.ALL_PROXY, "socks5://127.0.0.1:1080");
  assert.equal(builtSocksEnv.HTTPS_PROXY, "socks5://127.0.0.1:1080");

  assert.equal(shouldBypassProxy("http://127.0.0.1:22083/health", mac), true);
  assert.equal(shouldBypassProxy("http://localhost:3000/mcp", mac), true);
  assert.equal(shouldBypassProxy("http://dev.local/api", mac), true);
  assert.equal(shouldBypassProxy("https://demo.trycloudflare.com/mcp", mac), false);

  // detectSystemProxy priority: Electron -> env -> OS command
  const detectedMac = await detectSystemProxy({
    platform: "darwin",
    env: {},
    execFileFn: async () => ({ stdout: macSample }),
  });
  assert.equal(detectedMac.primaryUrl, "http://127.0.0.1:7880");
});

test("fetchViaProxy and createProxyAwareFetch route public HTTP/SOCKS5 traffic and bypass loopback", async (t) => {
  const httpProxy = await startMockHttpConnectProxy(t);
  const proxyInfo = {
    httpUrl: `http://127.0.0.1:${httpProxy.port}`,
    httpsUrl: `http://127.0.0.1:${httpProxy.port}`,
    preferredHttpUrl: `http://127.0.0.1:${httpProxy.port}`,
    primaryUrl: `http://127.0.0.1:${httpProxy.port}`,
    bypass: [],
  };

  // POST with JSON body + headers through HTTP forward proxy
  const postRes = await fetchViaProxy(
    "http://fake-cf.example.com/mcp",
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-header": "hello" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1 }),
    },
    proxyInfo
  );
  assert.equal(postRes.status, 200);
  const postJson = await postRes.json();
  assert.equal(postJson.proxied, true);
  assert.equal(postJson.method, "POST");
  assert.equal(postJson.customHeader, "hello");
  assert.match(postJson.body, /"jsonrpc":"2\.0"/);

  // 204 null-body and 302 redirect follow
  const res204 = await fetchViaProxy("http://fake-cf.example.com/204", {}, proxyInfo);
  assert.equal(res204.status, 204);
  const resRedir = await fetchViaProxy("http://fake-cf.example.com/redirect", {}, proxyInfo);
  assert.equal(resRedir.status, 200);
  assert.equal((await resRedir.json()).path, "/final");

  // Loopback must bypass proxy in createProxyAwareFetch
  const directCalls = [];
  const awareFetch = createProxyAwareFetch({
    detectSystemProxy: async () => proxyInfo,
    baseFetch: async (input) => {
      directCalls.push(String(input));
      return new Response("direct-ok", { status: 200 });
    },
  });
  const localRes = await awareFetch("http://127.0.0.1:12345/health");
  assert.equal(await localRes.text(), "direct-ok");
  assert.deepEqual(directCalls, ["http://127.0.0.1:12345/health"]);

  const publicRes = await awareFetch("http://remote-check.example.com/ping");
  assert.equal((await publicRes.json()).proxied, true);
  assert.equal(directCalls.length, 1);

  // HTTP over SOCKS5 targeting an unresolvable .invalid host must NEVER invoke local DNS (guards against agent:false ignoring createConnection)
  const localHttpBackend = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ remoteDnsOk: true, host: req.headers.host, path: req.url }));
  });
  await new Promise((resolve) => localHttpBackend.listen(0, "127.0.0.1", resolve));
  const localBackendPort = localHttpBackend.address().port;
  t.after(() => localHttpBackend.close());

  const socksForFetch = await startMockSocks5Proxy(t, {
    onTarget: (host, port) => {
      if (host === "unresolvable-quick-tunnel.invalid" && port === 80) {
        return { host: "127.0.0.1", port: localBackendPort };
      }
      return null;
    },
  });
  const socksFetchRes = await fetchViaProxy(
    "http://unresolvable-quick-tunnel.invalid/health",
    { method: "GET" },
    { socksUrl: `socks5://127.0.0.1:${socksForFetch.port}`, primaryUrl: `socks5://127.0.0.1:${socksForFetch.port}` }
  );
  assert.equal(socksFetchRes.status, 200);
  const socksFetchJson = await socksFetchRes.json();
  assert.equal(socksFetchJson.remoteDnsOk, true);
  assert.equal(socksFetchJson.host, "unresolvable-quick-tunnel.invalid");
  assert.deepEqual(socksForFetch.seenTargets, ["unresolvable-quick-tunnel.invalid:80"]);

  // Electron net.fetch preferred, falling back to baseFetch on ERR_PROXY_CONNECTION_FAILED
  const electronCalls = [];
  const electronFetch = createProxyAwareFetch({
    electronNetFetch: async (input) => {
      electronCalls.push(String(input));
      if (String(input).includes("broken-proxy")) {
        throw new Error("net::ERR_PROXY_CONNECTION_FAILED");
      }
      return new Response("electron-ok", { status: 200 });
    },
    baseFetch: async () => new Response("fallback-direct-ok", { status: 200 }),
  });
  assert.equal(await (await electronFetch(new URL("https://ok.example.com/health"))).text(), "electron-ok");
  assert.equal(await (await electronFetch("https://broken-proxy.example.com/health")).text(), "fallback-direct-ok");
  assert.equal(electronCalls.length, 2);
});

test("createCloudflareEdgeProxyRelay forwards TCP over HTTP CONNECT and SOCKS5 and closes cleanly", async (t) => {
  // Echo TCP backend pretending to be Cloudflare Edge :7844
  const edgeEcho = net.createServer((sock) => {
    sock.on("data", (d) => sock.write(Buffer.concat([Buffer.from("EDGE:"), d])));
  });
  await new Promise((resolve) => edgeEcho.listen(0, "127.0.0.1", resolve));
  const echoPort = edgeEcho.address().port;
  t.after(() => edgeEcho.close());

  // 1. HTTP CONNECT relay (with proxy basic auth)
  const httpProxy = await startMockHttpConnectProxy(t, () => ({ host: "127.0.0.1", port: echoPort }));
  const relayHttp = await createCloudflareEdgeProxyRelay(
    {
      preferredHttpUrl: `http://alice:secret@127.0.0.1:${httpProxy.port}`,
      primaryUrl: `http://alice:secret@127.0.0.1:${httpProxy.port}`,
    },
    {
      targets: [
        { host: "region1.v2.argotunnel.com", port: 7844 },
        { host: "region2.v2.argotunnel.com", port: 7844 },
      ],
    }
  );
  assert.equal(relayHttp.edges.length, 2);

  const [host1, port1Str] = relayHttp.edges[0].split(":");
  const reply1 = await new Promise((resolve, reject) => {
    const c = net.connect(Number(port1Str), host1, () => c.write("HELLO_H2"));
    c.once("data", (d) => {
      c.destroy();
      resolve(d.toString("utf8"));
    });
    c.once("error", reject);
  });
  assert.equal(reply1, "EDGE:HELLO_H2");
  assert.equal(httpProxy.seenConnects[0].authority, "region1.v2.argotunnel.com:7844");
  assert.match(httpProxy.seenConnects[0].auth, /^Basic /);

  await relayHttp.close();
  assert.equal(relayHttp.isClosed(), true);
  assert.equal(relayHttp.getActiveSocketCount(), 0);

  // 2. SOCKS5 relay (with RFC1929 user/pass auth and ATYP=0x03 remote DNS)
  const socksProxy = await startMockSocks5Proxy(t, {
    requireAuth: { user: "bob", pass: "pw123" },
    onTarget: () => ({ host: "127.0.0.1", port: echoPort }),
  });
  const relaySocks = await createCloudflareEdgeProxyRelay(
    {
      socksUrl: `socks5://bob:pw123@127.0.0.1:${socksProxy.port}`,
      primaryUrl: `socks5://bob:pw123@127.0.0.1:${socksProxy.port}`,
    },
    {
      targets: [{ host: "region2.v2.argotunnel.com", port: 7844 }],
    }
  );
  const [host2, port2Str] = relaySocks.edges[0].split(":");
  const reply2 = await new Promise((resolve, reject) => {
    const c = net.connect(Number(port2Str), host2, () => c.write("HELLO_SOCKS"));
    c.once("data", (d) => {
      c.destroy();
      resolve(d.toString("utf8"));
    });
    c.once("error", reject);
  });
  assert.equal(reply2, "EDGE:HELLO_SOCKS");
  assert.deepEqual(socksProxy.seenTargets, ["region2.v2.argotunnel.com:7844"]);

  await relaySocks.close();
  assert.equal(relaySocks.isClosed(), true);
});

test("RuntimeManager Cloudflare system-proxy fallback (control_plane -> edge_relay), preference memory, and 429 guard", async (t) => {
  const dir = await makeTempDir(t);
  let activeProxy = {
    httpUrl: "http://127.0.0.1:7880",
    httpsUrl: "http://127.0.0.1:7880",
    preferredHttpUrl: "http://127.0.0.1:7880",
    primaryUrl: "http://127.0.0.1:7880",
    source: "macos_scutil",
  };

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    cfAutoProbeTimeoutMs: 120,
    hasActiveTunInterface: () => false,
    detectSystemProxy: async () => activeProxy,
  });

  try {
    // 1. Direct fails on control-plane -> falls back to control_plane proxy and remembers it
    const attempts1 = [];
    manager.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts1.push({ protocol: opts.protocol, proxyMode: opts.proxyMode || "direct" });
      if ((opts.proxyMode || "direct") === "direct") {
        const err = new Error("申请 Cloudflare 临时隧道超时, 请检查网络或 DNS");
        err.cfTimeout = true;
        err.cfTunnelRegistered = false;
        throw err;
      }
      return "https://cp-proxy-ok.trycloudflare.com";
    };
    manager.verifyPublicEndpoint = async () => true;

    const origin1 = await manager.connectAndVerifyTunnel("cloudflare_quick", manager.generation, 15101, "sec");
    assert.equal(origin1, "https://cp-proxy-ok.trycloudflare.com");
    assert.deepEqual(
      attempts1.map((a) => `${a.proxyMode}:${a.protocol}`),
      ["direct:auto", "direct:http2", "control_plane:auto"]
    );
    const state1 = JSON.parse(await readFile(manager.tunnelStatePath, "utf8"));
    assert.equal(state1.preferredCloudflareProxyMode, "control_plane");
    assert.equal(state1.preferredCloudflareProxyUrl, "http://127.0.0.1:7880");

    // 2. Next reconnect uses remembered control_plane directly
    const attempts2 = [];
    manager.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts2.push({ protocol: opts.protocol, proxyMode: opts.proxyMode || "direct" });
      return "https://cp-remembered.trycloudflare.com";
    };
    const origin2 = await manager.connectAndVerifyTunnel("cloudflare_quick", manager.generation, 15102, "sec");
    assert.equal(origin2, "https://cp-remembered.trycloudflare.com");
    assert.deepEqual(attempts2, [{ protocol: "auto", proxyMode: "control_plane" }]);

    // 3. When control_plane also fails edge dial -> clears preference and escalates to edge_relay (--protocol http2)
    manager.clearCloudflareProxyMode();
    const attempts3 = [];
    manager.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts3.push({ protocol: opts.protocol, proxyMode: opts.proxyMode || "direct" });
      if ((opts.proxyMode || "direct") !== "edge_relay") {
        const err = new Error("Cloudflare 授权隧道注册超时");
        err.cfTimeout = true;
        err.cfQuicFailure = opts.protocol === "auto";
        err.cfTunnelRegistered = false;
        throw err;
      }
      return "https://edge-relay-ok.trycloudflare.com";
    };
    const origin3 = await manager.connectAndVerifyTunnel("cloudflare_quick", manager.generation, 15103, "sec");
    assert.equal(origin3, "https://edge-relay-ok.trycloudflare.com");
    assert.deepEqual(
      attempts3.map((a) => `${a.proxyMode}:${a.protocol}`),
      ["direct:auto", "direct:http2", "control_plane:auto", "edge_relay:http2"]
    );
    assert.equal(manager.getPreferredCloudflareProxyMode(activeProxy), "edge_relay");

    // 4. Changing proxy URL or turning off system proxy automatically invalidates remembered proxy mode
    assert.equal(
      manager.getPreferredCloudflareProxyMode({ primaryUrl: "http://127.0.0.1:9999" }),
      "direct"
    );
    assert.equal(manager.getPreferredCloudflareProxyMode(null), "direct");

    // 5. 429 rate-limit must NOT trigger proxy fallback retries
    const attempts429 = [];
    manager.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts429.push({ protocol: opts.protocol, proxyMode: opts.proxyMode || "direct" });
      throw new Error("CF 临时隧道限流 (429), 请稍后重试或切换出口 IP");
    };
    await assert.rejects(
      () => manager.connectAndVerifyTunnel("cloudflare_quick", manager.generation, 15104, "sec"),
      /429/
    );
    assert.deepEqual(attempts429, [{ protocol: "auto", proxyMode: "direct" }]);

    // 6. When child exits or killTunnelOnly runs, attached _cfEdgeRelay is closed cleanly
    let relayClosed = false;
    const fakeChild = new EventEmitter();
    fakeChild.pid = null;
    fakeChild.exitCode = 0;
    fakeChild.signalCode = null;
    fakeChild._cfEdgeRelay = {
      close: async () => {
        relayClosed = true;
      },
    };
    manager._registerTunnelChild(fakeChild);
    await manager.killTunnelOnly();
    assert.equal(relayClosed, true);
  } finally {
    await manager.dispose();
  }
});

test("CLI startTunnel cloudflare_quick falls back to system proxy edge_relay and closes relay on stop", async (t) => {
  const dir = await makeTempDir(t);
  const calls = [];
  let relayClosed = false;

  const makeMockChild = (behavior) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      queueMicrotask(() => child.emit("exit", 0));
    };
    setTimeout(() => {
      if (behavior === "fail") {
        child.stderr.emit("data", Buffer.from("ERR dial tcp 198.41.192.107:7844: i/o timeout\n"));
        child.emit("exit", 1);
      } else {
        child.stderr.emit("data", Buffer.from("INF https://cli-relay-pass.trycloudflare.com\n"));
      }
    }, 10);
    return child;
  };

  const res = await startTunnel(
    {
      tunnel: "cloudflare_quick",
      cloudflaredBin: "/fake/cloudflared",
      cfTimeoutMs: 1000,
      detectSystemProxy: async () => ({
        httpUrl: "http://127.0.0.1:7880",
        httpsUrl: "http://127.0.0.1:7880",
        preferredHttpUrl: "http://127.0.0.1:7880",
        primaryUrl: "http://127.0.0.1:7880",
      }),
      createEdgeRelay: async () => ({
        edges: ["127.0.0.1:54321", "127.0.0.1:54322"],
        close: async () => {
          relayClosed = true;
        },
      }),
      spawnFn: (_bin, args, opts) => {
        const hasEdge = args.includes("--edge");
        calls.push({
          args,
          hasProxyEnv: Boolean(opts?.env?.HTTPS_PROXY),
          hasEdge,
        });
        return makeMockChild(hasEdge ? "ok" : "fail");
      },
    },
    18080,
    dir
  );

  assert.equal(res.origin, "https://cli-relay-pass.trycloudflare.com");
  assert.equal(calls.length, 4);
  assert.equal(calls[0].hasProxyEnv, false);
  assert.equal(calls[1].hasProxyEnv, false);
  assert.equal(calls[2].hasProxyEnv, true);
  assert.equal(calls[2].hasEdge, false);
  assert.equal(calls[3].hasProxyEnv, true);
  assert.equal(calls[3].hasEdge, true);
  assert.ok(calls[3].args.includes("127.0.0.1:54321"));

  res.stop();
  assert.equal(relayClosed, true);
});

test("cloudflare_auth treats Go nil-slice JSON null from tunnel list as empty array and proceeds to create", async (t) => {
  const dir = await makeTempDir(t);
  const cfDir = await makeTempDir(t);
  const fakeTunnelId = "22222222-3333-4444-5555-666666666666";
  const logPath = path.join(dir, "cf-null-list-cmds.log");
  const preloadPath = path.join(dir, "fake-cloudflared-null-preload.cjs");
  const { writeFile } = await import("node:fs/promises");

  await writeFile(
    preloadPath,
    `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
if (path.basename(process.argv[1] || "") === "tunnel") {
  const args = process.argv.slice(1);
  Module.runMain = () => {
    const logFile = ${JSON.stringify(logPath)};
    const cfDir = ${JSON.stringify(cfDir)};
    const tunnelId = ${JSON.stringify(fakeTunnelId)};
    fs.appendFileSync(logFile, JSON.stringify({ args, httpsProxy: process.env.HTTPS_PROXY || "" }) + "\\n");
    if (args.includes("list")) {
      process.stdout.write("null\\n");
      process.exit(0);
    }
    if (args.includes("create")) {
      fs.writeFileSync(
        path.join(cfDir, tunnelId + ".json"),
        JSON.stringify({ AccountTag: "acc", TunnelID: tunnelId, TunnelSecret: "c2VjcmV0" }),
        "utf8"
      );
      process.stdout.write("Created tunnel mcp-local-control with id " + tunnelId + "\\n");
      process.exit(0);
    }
    if (args.includes("route")) {
      process.stdout.write("Added CNAME\\n");
      process.exit(0);
    }
    if (args.includes("run")) {
      process.stderr.write("INF Registered tunnel connection connIndex=0\\n");
      setInterval(() => {}, 10000);
      return;
    }
  };
}
`,
    "utf8"
  );

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
  process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    hasActiveTunInterface: () => false,
    detectSystemProxy: async () => ({
      httpUrl: "http://127.0.0.1:7880",
      httpsUrl: "http://127.0.0.1:7880",
      preferredHttpUrl: "http://127.0.0.1:7880",
      primaryUrl: "http://127.0.0.1:7880",
      source: "macos_scutil",
    }),
  });
  manager.cfConfigDir = cfDir;
  manager.hasCloudflareCert = () => true;
  manager.resolveCloudflaredBinary = () => process.execPath;
  manager.settings.cfAuthHostname = "mcp-fresh.example.com";
  manager.settings.cfAuthTunnelName = "mcp-local-control";
  manager.verifyPublicEndpoint = async () => true;

  try {
    const origin = await manager.connectAndVerifyTunnel("cloudflare_auth", manager.generation, 15210, "sec");
    assert.equal(origin, "https://mcp-fresh.example.com");
    const entries = (await readFile(logPath, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      entries.map((e) => e.args[1] === "--config" ? "run" : e.args[1]),
      ["list", "create", "route", "run"]
    );
    assert.ok(entries.every((e) => e.httpsProxy === "http://127.0.0.1:7880"));
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    await manager.dispose();
  }
});

test("RuntimeManager Tailscale Funnel FakeIP detector and DoH public IPv4 fallback filter out 198.18.0.0/15", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-mcp-ts-doh-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const manager = new RuntimeManager(root, { dataDir: dir });
  t.after(async () => {
    await manager.dispose();
  });

  assert.equal(manager.isFakeIpAddress("198.18.2.178"), true);
  assert.equal(manager.isFakeIpAddress("198.19.255.1"), true);
  assert.equal(manager.isFakeIpAddress("208.111.34.11"), false);
  assert.equal(manager.isFakeIpAddress("127.0.0.1"), false);

  const seenUrls = [];
  const ips = await manager.resolvePublicIpv4ViaDoH("node.tailae5ff7.ts.net", {
    fetchFn: async (url) => {
      seenUrls.push(String(url));
      if (String(url).includes("cloudflare-dns.com")) {
        return new Response(
          JSON.stringify({ Answer: [{ type: 1, data: "198.18.2.178" }] }),
          { status: 200, headers: { "content-type": "application/dns-json" } }
        );
      }
      return new Response(
        JSON.stringify({
          Answer: [
            { type: 1, data: "198.18.9.9" },
            { type: 1, data: "208.111.34.11" },
            { type: 1, data: "208.111.35.209" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/dns-json" } }
      );
    },
  });
  assert.equal(seenUrls.length, 2);
  assert.deepEqual(ips, ["208.111.34.11", "208.111.35.209"]);
});
