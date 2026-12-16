export function parseNodeMajor(version = process.versions?.node) {
  const major = Number.parseInt(String(version || "").replace(/^v/i, "").split(".")[0], 10);
  return Number.isFinite(major) ? major : 0;
}

export function formatNodeUpgradeMessage(version = process.versions?.node, minMajor = 24) {
  const clean = String(version || "unknown").replace(/^v/i, "");
  return [
    `[LocalMCP] Node.js >= ${minMajor}.0.0 is required (detected v${clean}).`,
    `Please upgrade Node.js to v${minMajor}+ (https://nodejs.org) for CLI / standalone server usage, or use the Desktop installer (Electron 45.6 / Node 24.23 bundled, no separate Node install required).`,
    `[LocalMCP] 需要 Node.js >= ${minMajor}.0.0（当前检测到 v${clean}）。请升级系统 Node.js 至 v${minMajor}+（https://nodejs.org），或直接下载桌面安装包（已内置 Electron 45.6 / Node 24.23，无需单独安装 Node）。`,
  ].join("\n");
}

export function assertSupportedNodeVersion({
  nodeVersion = process.versions?.node,
  minMajor = 24,
  writeError = (msg) => process.stderr.write(`${msg}\n`),
  exit = (code) => process.exit(code),
} = {}) {
  if (parseNodeMajor(nodeVersion) < minMajor) {
    writeError(formatNodeUpgradeMessage(nodeVersion, minMajor));
    exit(1);
    return false;
  }
  return true;
}

assertSupportedNodeVersion();
