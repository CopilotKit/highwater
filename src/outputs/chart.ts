/**
 * The morning digest's chart: the dashboard overview's "Daily spend by service" (stacked by service, accrued, the
 * month through yesterday, the last whole day), drawn by the same model and the same SVG builder the dashboard uses (dashboard/v2 spendChart
 * and stackedChart), then rasterized to PNG on the server with resvg (WebAssembly, so the bundle needs no native module).
 *
 * The PNG is uploaded to Slack as a file (outputs/sinks.ts upload): never put at a public URL, which would show the
 * spend to anyone with the link. The fonts are Inter (OFL), loaded from the bundle: the image has no system fonts, so a
 * character Inter cannot draw is left out of a name (drawable).
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import type { SpendConfig } from "../config/index.ts";
import type { Db } from "../db.ts";
import { escapeHtml } from "../dashboard/html.ts";
import { readCoverage, readServiceProfiles, readSpend } from "../dashboard/queries.ts";
import { dayRange, stackedChart } from "../dashboard/v2/html.ts";
import { context, DEFAULT_VIEW, spendChart, v2WindowStart, type Calendar, type SpendChart } from "../dashboard/v2/model.ts";
import { arrearsConnectors } from "../spend/uncovered.ts";
import { addDays, DAY_MS, HOUR_MS, isoDay, localParts } from "../time.ts";

/** The chart the digest shows: the dashboard overview's, and the days it covers. */
export interface DigestChart {
  chart: SpendChart;
  cal: Calendar;
  from: string;
  to: string;
}

/**
 * A moment in the local day (org time zone) before `now`'s. Daylight saving days are 23 or 25 hours long, so a day
 * back is corrected by the hour until it lands on that date.
 */
export function inLocalYesterday(now: Date, timeZone: string): Date {
  const today = localParts(now, timeZone).date;
  const yesterday = addDays(today, -1);
  let t = now.getTime() - DAY_MS;
  while (localParts(new Date(t), timeZone).date > yesterday) t -= HOUR_MS;
  while (localParts(new Date(t), timeZone).date < yesterday) t += HOUR_MS;
  return new Date(t);
}

/**
 * The overview chart as the dashboard's default page read it at the end of yesterday (dashboard/v2/index.ts load):
 * the same reads, the same context and the default view (one month, by day, accrued). Today's column is left out: it
 * is not a whole day when the digest posts. On the 1st that is the whole month before, not one partial column. Only
 * what the chart needs is read.
 */
export async function readDigestChart(config: SpendConfig, db: Db, now: Date): Promise<DigestChart> {
  const asOf = inLocalYesterday(now, config.org.time_zone);
  const [read, coverage, profiles] = await Promise.all([readSpend(db, v2WindowStart(isoDay(asOf)), arrearsConnectors(config)), readCoverage(db), readServiceProfiles(db)]);
  const c = context(config, { read, alerts: [], events: [], cards: [], fresh: [], coverage, profiles }, asOf, null, DEFAULT_VIEW);
  const chart = spendChart(c);
  return { chart, cal: c.cal, from: chart.buckets[0]?.from ?? c.cal.m0, to: chart.buckets[chart.buckets.length - 1]?.to ?? c.cal.end };
}

/** The dashboard's light theme, for what its stylesheet draws with classes (dashboard/v2/html.ts CSS). */
const STYLE = `text{font-family:Inter,sans-serif}.t{font-size:15px;font-weight:600;fill:#191919}.lg{font-size:12.5px;fill:#666}.tick{font-size:11px;fill:#666}.lab{font-size:12px;font-weight:600;fill:#191919}.note{font-size:11.5px;fill:#666}.gl{stroke:#e7e7e7}.ax{stroke:#c2c2c2}.md{stroke:#c9c9c9}.hit{fill:none}`;
const PAD = 18;
/** The legend's text size (.lg), its row height, and an entry's swatch-to-text offset and the gap after its text. */
const LEGEND_PX = 12.5;
const LEGEND_ROW = 20;
const SWATCH = 16;
const LEGEND_GAP = 16;

/**
 * Inter Regular's advance widths for ASCII 32 to 126, in font units (2,048 to the em), read from the font's hmtx
 * table: the legend is laid out by them, since the PNG has no text measurement of its own.
 */
const INTER_ASCII = [
  576, 589, 954, 1297, 1314, 2011, 1319, 614, 747, 747, 1026, 1355, 590, 942, 590, 738, 1292, 833, 1249,
  1265, 1323, 1215, 1270, 1159, 1267, 1270, 590, 618, 1355, 1355, 1355, 1047, 1978, 1413, 1340, 1496, 1478, 1231,
  1209, 1528, 1522, 550, 1169, 1376, 1158, 1850, 1543, 1566, 1308, 1566, 1318, 1314, 1322, 1524, 1413, 2018, 1397,
  1390, 1288, 747, 738, 747, 965, 934, 661, 1150, 1254, 1170, 1254, 1194, 758, 1256, 1211, 496, 496, 1124,
  496, 1794, 1210, 1228, 1254, 1254, 771, 1081, 670, 1211, 1151, 1676, 1118, 1151, 1131, 873, 681, 873, 1355,
];
const INTER_EM = 2048;
/** Any other character Inter draws: wider than most (its median is about 1,230), so a measure errs long. */
const INTER_OTHER = 1600;

/**
 * A text's width at `px`, in Inter Regular, erring long: resvg places some runs (a row of W) up to about 2% wider
 * than their advances add up to, so 3% and 2 px are added.
 */
function textWidth(s: string, px: number): number {
  let units = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    units += c >= 32 && c <= 126 ? INTER_ASCII[c - 32] : INTER_OTHER;
  }
  return (units / INTER_EM) * px * 1.03 + 2;
}

/**
 * What Inter, the image's only font, draws (its cmap, near enough): Latin, Greek and Cyrillic, general punctuation,
 * currency, letterlike symbols, arrows and geometric shapes. Anything else (CJK, emoji, control characters) would
 * render as an empty box.
 */
const DRAWABLE = /[\u0020-\u007E\u00A0-\u052F\u1E00-\u1FFF\u2000-\u200B\u2010-\u2027\u202F-\u205E\u2070-\u209C\u20A0-\u20BF\u2100-\u21FF\u2460-\u24FF\u25A0-\u25FF]/u;

/** A service name as the chart can draw it: characters Inter has no glyph for are left out; "?" when none is left. */
export function drawable(name: string): string {
  const kept = [...name].filter((ch) => DRAWABLE.test(ch)).join("").replace(/\s+/g, " ").trim();
  return kept || "?";
}

/** `name` cut to fit `room` px at the legend size, ending with an ellipsis when cut. */
function fitName(name: string, room: number): string {
  if (textWidth(name, LEGEND_PX) <= room) return name;
  const chars = [...name];
  while (chars.length > 1 && textWidth(`${chars.join("").trimEnd()}…`, LEGEND_PX) > room) chars.pop();
  return `${chars.join("").trimEnd()}…`;
}

/**
 * The legend: one entry per series (swatch, then name), left to right, wrapped onto a new row when the next entry
 * would pass the right margin. A name wider than a whole row is cut with an ellipsis.
 */
function legendLayout(keys: { name: string; color: string }[], left: number, right: number, firstY: number): { parts: string[]; rows: number } {
  const parts: string[] = [];
  let x = left;
  let row = 0;
  for (const k of keys) {
    const name = fitName(drawable(k.name), right - left - SWATCH);
    const w = SWATCH + textWidth(name, LEGEND_PX);
    if (x > left && x + w > right) {
      row++;
      x = left;
    }
    const y = firstY + row * LEGEND_ROW;
    parts.push(`<rect x="${x.toFixed(1)}" y="${y - 9}" width="10" height="10" rx="2" fill="${k.color}"/><text x="${(x + SWATCH).toFixed(1)}" y="${y}" class="lg">${escapeHtml(name)}</text>`);
    x += w + LEGEND_GAP;
  }
  return { parts, rows: keys.length ? row + 1 : 0 };
}

/** The opening tag of the dashboard chart's markup and the size its viewBox gives, whatever order its attributes are in. */
function chartBox(bars: string): { open: string; w: number; h: number } {
  const open = /^<svg\b[^>]*>/.exec(bars)?.[0];
  const box = open ? /\bviewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(open) : null;
  if (!open || !box) throw new Error("digest chart: unexpected chart markup");
  return { open, w: Number(box[1]), h: Number(box[2]) };
}

/** The digest chart as one SVG document: the card's title, the legend and the dashboard's stacked columns. */
export function digestChartSvg(d: DigestChart): string {
  const { chart } = d;
  const days = chart.buckets.map((b) => ({ day: b.from, to: b.to, values: b.values }));
  const dividers = chart.buckets.length > 0 && chart.buckets[0].from.slice(0, 7) !== chart.buckets[chart.buckets.length - 1].from.slice(0, 7);
  // No yMax: the dashboard's is the taller of the accrued and the cash chart (so its basis toggle keeps the scale).
  // This image draws accrued only and has no toggle, so its own columns set the axis.
  const bars = stackedChart({ keys: chart.keys, days, dividers, step: 1 }, "").value;
  // stackedChart draws for a page (width 100%): give it its place and size in this document instead.
  const { open, w, h } = chartBox(bars);
  const width = w + 2 * PAD;
  const titleY = PAD + 15;
  const legend = legendLayout(chart.keys, PAD, width - PAD, titleY + 22);
  const chartY = titleY + 22 + Math.max(legend.rows - 1, 0) * LEGEND_ROW + 8;
  const body = `<svg x="${PAD}" y="${chartY}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${bars.slice(open.length)}`;
  const height = chartY + h + PAD - 10;
  const title = `Daily spend by service, ${dayRange(d.from, d.to)}`;
  const empty = chart.keys.length ? "" : `<text x="${PAD}" y="${chartY + 40}" class="lg">No spend recorded yet over ${escapeHtml(dayRange(d.from, d.to))}.</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><style>${STYLE}</style><rect width="${width}" height="${height}" fill="#fff"/><text x="${PAD}" y="${titleY}" class="t">${escapeHtml(title)}</text>${legend.parts.join("")}${chart.keys.length ? body : empty}</svg>`;
}

/** The renderer's files: resvg's WebAssembly and the fonts. */
export interface ChartAssets {
  wasm: string;
  fonts: string[];
}

/** Where the renderer and its fonts are: beside the bundle in dist/chart/ (scripts/build.mjs), else in node_modules. */
export function chartAssets(moduleUrl: string = import.meta.url): ChartAssets {
  const dist = join(dirname(fileURLToPath(moduleUrl)), "chart");
  if (existsSync(join(dist, "resvg.wasm"))) return { wasm: join(dist, "resvg.wasm"), fonts: [join(dist, "Inter-Regular.ttf"), join(dist, "Inter-SemiBold.ttf")] };
  const req = createRequire(moduleUrl);
  return {
    wasm: req.resolve("@resvg/resvg-wasm/index_bg.wasm"),
    fonts: [req.resolve("@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf"), req.resolve("@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf")],
  };
}

/** resvg's WebAssembly, once it has started: initWasm may run only once per process. */
let wasmStarted = false;
let ready: Promise<Uint8Array[]> | null = null;

/**
 * Loads the renderer once per process, and the fonts with it. A load that fails is not kept: the next render tries
 * again (a damaged or missing file would otherwise fail every chart until the process ends).
 */
function load(a: ChartAssets): Promise<Uint8Array[]> {
  ready ??= (async () => {
    if (!wasmStarted) {
      await initWasm(readFileSync(a.wasm));
      wasmStarted = true;
    }
    return a.fonts.map((f) => new Uint8Array(readFileSync(f)));
  })().catch((e: unknown) => {
    ready = null;
    throw e;
  });
  return ready;
}

/**
 * The SVG as a PNG at twice its size (sharp on a high-density screen). The same SVG gives the same bytes.
 * `assets`: where the renderer's files are (chartAssets), read on the first render that loads them.
 */
export async function renderPng(svg: string, assets: ChartAssets = chartAssets()): Promise<Uint8Array> {
  const fontBuffers = await load(assets);
  const r = new Resvg(svg, { fitTo: { mode: "zoom", value: 2 }, font: { fontBuffers, defaultFontFamily: "Inter", sansSerifFamily: "Inter" } });
  try {
    return r.render().asPng();
  } finally {
    r.free();
  }
}
