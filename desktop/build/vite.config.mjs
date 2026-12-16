import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const rendererSrcDir = path.join(rootDir, "desktop", "renderer-src");

export default defineConfig({
  root: rendererSrcDir,
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": rendererSrcDir,
    },
  },
  build: {
    outDir: path.join(rootDir, "desktop", "renderer-dist"),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, "/");
          if (!norm.includes("/node_modules/")) return undefined;
          if (norm.includes("/lucide-react/")) return "vendor-icons";
          if (
            norm.includes("/react/") ||
            norm.includes("/react-dom/") ||
            norm.includes("/scheduler/") ||
            norm.includes("/radix-ui/") ||
            norm.includes("/@radix-ui/")
          ) {
            return "vendor-ui";
          }
          return undefined;
        },
      },
    },
  },
});
