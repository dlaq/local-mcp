import "../src/core/require-node24.js";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const req = createRequire(import.meta.url);
const vitePath = req.resolve("vite", { paths: [root] });
const viteReq = createRequire(vitePath);
const esbuild = viteReq("esbuild");

const entryPoint = path.join(root, "src", "ui", "markdown-src", "index.js");
const outfile = path.join(root, "src", "ui", "public", "markdown-parser.js");

const result = await esbuild.build({
  entryPoints: [entryPoint],
  outfile,
  bundle: true,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  target: ["es2022"],
  minify: true,
  legalComments: "none",
  metafile: true,
  banner: {
    js: "// Generated from src/ui/markdown-src/ (mdast-util-from-markdown + micromark-extension-gfm + DSH extensions). Do not edit directly.",
  },
});

const outBytes = Object.values(result.metafile.outputs)[0]?.bytes || 0;
console.log(`Built ${path.relative(root, outfile)} (${(outBytes / 1024).toFixed(1)} KB)`);
