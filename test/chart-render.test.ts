import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { chartAssets, renderPng } from "../src/outputs/chart.ts";

/**
 * The digest chart's renderer, in a process of its own (this file): a renderer that failed to load once (a damaged
 * resvg.wasm, a font that could not be read) is loaded again by the next render, not failed for the rest of the process.
 */
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#2a7de1"/></svg>`;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

describe("digest chart renderer", () => {
  it("loads again after a failed load", async () => {
    const good = chartAssets();
    const dir = mkdtempSync(join(tmpdir(), "hw-chart-"));
    try {
      const broken = join(dir, "resvg.wasm");
      writeFileSync(broken, readFileSync(good.wasm).subarray(0, 1000));
      await assert.rejects(renderPng(SVG, { ...good, wasm: broken }));
      const missingFont = { ...good, fonts: [join(dir, "missing.ttf")] };
      await assert.rejects(renderPng(SVG, missingFont));
      const png = await renderPng(SVG, good);
      assert.deepEqual([...png.slice(0, 8)], PNG_SIGNATURE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
