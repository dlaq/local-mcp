import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";

const require = createRequire(import.meta.url);
const MAX_TRANSCODE_PIXELS = 48_000_000;

let codecsPromise = null;

async function loadCodecs() {
  if (!codecsPromise) {
    codecsPromise = (async () => {
      const [pngMod, jpegMod, resizeMod, webpMod, { simd }] = await Promise.all([
        import("@jsquash/png/decode.js"),
        import("@jsquash/jpeg/decode.js"),
        import("@jsquash/resize"),
        import("@jsquash/webp/encode.js"),
        import("wasm-feature-detect"),
      ]);

      const useSimd = await simd().catch(() => false);
      const pngWasmPath = require.resolve("@jsquash/png/codec/pkg/squoosh_png_bg.wasm");
      const jpegWasmPath = require.resolve("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm");
      const resizeWasmPath = require.resolve("@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm");
      const webpWasmPath = require.resolve(
        useSimd
          ? "@jsquash/webp/codec/enc/webp_enc_simd.wasm"
          : "@jsquash/webp/codec/enc/webp_enc.wasm"
      );

      const [pngBytes, jpegBytes, resizeBytes, webpBytes] = await Promise.all([
        readFile(pngWasmPath),
        readFile(jpegWasmPath),
        readFile(resizeWasmPath),
        readFile(webpWasmPath),
      ]);

      const [pngWasm, jpegWasm, resizeWasm, webpWasm] = await Promise.all([
        WebAssembly.compile(pngBytes),
        WebAssembly.compile(jpegBytes),
        WebAssembly.compile(resizeBytes),
        WebAssembly.compile(webpBytes),
      ]);

      await Promise.all([
        pngMod.init(pngWasm),
        jpegMod.init(jpegWasm),
        resizeMod.initResize(resizeWasm),
        webpMod.init(webpWasm),
      ]);

      return {
        decodePng: pngMod.default,
        decodeJpeg: jpegMod.default,
        resizeImage: resizeMod.default,
        encodeWebp: webpMod.default,
      };
    })().catch((err) => {
      codecsPromise = null;
      throw err;
    });
  }
  return codecsPromise;
}

let queueTail = Promise.resolve();

function enqueue(fn) {
  const run = queueTail.then(fn, fn);
  queueTail = run.then(
    () => {},
    () => {}
  );
  return run;
}

if (parentPort) {
  parentPort.on("message", (msg) => {
    const id = msg?.id;
    enqueue(async () => {
      try {
        const codecs = await loadCodecs();
        const bytes = msg?.bytes;
        const format = msg?.format === "jpeg" ? "jpeg" : "png";
        const maxWidth = Number(msg?.maxWidth) || 1600;
        const quality = Number(msg?.quality) || 82;

        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        const decoded =
          format === "png"
            ? await codecs.decodePng(arrayBuf)
            : await codecs.decodeJpeg(arrayBuf, { preserveOrientation: true });

        if (!decoded || !decoded.width || !decoded.height || !decoded.data?.length) {
          throw new Error("Decoded image data is empty");
        }
        if (decoded.width * decoded.height > MAX_TRANSCODE_PIXELS) {
          throw new Error(`Decoded pixel count exceeds limit (${decoded.width}x${decoded.height})`);
        }

        const origWidth = decoded.width;
        const origHeight = decoded.height;
        const longEdge = Math.max(origWidth, origHeight);
        let working = decoded;
        let outWidth = origWidth;
        let outHeight = origHeight;

        if (longEdge > maxWidth) {
          const scale = maxWidth / longEdge;
          outWidth = Math.max(1, Math.round(origWidth * scale));
          outHeight = Math.max(1, Math.round(origHeight * scale));
          working = await codecs.resizeImage(decoded, {
            width: outWidth,
            height: outHeight,
            method: "triangle",
            premultiply: false,
            linearRGB: false,
          });
        }

        const encoded = await codecs.encodeWebp(working, {
          quality,
          method: 2,
          alpha_compression: 1,
          alpha_filtering: 1,
          alpha_quality: 100,
        });
        const outBytes = new Uint8Array(encoded);
        parentPort.postMessage(
          {
            id,
            ok: true,
            bytes: outBytes,
            width: outWidth,
            height: outHeight,
            originalWidth: origWidth,
            originalHeight: origHeight,
            originalType: format === "png" ? "image/png" : "image/jpeg",
          },
          [outBytes.buffer]
        );
      } catch (err) {
        parentPort.postMessage({
          id,
          ok: false,
          error: err?.message || String(err),
        });
      }
    });
  });
}
