import "../src/core/require-node24.js";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const req = createRequire(import.meta.url);
const vitePath = req.resolve("vite", { paths: [root] });
const viteReq = createRequire(vitePath);
const { rolldown } = viteReq("rolldown");

const entryPoint = path.join(root, "src", "ui", "markdown-src", "index.js");
const outfile = path.join(root, "src", "ui", "public", "markdown-parser.js");

const bundle = await rolldown({
  input: entryPoint,
  platform: "neutral",
  resolve: {
    mainFields: ["module", "main"],
  },
});
const result = await bundle.write({
  file: outfile,
  format: "esm",
  minify: true,
  comments: { legal: false },
  banner: "// Generated from src/ui/markdown-src/ (mdast-util-from-markdown + micromark-extension-gfm + DSH extensions). Do not edit directly.",
});
const outBytes = Buffer.byteLength(result.output.find((item) => item.type === "chunk")?.code || "");
console.log(`Built ${path.relative(root, outfile)} (${(outBytes / 1024).toFixed(1)} KB)`);
