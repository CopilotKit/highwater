/**
 * Renders the raster brand assets in site/ from the SVG masters in site/brand/ (and site/favicon.svg's geometry).
 * Deterministic: the same masters and the same rsvg-convert give the same bytes (no timestamps, fixed sizes).
 *
 *   node scripts/brand-assets.ts          (needs rsvg-convert: brew install librsvg, apt install librsvg2-bin)
 *
 * Outputs: favicon.ico (16, 32, 48 from brand/mark.svg), apple-touch-icon.png (180), icon-192.png and icon-512.png
 * (from brand/app-icon.svg), og.png and og-light.png (1200x630, from brand/og-dark.svg and brand/og-light.svg).
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = join(dirname(fileURLToPath(import.meta.url)), "..", "site");
const BRAND = join(SITE, "brand");

/** One PNG of `svg` at width x height, as bytes. */
const png = (svg: string, width: number, height = width): Buffer =>
  execFileSync("rsvg-convert", ["--width", String(width), "--height", String(height), "--format", "png", join(BRAND, svg)]);

/** An .ico holding PNG images (Vista and later read PNG entries; every current browser does). */
function ico(images: { size: number; data: Buffer }[]): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  const entries: Buffer[] = [];
  let offset = 6 + 16 * images.length;
  for (const { size, data } of images) {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt8(0, 2); // no palette
    e.writeUInt8(0, 3);
    e.writeUInt16LE(1, 4); // color planes
    e.writeUInt16LE(32, 6); // bits per pixel
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

const out: [string, Buffer][] = [
  ["favicon.ico", ico([16, 32, 48].map((size) => ({ size, data: png("mark.svg", size) })))],
  ["apple-touch-icon.png", png("app-icon.svg", 180)],
  ["icon-192.png", png("app-icon.svg", 192)],
  ["icon-512.png", png("app-icon.svg", 512)],
  ["og.png", png("og-dark.svg", 1200, 630)],
  ["og-light.png", png("og-light.svg", 1200, 630)],
];
for (const [name, data] of out) {
  writeFileSync(join(SITE, name), data);
  console.log(`brand-assets: site/${name} (${data.length} bytes)`);
}
