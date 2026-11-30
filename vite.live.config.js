import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import { rixSourcePlugin } from "./vite.shared.js";

export default defineConfig({
  plugins: [rixSourcePlugin()],
  publicDir: false,
  esbuild: {
    keepNames: true,
  },
  resolve: {
    dedupe: [
      "@codemirror/language",
      "@lezer/common",
      "@lezer/highlight",
      "@lezer/lr",
      "@ratmath/core",
    ],
    alias: {
      "node:fs": fileURLToPath(new URL("./docshell/src/browser/node-only.js", import.meta.url)),
      "node:module": fileURLToPath(new URL("./docshell/src/browser/node-only.js", import.meta.url)),
      "node:path": fileURLToPath(new URL("./docshell/src/browser/node-only.js", import.meta.url)),
    },
  },
  build: {
    outDir: "public/rix-live",
    emptyOutDir: false,
    minify: "esbuild",
    lib: {
      entry: "webview/source/live-runtime.js",
      formats: ["es"],
      fileName: () => "rix-live.js",
    },
  },
});
