import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * scripts/build.mjs, run in a scratch tree (the repo's sources linked in, its own dist/): the bundle's chart assets
 * are all in dist/chart, with the licenses the image must carry for them (resvg-wasm is MPL-2.0, Inter is OFL).
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("build", () => {
  it("puts the chart renderer, its fonts and their licenses in dist/chart", () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-build-"));
    try {
      for (const p of ["node_modules", "src", "scripts", "migrations", "config", "package.json"]) symlinkSync(join(ROOT, p), join(dir, p));
      const r = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: dir, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /dist\/chart/);
      const chart = join(dir, "dist", "chart");
      for (const f of ["resvg.wasm", "Inter-Regular.ttf", "Inter-SemiBold.ttf", "Inter-LICENSE.txt", "resvg-LICENSE.txt", "NOTICE.txt"]) {
        assert.ok(existsSync(join(chart, f)) && statSync(join(chart, f)).size > 0, f);
      }
      assert.match(readFileSync(join(chart, "resvg-LICENSE.txt"), "utf8"), /^Mozilla Public License Version 2\.0/);
      const notice = readFileSync(join(chart, "NOTICE.txt"), "utf8");
      assert.match(notice, /@resvg\/resvg-wasm 2\.\d+\.\d+.*MPL-2\.0/);
      assert.match(notice, /https:\/\/github\.com\/yisibl\/resvg-js/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
