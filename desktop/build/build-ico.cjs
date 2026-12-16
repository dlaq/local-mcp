"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createAppIconPng } = require("../icon-gen.cjs");

function buildIcoFromPngs(pngBuffersWithSizes) {
  const count = pngBuffersWithSizes.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  const payloads = [];
  pngBuffersWithSizes.forEach(({ size, png }, index) => {
    const entryOffset = 6 + index * 16;
    header[entryOffset] = size >= 256 ? 0 : size;
    header[entryOffset + 1] = size >= 256 ? 0 : size;
    header[entryOffset + 2] = 0;
    header[entryOffset + 3] = 0;
    header.writeUInt16LE(1, entryOffset + 4);
    header.writeUInt16LE(32, entryOffset + 6);
    header.writeUInt32LE(png.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += png.length;
    payloads.push(png);
  });

  return Buffer.concat([header, ...payloads]);
}

function buildWindowsIcon() {
  const outDir = path.resolve(__dirname, "..", ".generated");
  fs.mkdirSync(outDir, { recursive: true });
  const sizes = [16, 32, 48, 256];
  const entries = sizes.map((size) => ({ size, png: createAppIconPng(size, null) }));
  const icoBuf = buildIcoFromPngs(entries);
  const icoPath = path.join(outDir, "localmcp.ico");
  fs.writeFileSync(icoPath, icoBuf);
  console.log(`Generated icon: ${icoPath} (${icoBuf.length} bytes)`);
  return icoPath;
}

if (require.main === module) {
  buildWindowsIcon();
}

module.exports = { buildWindowsIcon };
