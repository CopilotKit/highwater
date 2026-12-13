// Bundle the CLI into one ES module file, dist/highwater.mjs (plus dist/schema-check.mjs), with migrations beside it.
import { build } from "esbuild";
import { cpSync, rmSync } from "node:fs";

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
  // Some dependencies call require(); give the ES module bundle one.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "warning",
});
cpSync("migrations", "dist/migrations", { recursive: true });
cpSync("config/highwater.example.yaml", "dist/highwater.example.yaml");
console.log("built dist/highwater.mjs, dist/schema-check.mjs");
