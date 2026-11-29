import { readFile } from "node:fs/promises";

/** Load RiX plugin sources through Vite with the same text-module contract Bun uses. */
export function rixSourcePlugin() {
  return {
    name: "rix-source-text",
    enforce: "pre",
    async load(id) {
      if (!id.split("?", 1)[0].endsWith(".rix")) return null;
      return `export default ${JSON.stringify(await readFile(id.split("?", 1)[0], "utf8"))};`;
    },
  };
}

export function notebookManualChunks(id) {
  const path = id.replaceAll("\\", "/");
  if (path.includes("/node_modules/katex/")) return "katex";
  if (path.includes("/node_modules/@lezer/")) return "editor-parser";
  if (path.includes("/node_modules/@codemirror/state/") || path.includes("/node_modules/@codemirror/view/")) return "editor-core";
  if (path.includes("/node_modules/@codemirror/language/") || path.includes("/node_modules/@codemirror/lang-markdown/")) return "editor-features";
  if (path.includes("/node_modules/@codemirror/") || path.includes("/node_modules/codemirror/")) return "editor-features";
  if (path.includes("/node_modules/markdown-it/") || path.includes("/node_modules/linkify-it/") || path.includes("/node_modules/mdurl/") || path.includes("/node_modules/entities/")) return "markdown";
  if (path.includes("/node_modules/fflate/")) return "archive";
  if ((path.includes("/packages/core/") || /\/ratmath\/core\//.test(path) || path.includes("/core/src/"))) return "exact-core";
  if (path.includes("/rix/src/parser/")) return "rix-parser";
  if (path.includes("/rix/src/runtime/") || path.includes("/rix/src/eval/")) return "rix-runtime";
  return undefined;
}
