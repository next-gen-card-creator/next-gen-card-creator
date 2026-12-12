// Builds the Claude Desktop extension: bundles mcp/server.ts and what it uses into one file, and
// packs it with its manifest as addon/claude/next-gen-card-creator.mcpb (a zip, manifest.json at
// its root; format: github.com/modelcontextprotocol/mcpb MANIFEST.md, version 0.3). The add-on
// ships the file, and its "Install the extension" button opens it with Claude Desktop.
// scripts/build-addon.mjs runs this first.
//
// Claude Desktop runs Node extensions with its own Node, so the bundle carries no native modules:
// slide pictures are shrunk with mupdf (WebAssembly; its .wasm sits next to the bundle). The
// server never reads the Anki collection or the website's stores, so those modules are swapped
// for stubs (they need node:sqlite and Vercel Blob).

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import JSZip from "jszip";

const root = path.resolve(import.meta.dirname, "..");
const work = path.join(root, ".build-mcpb");
const outDir = path.join(root, "addon", "claude");
const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

/** Modules (without extension) the server never uses for real → what stands in for them. */
const STUBS = new Map([
  [path.join(root, "lib", "collection"), "export const collection = { styleExamples: () => ({ mine: [], ish: [] }) }; export const hasCollection = () => false;"],
  [path.join(root, "lib", "store-default"), 'export function defaultStore() { throw new Error("The extension sets its own store"); }'],
]);

const stubs = {
  name: "stubs",
  setup(b) {
    b.onResolve({ filter: /^\.{1,2}\// }, (args) => {
      const target = path.resolve(path.dirname(args.importer), args.path).replace(/\.tsx?$/, "");
      return STUBS.has(target) ? { path: target, namespace: "stub" } : undefined;
    });
    b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: STUBS.get(args.path), loader: "js" }));
  },
};

rmSync(work, { recursive: true, force: true });
mkdirSync(path.join(work, "server"), { recursive: true });

await build({
  entryPoints: [path.join(root, "mcp", "server.ts")],
  outfile: path.join(work, "server", "index.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  plugins: [stubs],
  // Some dependencies still call require(); an ES module has none of its own.
  banner: { js: 'import { createRequire as __ngccRequire } from "node:module"; const require = __ngccRequire(import.meta.url);' },
  minify: !process.argv.includes("--debug"),
  legalComments: "none",
  logLevel: "warning",
});
cpSync(path.join(root, "node_modules", "mupdf", "dist", "mupdf-wasm.wasm"), path.join(work, "server", "mupdf-wasm.wasm"));

const manifest = {
  manifest_version: "0.3",
  name: "next-gen-card-creator",
  display_name: "Next-gen Card Creator",
  version,
  description: "Write Anki cards for a lecture you opened in the Next-gen Card Creator Anki add-on.",
  long_description:
    "Lets Claude write Anki cloze cards for lecture slides you picked in the Next-gen Card Creator add-on for Anki, following the add-on's card rules, and answer the Define and Explain questions you ask on the cards. The cards go back to the add-on, where you check them before adding them to Anki. Needs the add-on, with Anki open.",
  author: { name: "the Next-gen Card Creator developers", url: "https://github.com/next-gen-card-creator" },
  homepage: "https://github.com/next-gen-card-creator/next-gen-card-creator",
  repository: { type: "git", url: "https://github.com/next-gen-card-creator/next-gen-card-creator" },
  license: "AGPL-3.0-or-later",
  server: {
    type: "node",
    entry_point: "server/index.mjs",
    mcp_config: { command: "node", args: ["${__dirname}/server/index.mjs"], env: {} },
  },
  tools: [
    {
      name: "next_step",
      description: "Takes the cards for the slides just shown and gives the next slides, or lists and takes answers to the student's Define and Explain questions.",
    },
  ],
  compatibility: { platforms: ["win32", "darwin", "linux"], runtimes: { node: ">=20.0.0" } },
  keywords: ["anki", "flashcards", "cloze", "lecture", "study"],
};

const zip = new JSZip();
zip.file("manifest.json", JSON.stringify(manifest, null, 2));
zip.file("server/index.mjs", readFileSync(path.join(work, "server", "index.mjs")));
zip.file("server/mupdf-wasm.wasm", readFileSync(path.join(work, "server", "mupdf-wasm.wasm")));
zip.file("LICENSE", readFileSync(path.join(root, "LICENSE")));
zip.file("NOTICE", readFileSync(path.join(root, "NOTICE")));
mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, "next-gen-card-creator.mcpb");
writeFileSync(out, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
console.log(`Built ${path.relative(root, out)} (the unpacked server is in ${path.relative(root, work)} for trying out)`);
