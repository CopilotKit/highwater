/**
 * The dashboard follows the system's light or dark setting: the page says it supports both (meta and :root
 * color-scheme), so the browser picks the scheme before first paint, and a prefers-color-scheme: dark block swaps the
 * color tokens. Every color in the styles comes from a token, so nothing stays light in dark mode.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { html } from "../src/dashboard/html.ts";
import { pageV2 } from "../src/dashboard/v2/html.ts";

const page = (admin: boolean) =>
  pageV2({ title: "Overview", nav: "overview", email: "a@example.com", admin, timeZone: "America/Los_Angeles", now: new Date("2026-12-12T20:00:00Z"), body: html`<p>body</p>` });

const styleOf = (doc: string) => doc.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";

describe("dark mode follows the system setting", () => {
  it("DM1: the page declares light and dark, before the styles, so the right scheme paints first", () => {
    const doc = page(false);
    const meta = doc.indexOf('<meta name="color-scheme" content="light dark">');
    assert.ok(meta > 0, "color-scheme meta");
    assert.ok(meta < doc.indexOf("<style>"), "meta comes before the styles");
    assert.match(styleOf(doc), /:root\s*\{\s*color-scheme:\s*light dark;/);
  });

  it("DM2: a prefers-color-scheme: dark block redefines the color tokens", () => {
    const css = styleOf(page(false));
    const dark = css.match(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/)?.[1];
    assert.ok(dark, "dark block on :root");
    for (const token of ["--plane", "--surface", "--ink", "--ink2", "--grid", "--axis", "--border", "--link", "--tip-shadow", "--chip", "--seg-on"]) {
      assert.match(dark, new RegExp(`${token}:`), `${token} redefined for dark`);
    }
  });

  it("DM3: no literal color is left outside the token blocks (page and admin styles)", () => {
    const css = styleOf(page(true));
    // Drop the token blocks (light :root, and the dark block with its tokens and shade swaps); the rest uses var(--…) only.
    const rest = css.replace(/@media \(prefers-color-scheme: dark\) \{[\s\S]*?\n\}\n/, "").replace(/:root \{[^}]*\}/, "");
    assert.ok(!rest.includes("prefers-color-scheme"), "dark block stripped whole");
    const literals = rest.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) ?? [];
    assert.deepEqual(literals, [], `literal colors outside tokens: ${literals.join(", ")}`);
  });

  it("DM4: chart strokes, sparkline rings and gridlines use tokens, not fixed light colors", async () => {
    const { stackedChart, columnChart, spark } = await import("../src/dashboard/v2/html.ts");
    const svg = `${stackedChart({ keys: [{ name: "A", color: "#257de0" }], days: [{ day: "2026-12-01", values: [10] }, { day: "2026-12-02", values: [20] }], dividers: true }, "x").value}${columnChart([{ day: "2026-11-30", value: 5, flagged: false }, { day: "2026-12-01", value: 9, flagged: true }], { label: "y", dividers: true, threshold: { value: 6, note: "n" } }).value}${spark([1, 2, 3]).value}`;
    for (const fixed of ['stroke="#c2c2c2"', 'stroke="#e7e7e7"', 'stroke="#c9c9c9"', 'stroke="#fff"', 'stroke="#b5b5b5"']) {
      assert.ok(!svg.includes(fixed), `no ${fixed}`);
    }
    // Lines carry classes the styles color from tokens.
    for (const cls of ["gl", "ax", "md", "sl", "sd"]) assert.match(svg, new RegExp(`class="${cls}"`), `class ${cls}`);
    const css = styleOf(page(false));
    for (const [cls, token] of [["gl", "grid"], ["ax", "axis"], ["md", "divider"], ["sl", "other"], ["sd", "surface"]]) {
      assert.match(css, new RegExp(`\\.${cls} \\{ stroke:var\\(--${token}\\); \\}`), `.${cls} uses --${token}`);
    }
  });

  it("DM5: service colors under 3:1 on the dark surface take a lighter shade there, in charts and swatches", async () => {
    const { DARK_SHADES, legend } = await import("../src/dashboard/v2/html.ts");
    const css = styleOf(page(false));
    const lum = (h: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const surface = css.match(/prefers-color-scheme: dark\) \{\s*:root \{[^}]*--surface:(#[0-9a-f]{6})/)?.[1];
    assert.ok(surface, "dark surface");
    const { SERVICE_COLORS, SERVICE_TAIL_COLORS, COLORS } = await import("../src/dashboard/v2/html.ts");
    for (const c of [...SERVICE_COLORS, ...SERVICE_TAIL_COLORS, ...Object.values(COLORS)]) {
      const shown = DARK_SHADES[c] ?? c;
      assert.ok(ratio(shown, surface) >= 3, `${c} (shown ${shown}) is ${ratio(shown, surface).toFixed(2)}:1 on ${surface}`);
      if (DARK_SHADES[c]) {
        assert.ok(css.includes(`[fill="${c}"] { fill:${shown}; }`), `${c} swapped in charts`);
        assert.ok(css.includes(`[data-c="${c}"], .legend i[style^="background:${c}"] { background:${shown} !important; }`), `${c} swapped in swatches`);
      }
    }
    assert.match(legend([{ name: "x", color: "#1f3f8f" }]).value, /<i style="background:#1f3f8f"/);
  });
});
