// Bundle the CLI into one ES module file, dist/highwater.mjs (plus dist/schema-check.mjs), with migrations beside it
// and the digest chart's renderer, fonts and their licenses in dist/chart.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

rmSync("dist", { recursive: true, force: true });
// The CLI, and the read-only schema gate that services which must not migrate (web) run before deploy.
await build({
  entryPoints: { highwater: "src/cli.ts", "schema-check": "scripts/schema-check.ts" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  // pg's native binding is optional and not used.
  external: ["pg-native"],
  // The shebang makes dist/highwater.mjs runnable as the npm bin. Some dependencies call require(); give the ES
  // module bundle one.
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "warning",
});
cpSync("migrations", "dist/migrations", { recursive: true });
cpSync("config/highwater.example.yaml", "dist/highwater.example.yaml");
// The digest chart's renderer and fonts (src/outputs/chart.ts chartAssets): files, since the bundle cannot hold them.
// resvg-wasm is MPL-2.0 and ships without its license file, so the license comes from scripts/licenses, with a notice
// saying where its source is. Inter is OFL-1.1.
mkdirSync("dist/chart");
cpSync("node_modules/@resvg/resvg-wasm/index_bg.wasm", "dist/chart/resvg.wasm");
cpSync("scripts/licenses/resvg-wasm-MPL-2.0.txt", "dist/chart/resvg-LICENSE.txt");
cpSync("node_modules/@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf", "dist/chart/Inter-Regular.ttf");
cpSync("node_modules/@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf", "dist/chart/Inter-SemiBold.ttf");
cpSync("node_modules/@expo-google-fonts/inter/LICENSE_FONT", "dist/chart/Inter-LICENSE.txt");
const resvg = JSON.parse(readFileSync("node_modules/@resvg/resvg-wasm/package.json", "utf8"));
writeFileSync(
  "dist/chart/NOTICE.txt",
  [
    `resvg.wasm is the WebAssembly build of @resvg/resvg-wasm ${resvg.version} (${resvg.license}), unmodified.`,
    "Its license is resvg-LICENSE.txt. Its source code: https://github.com/yisibl/resvg-js (the npm package @resvg/resvg-wasm).",
    "Inter-Regular.ttf and Inter-SemiBold.ttf are the Inter typeface (SIL Open Font License 1.1, Inter-LICENSE.txt), unmodified.",
    "",
  ].join("\n"),
);
// The files the bundle will look for (chartAssets, resolved as dist/highwater.mjs resolves them) must all be there.
const { chartAssets } = await import("../src/outputs/chart.ts");
const assets = chartAssets(pathToFileURL(resolve("dist/highwater.mjs")).href);
for (const f of [assets.wasm, ...assets.fonts, resolve("dist/chart/resvg-LICENSE.txt"), resolve("dist/chart/Inter-LICENSE.txt")]) {
  if (!f.startsWith(resolve("dist/chart")) || !existsSync(f) || statSync(f).size === 0) throw new Error(`build: ${f} is not in dist/chart, or is empty: the digest chart would not render from the bundle`);
}
console.log("built dist/highwater.mjs, dist/schema-check.mjs, dist/chart (renderer, fonts, licenses)");
