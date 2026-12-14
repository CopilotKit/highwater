/**
 * The highwater mark: one geometry (site/brand/*.svg), in the dashboard's head and top bar, the site's head, and the
 * README. Light and dark come from prefers-color-scheme everywhere; the raster icons and og:images exist on disk.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { html } from "../src/dashboard/html.ts";
import { pageV2 } from "../src/dashboard/v2/html.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const page = () =>
  pageV2({ title: "Overview", nav: "overview", email: "a@example.com", admin: false, timeZone: "America/Los_Angeles", now: new Date("2026-12-12T20:00:00Z"), body: html`<p>body</p>` });
const pathsOf = (svg: string) => [...svg.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);
const attr = (tag: string, name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1];
/** The site's og:image URL (site/index.html), which the dashboard shares: the dashboard is behind a login. */
const siteOg = () => read("site/index.html").match(/<meta property="og:image" content="([^"]+)"/)?.[1] ?? "";

describe("brand: the mark and its light and dark versions", () => {
  it("BR1: the dashboard head has the day/night SVG favicon and the og:image and twitter:image tags", () => {
    const head = page().split("</head>")[0];
    const icon = head.match(/<link rel="icon" type="image\/svg\+xml" href="([^"]+)">/)?.[1];
    assert.ok(icon, "svg favicon link");
    const svg = decodeURIComponent(icon.replace(/^data:image\/svg\+xml,/, ""));
    assert.match(svg, /@media \(prefers-color-scheme:dark\)/);
    assert.deepEqual(pathsOf(svg), pathsOf(read("site/favicon.svg")), "the dashboard favicon is the site favicon");
    const og = siteOg();
    assert.match(og, /^https:\/\/highwater\.copilotkit\.dev\/og\.png(\?v=\d+)?$/);
    assert.ok(head.includes(`<meta property="og:image" content="${og}">`), "og:image is the site's");
    assert.ok(head.includes(`<meta name="twitter:image" content="${og}">`), "twitter:image is the site's");
    assert.match(head, /<meta name="twitter:card" content="summary_large_image">/);
  });

  it("BR2: the top bar logo is the lockup, colored by tokens that switch with the scheme", () => {
    const doc = page();
    const logo = doc.match(/<a class="brand" href="\/">(<svg[\s\S]*?<\/svg>)<\/a>/)?.[1];
    assert.ok(logo, "lockup svg in the brand link");
    assert.match(logo, /role="img" aria-label="highwater"/);
    assert.deepEqual(pathsOf(logo), pathsOf(read("site/brand/lockup-light.svg")), "same geometry as the lockup master");
    assert.ok(!/#[0-9a-f]{3,8}\b/i.test(logo), "no literal colors in the inline logo");
    const css = doc.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    const dark = css.match(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/)?.[1] ?? "";
    assert.match(css.split("@media")[0], /--brand:#a37800;/, "light brand color");
    assert.match(dark, /--brand:#ffd23f;/, "dark brand color");
  });

  it("BR3: the light brand color passes 3:1 on white; the dark one passes 3:1 on the dark tile", () => {
    const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const lum = (h: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(h.slice(i, i + 2), 16) / 255));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    assert.ok(ratio("#a37800", "#ffffff") >= 3, `light ${ratio("#a37800", "#ffffff").toFixed(2)}`);
    assert.ok(ratio("#ffd23f", "#0a0a0f") >= 3, `dark ${ratio("#ffd23f", "#0a0a0f").toFixed(2)}`);
  });

  it("BR4: every icon and image the site head names exists, and the old favicon-32.png is gone", () => {
    const site = read("site/index.html");
    const head = site.split("</head>")[0];
    const local = [...head.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)"[^>]*>/g)].map((m) => attr(m[0], "href")!.split("?")[0]);
    assert.deepEqual(local.sort(), ["apple-touch-icon.png", "favicon.ico", "favicon.svg", "site.webmanifest"]);
    for (const f of local) assert.ok(existsSync(join(ROOT, "site", f)), f);
    for (const tag of ["og:image", "twitter:image"]) {
      const url = head.match(new RegExp(`(?:property|name)="${tag}" content="([^"]+)"`))?.[1];
      assert.match(url ?? "", /^https:\/\/highwater\.copilotkit\.dev\/og\.png(\?v=\d+)?$/, tag);
    }
    for (const f of ["og.png", "og-light.png", "icon-192.png", "icon-512.png"]) assert.ok(existsSync(join(ROOT, "site", f)), f);
    const manifest = JSON.parse(read("site/site.webmanifest")) as { icons: { src: string }[] };
    for (const i of manifest.icons) assert.ok(existsSync(join(ROOT, "site", i.src)), i.src);
    assert.ok(!existsSync(join(ROOT, "site/favicon-32.png")), "old favicon-32.png removed");
    assert.ok(!site.includes("favicon-32.png"));
  });

  it("BR5: the README logo is a <picture> with light and dark sources", () => {
    const readme = read("README.md");
    const pic = readme.match(/<picture>[\s\S]*?<\/picture>/)?.[0];
    assert.ok(pic, "picture element");
    assert.match(pic, /<source media="\(prefers-color-scheme: dark\)" srcset="site\/brand\/lockup-dark\.svg">/);
    assert.match(pic, /<source media="\(prefers-color-scheme: light\)" srcset="site\/brand\/lockup-light\.svg">/);
    assert.match(pic, /<img [^>]*src="site\/brand\/lockup-light\.svg"/);
  });
});
