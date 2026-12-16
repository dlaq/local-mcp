"use strict";

const fs = require("node:fs");
const path = require("node:path");

function createCanvas(width, height, bgRgb) {
  const buf = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    buf[i * 3] = bgRgb[0];
    buf[i * 3 + 1] = bgRgb[1];
    buf[i * 3 + 2] = bgRgb[2];
  }
  return { width, height, buf };
}

function setPixel(canvas, x, y, rgb, alpha = 1) {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= canvas.width || iy < 0 || iy >= canvas.height) return;
  const idx = (iy * canvas.width + ix) * 3;
  if (alpha >= 1) {
    canvas.buf[idx] = rgb[0];
    canvas.buf[idx + 1] = rgb[1];
    canvas.buf[idx + 2] = rgb[2];
    return;
  }
  const inv = 1 - alpha;
  canvas.buf[idx] = Math.round(canvas.buf[idx] * inv + rgb[0] * alpha);
  canvas.buf[idx + 1] = Math.round(canvas.buf[idx + 1] * inv + rgb[1] * alpha);
  canvas.buf[idx + 2] = Math.round(canvas.buf[idx + 2] * inv + rgb[2] * alpha);
}

function fillRect(canvas, x, y, w, h, rgb, alpha = 1) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(canvas.width, Math.ceil(x + w));
  const y1 = Math.min(canvas.height, Math.ceil(y + h));
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      setPixel(canvas, px, py, rgb, alpha);
    }
  }
}

function strokeRect(canvas, x, y, w, h, rgb, thickness = 1, alpha = 1) {
  fillRect(canvas, x, y, w, thickness, rgb, alpha);
  fillRect(canvas, x, y + h - thickness, w, thickness, rgb, alpha);
  fillRect(canvas, x, y, thickness, h, rgb, alpha);
  fillRect(canvas, x + w - thickness, y, thickness, h, rgb, alpha);
}

function drawDiagonalHatch(canvas, x, y, w, h, step, rgb, alpha) {
  for (let py = y; py < y + h; py += 1) {
    for (let px = x; px < x + w; px += 1) {
      if (((px + py) % step) === 0) {
        setPixel(canvas, px, py, rgb, alpha);
      }
    }
  }
}

function drawLogoMark(canvas, ox, oy, size) {
  const gold = [223, 176, 83];
  const dark = [22, 19, 13];
  const pad = Math.max(2, Math.round(size * 0.14));
  const corner = Math.max(2, Math.round(size * 0.1));

  fillRect(canvas, ox, oy, size, size, gold, 1);
  // Subtle corner notch (precision industrial chamfer)
  fillRect(canvas, ox + size - corner, oy, corner, corner, dark, 0.35);

  const inner = size - pad * 2;
  const stroke = Math.max(2, Math.round(size * 0.11));
  const ix = ox + pad;
  const iy = oy + pad;

  // Stylized geometric "L" + node dot representing LocalMCP bridge
  fillRect(canvas, ix, iy, stroke, inner, dark, 1);
  fillRect(canvas, ix, iy + inner - stroke, inner, stroke, dark, 1);
  const dot = Math.max(3, Math.round(size * 0.22));
  fillRect(canvas, ix + inner - dot, iy, dot, dot, dark, 1);
}

function encodeBmp24(canvas) {
  const { width, height, buf } = canvas;
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerSize = 14 + 40;
  const fileSize = headerSize + pixelBytes;
  const out = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER
  out.write("BM", 0, "ascii");
  out.writeUInt32LE(fileSize, 2);
  out.writeUInt32LE(headerSize, 10);

  // BITMAPINFOHEADER
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(0, 30);
  out.writeUInt32LE(pixelBytes, 34);
  out.writeInt32LE(3780, 38);
  out.writeInt32LE(3780, 42);

  for (let y = 0; y < height; y += 1) {
    const dstRow = headerSize + (height - 1 - y) * rowStride;
    for (let x = 0; x < width; x += 1) {
      const srcIdx = (y * width + x) * 3;
      const dstIdx = dstRow + x * 3;
      out[dstIdx] = buf[srcIdx + 2];
      out[dstIdx + 1] = buf[srcIdx + 1];
      out[dstIdx + 2] = buf[srcIdx];
    }
  }
  return out;
}

function buildDialogBmp() {
  // Standard WiX WixUIDialogBmp size: 493 x 312
  // Left visual rail: 0..164; Right text area: 164..493 (pure white for clean text contrast)
  const W = 493;
  const H = 312;
  const RAIL = 164;
  const c = createCanvas(W, H, [255, 255, 255]);

  const railBg = [26, 25, 23];
  const panelBg = [34, 32, 29];
  const gold = [223, 176, 83];
  const lineDim = [58, 55, 49];
  const lineFaint = [42, 40, 36];

  // Left industrial rail
  fillRect(c, 0, 0, RAIL, H, railBg, 1);

  // Subtle technical grid
  for (let gx = 20; gx < RAIL; gx += 20) {
    fillRect(c, gx, 0, 1, H, lineFaint, 0.7);
  }
  for (let gy = 20; gy < H; gy += 20) {
    fillRect(c, 0, gy, RAIL, 1, lineFaint, 0.7);
  }

  // Top warm-gold accent bar across left rail + hairline across right panel
  fillRect(c, 0, 0, RAIL, 3, gold, 1);
  fillRect(c, RAIL, 0, W - RAIL, 2, gold, 0.9);

  // Diagonal hatch band near top of rail
  drawDiagonalHatch(c, 0, 3, RAIL, 26, 6, gold, 0.12);
  fillRect(c, 0, 29, RAIL, 1, lineDim, 1);

  // Center emblem card
  fillRect(c, 28, 62, 108, 108, panelBg, 1);
  strokeRect(c, 28, 62, 108, 108, lineDim, 1, 1);
  // Corner ticks on emblem card
  fillRect(c, 28, 62, 12, 2, gold, 1);
  fillRect(c, 28, 62, 2, 12, gold, 1);
  fillRect(c, 124, 168, 12, 2, gold, 1);
  fillRect(c, 134, 158, 2, 12, gold, 1);

  drawLogoMark(c, 54, 88, 56);

  // Minimal technical indicator bars below emblem
  fillRect(c, 28, 190, 42, 3, gold, 1);
  fillRect(c, 74, 190, 62, 3, lineDim, 1);
  fillRect(c, 28, 202, 108, 1, lineDim, 0.8);

  // Vernier ruler ticks near bottom
  for (let tx = 16; tx <= RAIL - 16; tx += 8) {
    const major = ((tx - 16) % 32) === 0;
    fillRect(c, tx, H - (major ? 26 : 20), 1, major ? 12 : 6, major ? gold : lineDim, major ? 0.85 : 0.9);
  }
  fillRect(c, 16, H - 14, RAIL - 32, 1, lineDim, 1);

  // Crisp vertical divider between dark rail and white content pane
  fillRect(c, RAIL - 1, 0, 1, H, gold, 0.45);
  fillRect(c, RAIL, 0, 1, H, [230, 226, 218], 1);

  return encodeBmp24(c);
}

function buildBannerBmp() {
  // Standard WiX WixUIBannerBmp size: 493 x 58
  // Text sits on the left (x: 15..410), so keep left clean light warm paper and place emblem on right
  const W = 493;
  const H = 58;
  const c = createCanvas(W, H, [250, 249, 246]);

  const gold = [223, 176, 83];
  const border = [226, 222, 214];
  const hatch = [212, 207, 196];

  // Top gold accent bar
  fillRect(c, 0, 0, W, 2, gold, 1);

  // Subtle right-side hatch zone behind badge
  drawDiagonalHatch(c, W - 82, 2, 82, H - 3, 6, hatch, 0.35);
  fillRect(c, W - 82, 2, 1, H - 3, border, 0.7);

  // Badge on right
  drawLogoMark(c, W - 56, 13, 32);

  // Bottom separator
  fillRect(c, 0, H - 1, W, 1, border, 1);

  return encodeBmp24(c);
}

function ensureMsiAssets(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const dialogBmpPath = path.join(outDir, "msi-dialog.bmp");
  const bannerBmpPath = path.join(outDir, "msi-banner.bmp");
  fs.writeFileSync(dialogBmpPath, buildDialogBmp());
  fs.writeFileSync(bannerBmpPath, buildBannerBmp());
  return { dialogBmpPath, bannerBmpPath };
}

module.exports = {
  buildBannerBmp,
  buildDialogBmp,
  ensureMsiAssets,
};

if (require.main === module) {
  const outDir = path.join(__dirname, "..", ".generated");
  const res = ensureMsiAssets(outDir);
  console.log("[msi-assets] Generated:", res);
}
