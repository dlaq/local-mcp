import { createHash } from "node:crypto";

export const ASSET_LINKS_PATH = "/.well-known/assetlinks.json";
export const ANDROID_APP_PACKAGE_NAME = "net.localmcp.mobile";
export const ANDROID_APP_SHA256_CERT_FINGERPRINTS = Object.freeze([
  "8B:34:BB:2F:1C:55:1E:86:0D:AA:E3:26:17:D3:12:4B:FC:4F:98:DE:8C:6A:B7:8A:AD:E3:6C:A5:CA:FD:78:58",
]);

export function buildAssetLinksPayload({
  packageName = ANDROID_APP_PACKAGE_NAME,
  fingerprints = ANDROID_APP_SHA256_CERT_FINGERPRINTS,
} = {}) {
  const cleanPackage = String(packageName || ANDROID_APP_PACKAGE_NAME).trim() || ANDROID_APP_PACKAGE_NAME;
  const cleanPrints = (Array.isArray(fingerprints) ? fingerprints : [])
    .map((fp) => String(fp || "").trim().toUpperCase())
    .filter(Boolean);
  return [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: cleanPackage,
        sha256_cert_fingerprints: cleanPrints.length > 0 ? cleanPrints : [...ANDROID_APP_SHA256_CERT_FINGERPRINTS],
      },
    },
  ];
}

const DEFAULT_ASSET_LINKS_BODY = Buffer.from(`${JSON.stringify(buildAssetLinksPayload(), null, 2)}\n`, "utf8");
const DEFAULT_ASSET_LINKS_ETAG = `"${createHash("sha256").update(DEFAULT_ASSET_LINKS_BODY).digest("hex").slice(0, 16)}"`;

export function handleAssetLinksRequest(req, res, url) {
  if ((req.method !== "GET" && req.method !== "HEAD") || url.pathname !== ASSET_LINKS_PATH) {
    return false;
  }
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(DEFAULT_ASSET_LINKS_BODY.length),
    etag: DEFAULT_ASSET_LINKS_ETAG,
    "cache-control": "public, max-age=3600",
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
  };
  if (String(req.headers["if-none-match"] || "").trim() === DEFAULT_ASSET_LINKS_ETAG) {
    res.writeHead(304, headers).end();
    return true;
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(DEFAULT_ASSET_LINKS_BODY);
  }
  return true;
}
