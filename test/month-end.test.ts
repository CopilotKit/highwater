/**
 * Month-end for finance: the Unbilled accruals page, the Excel export of what a page shows, and the reconcile helper
 * on a service page. Read over real HTTP behind the real login gate, as an authorized NON-admin (a finance user) and as
 * an admin, from a real local Postgres seeded with SYNTHETIC data shaped like GitHub, Depot and Brex (month-end-seed.ts),
 * with the clock pinned to Dec 21 2026.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, unzipSync } from "fflate";
import { connect, migrate, type Db } from "../src/db.ts";
import { ME_NOW, ME_YAML, meConfig, PRIVATE_STRINGS, seedMonthEnd } from "./month-end-seed.ts";
import { EDGE_YAML, edgeConfig, seedEdge } from "./month-end-edge-seed.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { CARD_PLACEHOLDER, forViewer, type Export } from "../src/dashboard/export.ts";
import { ACCRUAL_THRESHOLD, belowThreshold, matchPayments, prepaidLedger, type Paid } from "../src/dashboard/v2/month-end.ts";
import { csv } from "../src/dashboard/xlsx.ts";
import type { FactRow, ServiceRow } from "../src/db.ts";
import { app, fakeIssuer, signIn, type FakeIssuer } from "./web-helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const ADMIN = "alex@example.com";
/** Finance: authorized, not an admin. */
const FINANCE = "mo@example.com";

/** One cell of a sheet as the file stores it: its type attribute ("n" when absent), its value, and its style. */
interface Cell {
  ref: string;
  t: string;
  v: string;
}

/** Every sheet of an .xlsx, as rows of cells (inline strings and numbers: what the export writes). */
function readXlsx(buf: Uint8Array): { names: string[]; sheets: Cell[][][]; files: Record<string, string> } {
  const zip = unzipSync(buf);
  const files = Object.fromEntries(Object.entries(zip).map(([k, v]) => [k, strFromU8(v)]));
  const names = [...(files["xl/workbook.xml"] ?? "").matchAll(/<sheet name="([^"]*)"/g)].map((m) => m[1]);
  const sheets = names.map((_, i) => {
    const xml = files[`xl/worksheets/sheet${i + 1}.xml`] ?? "";
    return [...xml.matchAll(/<row [^>]*>(.*?)<\/row>/g)].map((r) =>
      [...r[1].matchAll(/<c r="([A-Z]+\d+)"(?: s="\d+")?(?: t="(\w+)")?>(?:<v>([^<]*)<\/v>|<is><t[^>]*>([^<]*)<\/t><\/is>)<\/c>/g)].map((c) => ({ ref: c[1], t: c[2] ?? "n", v: c[3] ?? c[4] ?? "" })),
    );
  });
  return { names, sheets, files };
}

const texts = (cells: Cell[][]) => cells.flat().map((c) => c.v);

describe("export privacy guard (forViewer)", () => {
  /** An export as a page model could build it for an admin: an admin table, an admin column, a card-named row, digits. */
  const built = (): Export => ({
    file: "x",
    period: "Nov 1–30, 2026",
    generated: "Dec 21, 2026, 11:00 AM PST",
    tables: [
      {
        name: "By contributor",
        title: "t",
        mode: "Accrued",
        columns: [{ key: "name", label: "Contributor" }, { key: "holder", label: "Cardholder", admin: true }, { key: "mtd", label: "Nov", money: true }],
        rows: [
          { name: "Ops card", _card: "card", holder: "Ada Lovelace", mtd: 10 },
          { name: "repo-a", holder: "Grace Hopper", mtd: 5 },
        ],
      },
      { name: "Personal-looking charges", title: "p", mode: "Cash", admin: true, columns: [{ key: "day", label: "Day" }], rows: [{ day: "2026-11-09" }] },
    ],
  });

  it("ME7: a non-admin's export drops admin tables and columns and a card's name, and refuses what would still name a person or card", () => {
    const e = forViewer(built(), false);
    assert.deepEqual(e.tables.map((t) => t.name), ["By contributor"]);
    assert.deepEqual(e.tables[0].columns.map((c) => c.key), ["name", "mtd"]);
    const blob = JSON.stringify(e);
    for (const s of PRIVATE_STRINGS) assert.ok(!blob.includes(s), `no "${s}"`);
    assert.equal(e.tables[0].rows[0].name, CARD_PLACEHOLDER);
    // A column added later without its admin mark fails closed: by its name, or by card digits in its cells.
    const unmarked = built();
    unmarked.tables[0].columns.push({ key: "card_last4", label: "Card" });
    assert.throws(() => forViewer(unmarked, false), /export_private_field/);
    const digits = built();
    digits.tables[0].columns.push({ key: "note", label: "Note" });
    digits.tables[0].rows[1].note = "paid with ••4242";
    assert.throws(() => forViewer(digits, false), /export_private_field/);
    // An admin gets it all.
    assert.equal(JSON.stringify(forViewer(built(), true)).includes("Ada Lovelace"), true);
  });
});

/**
 * matchPayments on its own. Over HTTP a charge dated after today cannot reach it: the v2 context reads every vendor day
 * onto the local calendar no later than today (local-day.ts localDayOf). So the as-of rule is proven here, directly.
 */
describe("CSV formula guard (xlsx.ts csv)", () => {
  it("ME12: a text cell a spreadsheet would read as a formula is prefixed with ', leading spaces or control characters too", () => {
    const cells = ["=1+1", " =1+1", "\n=1+1", "\t=1+1", " \r\n +1", "\u0000@SUM(A1)", "  -2+3", "plain", "a = b", "Card fees"];
    const out = csv({ name: "x", rows: [cells] }).trimEnd().split(",");
    const want = ["'=1+1", "' =1+1", "'\n=1+1", "'\t=1+1", "' \r\n +1", "'\u0000@SUM(A1)", "'  -2+3", "plain", "a = b", "Card fees"].map((t) => `"${t}"`);
    assert.deepEqual(out, want);
  });
});

describe("payment matching (matchPayments)", () => {
  const svc: ServiceRow = { id: "vendor", name: "Vendor", category: "ci", primaryConnector: "depot", owner: null, costType: "metered" };
  const fact = (day: string, net: number): FactRow => ({ service: "vendor", connector: "depot", day, kind: "usage", basis: "usage", list: net, net, contributor: 1 });
  const paid = (payments: [string, number][], basis: Paid["basis"] = "provider"): Paid => ({ svc, cash: false, basis, dueDays: 45, payments: new Map(payments) });

  it("ME10 (property): for any series of charges, the dollars applied equal the charges, and to-accrue = usage - applied per month", () => {
    // A seeded generator: the same 500 series every run.
    let seed = 20261221;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const months = ["2026-07-01", "2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01"];
    const addM = (m: string, n: number) => {
      const d = new Date(`${m}T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() + n);
      return d.toISOString().slice(0, 10);
    };
    for (let run = 0; run < 500; run++) {
      const usage = new Map(months.map((m) => [m, rand() < 0.2 ? 0 : Math.round(rand() * 50000)])); // cents
      const facts = [...usage].filter(([, c]) => c > 0).map(([m, c]) => fact(`${m.slice(0, 8)}15`, c / 100));
      const charges = new Map<string, number>();
      const n = 1 + Math.floor(rand() * 8);
      for (let i = 0; i < n; i++) {
        const day = `2026-${String(8 + Math.floor(rand() * 5)).padStart(2, "0")}-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`;
        const amount = rand() < 0.1 ? -Math.round(rand() * 5000) : Math.round(rand() * 60000); // cents; some refunds
        charges.set(day, (charges.get(day) ?? 0) + amount);
      }
      const m = matchPayments(paid([...charges].map(([d, c]) => [d, c / 100])), facts, "2026-12-31");
      const applied = new Map<string, number>();
      for (const [month, ps] of m.byMonth) applied.set(month, ps.reduce((t, q) => t + Math.round(q.amount * 100), 0));
      // 1. Conservation: every dollar of every charge is applied, once.
      const sumOf = (xs: Iterable<number>) => [...xs].reduce((t, x) => t + x, 0);
      assert.equal(sumOf(applied.values()), sumOf(charges.values()), `run ${run}: applied = charged`);
      // 2. The oldest-first ledger, kept independently: each charge settles the oldest balance among the 3 months before
      //    its own, the rest (or a refund) to the month just before it. It must give the same dollars per month.
      const left = new Map(usage);
      const want = new Map<string, number>();
      for (const [day, c] of [...charges].sort((a, b) => a[0].localeCompare(b[0]))) {
        const payable = [3, 2, 1].map((k) => addM(`${day.slice(0, 7)}-01`, -k));
        let rest = c;
        for (const pm of payable) {
          if (rest <= 0) break;
          const take = Math.min(rest, left.get(pm) ?? 0);
          if (take <= 0) continue;
          left.set(pm, (left.get(pm) ?? 0) - take);
          want.set(pm, (want.get(pm) ?? 0) + take);
          rest -= take;
        }
        if (rest !== 0) want.set(payable[2], (want.get(payable[2]) ?? 0) + rest);
      }
      for (const month of new Set([...want.keys(), ...applied.keys()])) assert.equal(applied.get(month) ?? 0, want.get(month) ?? 0, `run ${run}: ${month}`);
      // 3. Per month, without refunds: the balance still open is usage - applied (none of a month's dollars is lost or
      //    counted twice), and a month is only applied more than its usage once every month before it is settled.
      if ([...charges.values()].every((c) => c >= 0)) {
        for (const month of months) {
          const u = usage.get(month) ?? 0;
          const a = applied.get(month) ?? 0;
          assert.equal(Math.max(0, u - a), left.get(month) ?? u, `run ${run}: ${month} to accrue = usage - applied`);
        }
      }
    }
  });

  it("ME11: an estimated month is settled by the charge that pays it: its shortfall is variance, not a balance the next bill pays", () => {
    // Depot-shaped: October estimated 6,452.81 and billed 6,055.85 on Nov 2; November estimated 4,581.29, billed Dec 3.
    const facts = [fact("2026-10-12", 6452.81), fact("2026-11-12", 4581.29)];
    const p = paid([["2026-11-02", 6055.85], ["2026-12-03", 4559.41]], "estimate");
    const m = matchPayments(p, facts, "2026-12-21");
    assert.deepEqual(m.byMonth.get("2026-11-01"), [{ day: "2026-12-03", amount: 4559.41 }], "all of the Dec 3 bill is November's");
    // The same charges on vendor-reported dollars: October's 396.96 is still owed, so the Dec 3 charge pays it first.
    const v = matchPayments(paid([["2026-11-02", 6055.85], ["2026-12-03", 4559.41]]), facts, "2026-12-21");
    assert.deepEqual(v.byMonth.get("2026-10-01")?.map((q) => q.amount), [6055.85, 396.96]);
    assert.deepEqual(v.byMonth.get("2026-11-01")?.map((q) => q.amount), [4162.45]);
  });

  it("ME8: a charge dated after the as-of day pays nothing yet", () => {
    const facts = [fact("2026-11-15", 500)];
    const p = paid([["2026-12-28", 500]]);
    assert.equal(matchPayments(p, facts, "2026-12-21").byMonth.get("2026-11-01"), undefined, "as of Dec 21, November is unpaid");
    assert.deepEqual(matchPayments(p, facts, "2026-12-28").byMonth.get("2026-11-01"), [{ day: "2026-12-28", amount: 500 }], "as of Dec 28, the charge pays November");
  });
});

describe("accrual threshold (belowThreshold)", () => {
  it("T1: under $1,000 and above 0 is listed apart unless always accrue; 0, $1,000 and over stay counted", () => {
    assert.equal(ACCRUAL_THRESHOLD, 1000);
    assert.equal(belowThreshold({ accrue: 21.88, always: false }), true);
    assert.equal(belowThreshold({ accrue: 999.99, always: false }), true);
    assert.equal(belowThreshold({ accrue: 1000, always: false }), false, "at the threshold: counted");
    assert.equal(belowThreshold({ accrue: 33830.06, always: false }), false);
    assert.equal(belowThreshold({ accrue: 0, always: false }), false, "nothing to accrue (a cash row, a credit): stays in the table");
    assert.equal(belowThreshold({ accrue: 21.88, always: true }), false, "always accrue: counted whatever its amount");
  });
});

describe("prepaid credits (prepaidLedger)", () => {
  const m = (xs: [string, number][]) => new Map(xs);
  it("P1: balance = purchases minus vendor-reported used, carried month to month", () => {
    const bought = m([["2026-09-01", 5000], ["2026-11-01", 2000]]);
    const used = m([["2026-09-01", 1200], ["2026-10-01", 1800], ["2026-11-01", 2100]]);
    assert.deepEqual(prepaidLedger(bought, used, "2026-09-01"), { bought: 5000, used: 1200, opening: 0, balance: 3800, since: "2026-09-01" });
    assert.deepEqual(prepaidLedger(bought, used, "2026-10-01"), { bought: 0, used: 1800, opening: 3800, balance: 2000, since: "2026-09-01" });
    assert.deepEqual(prepaidLedger(bought, used, "2026-11-01"), { bought: 2000, used: 2100, opening: 2000, balance: 1900, since: "2026-09-01" });
    // A later month is never counted; a month with nothing keeps the balance.
    assert.equal(prepaidLedger(bought, used, "2026-08-01").balance, 0);
    assert.equal(prepaidLedger(bought, m([...used, ["2026-12-01", 999]]), "2026-11-01").balance, 1900);
    // Cents stay exact.
    assert.equal(prepaidLedger(m([["2026-01-01", 0.1], ["2026-02-01", 0.2]]), m([["2026-02-01", 0.3]]), "2026-02-01").balance, 0);
  });
  it("P2: a vendor that reports no usage: used is null, never estimated, and the balance is purchases only", () => {
    const bought = m([["2026-10-01", 10000], ["2026-12-01", 5000]]);
    assert.deepEqual(prepaidLedger(bought, null, "2026-10-01"), { bought: 10000, used: null, opening: 0, balance: 10000, since: "2026-10-01" });
    assert.deepEqual(prepaidLedger(bought, null, "2026-11-01"), { bought: 0, used: null, opening: 10000, balance: 10000, since: "2026-10-01" });
    assert.deepEqual(prepaidLedger(bought, null, "2026-12-01"), { bought: 5000, used: null, opening: 10000, balance: 15000, since: "2026-10-01" });
  });
});

describe("month-end over HTTP", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let db: Db;
  const cookies: Record<string, string> = {};

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await seedMonthEnd(db, meConfig());
    issuer = await fakeIssuer();
    // With the review login (the same test database), so an admin's "Always accrue" switch exists.
    a = await app(issuer, { dbUrl: URL_!, yaml: ME_YAML, authorizedUsers: [ADMIN, FINANCE], authorizedAdmins: [ADMIN], now: () => ME_NOW, reviewDbUrl: URL_! });
    for (const who of [ADMIN, FINANCE]) cookies[who] = await signIn(a, issuer, who);
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await db?.end();
  });

  const get = async (who: string, path: string) => {
    const res = await fetch(`${a.url}${path}`, { redirect: "manual", headers: { cookie: cookies[who] } });
    return { status: res.status, type: res.headers.get("content-type"), disposition: res.headers.get("content-disposition"), bytes: new Uint8Array(await res.arrayBuffer()) };
  };
  const page = async (who: string, path: string) => {
    const r = await get(who, path);
    return { ...r, body: new TextDecoder().decode(r.bytes) };
  };
  /** The data attributes of one accrual row: data-service="<id>" ... */
  const rowOf = (body: string, id: string) => {
    const m = new RegExp(`<tr data-service="${id}"([^>]*)>`).exec(body);
    assert.ok(m, `a row for ${id}`);
    return Object.fromEntries([...m[1].matchAll(/data-([a-z-]+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
  };

  it("ME1: a non-admin sees Unbilled accruals for the last closed month: usage, charged so far (charges after month-end too), the amount to accrue", async () => {
    const p = await page(FINANCE, "/month-end");
    assert.equal(p.status, 200);
    assert.match(p.body, /Unbilled accruals/);
    assert.match(p.body, /November 2026/, "defaults to the last closed month");
    assert.match(p.body, /as of Dec 21, 2026/);
    // GitHub-like: November usage, charged Dec 3 (after month-end) for part of it.
    const gh = rowOf(p.body, "github-actions");
    assert.deepEqual([gh.usage, gh.charged, gh.accrue, gh.basis], ["35029.05", "1198.99", "33830.06", "provider"]);
    assert.match(p.body, /Dec 3 \$1,198\.99 \(part of \$1,200\.00\)/, "the part of the Dec 3 charge that pays November (1.01 of it finished October)");
    // Depot: priced from usage, an estimate to true up to the bill (Dec 3).
    const dp = rowOf(p.body, "depot");
    assert.deepEqual([dp.usage, dp.charged, dp.accrue, dp.basis], ["4581.29", "4559.41", "21.88", "estimate"]);
    // A card-paid service: its charges are its spend, nothing to accrue.
    const sa = rowOf(p.body, "saas");
    assert.deepEqual([sa.usage, sa.charged, sa.accrue, sa.basis], ["300.00", "300.00", "0.00", "card"]);
    // The biggest accrual first; Depot's 21.88 is under the $1,000 threshold: listed apart, after the table, collapsed,
    // with its own subtotal, and out of the total (which is over the rows counted).
    assert.ok(p.body.indexOf('data-service="github-actions"') < p.body.indexOf('data-service="saas"') && p.body.indexOf('data-service="saas"') < p.body.indexOf('data-service="depot"'), "sorted by the amount to accrue; Depot below the table");
    assert.match(p.body, /data-total-usage="35329.05"[^>]*data-total-charged="1498.99"[^>]*data-total-accrue="33830.06"/);
    assert.match(p.body, /To accrue at Nov 30, 2026: \$33,830\.06/);
    assert.match(p.body, /<details class="below" id="below-threshold"><summary>Below the \$1,000 accrual threshold: 1 service, \$21\.88 to accrue, not in the total<\/summary>[\s\S]*<tr data-service="depot"[\s\S]*data-below-accrue="21.88"/, "collapsed (no open attribute), with its subtotal");
    assert.match(p.body, /Accruals under \$1,000 are listed below the table and left out of the total/);
    assert.ok(!p.body.includes('class="aa"'), "no Always accrue switch for a non-admin");
    // GitHub's card is charged mid-month: its period mapping is flagged.
    assert.match(p.body, /<tr data-service="github-actions"[\s\S]*?class="note"[^>]*>[^<]*mid-month/);
    // The month picker and the table's header row stay pinned while the long table scrolls (html.ts .mepick, table.me thead th).
    assert.match(p.body, /<p class="sub mepick">Month-end: /, "the month picker is the pinned row");
    assert.match(p.body, /<table class="me"><thead><tr><th>Service<\/th>[\s\S]*?<\/tr><\/thead><tbody><tr data-service=/, "the header row is a thead, apart from the rows");
    assert.match(p.body, /\.mepick \{ position:sticky; top:var\(--toph,53px\);/, "the picker sticks under the top bar");
    assert.match(p.body, /table\.me thead th \{ position:sticky; top:calc\(var\(--toph,53px\) \+ var\(--mepickh\)\);/, "the header sticks under the picker");
  });

  it("ME2: the month-end page and a past month by ?close=", async () => {
    const p = await page(FINANCE, "/month-end?close=2026-10");
    assert.equal(p.status, 200);
    const gh = rowOf(p.body, "github-actions");
    // The Nov 27 charge first settles the 58.20 September was short, so October is 1.01 short until the Dec 3 charge.
    assert.deepEqual([gh.usage, gh.charged, gh.accrue, gh.credit], ["1722.85", "1722.85", "0.00", "0.00"], "October: 1,721.84 of the Nov 27 charge and 1.01 of the Dec 3 one");
    const dp = rowOf(p.body, "depot");
    assert.deepEqual([dp.usage, dp.charged, dp.accrue], ["6452.81", "6055.85", "396.96"]);
  });

  it("ME3: Download .xlsx on the accruals page exports what it shows: numeric cells, a header with period, mode and generated-at in Pacific", async () => {
    const p = await page(FINANCE, "/month-end");
    assert.match(p.body, /href="\/export\/month-end\?[^"]*">Download \.xlsx<\/a>/);
    const x = await get(FINANCE, "/export/month-end");
    assert.equal(x.status, 200);
    assert.equal(x.type, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.match(x.disposition ?? "", /attachment; filename="highwater-month-end-2026-11\.xlsx"/);
    const book = readXlsx(x.bytes);
    assert.deepEqual(book.names, ["Unbilled accruals"]);
    const rows = book.sheets[0];
    const all = texts(rows);
    assert.ok(all.includes("Period") && all.includes("Nov 1–30, 2026 (month-end Nov 30, 2026)"));
    assert.ok(all.includes("Mode") && all.some((v) => /^Accrued/.test(v)));
    assert.ok(all.some((v) => /^Dec 21, 2026, 11:00 AM PST$/.test(v)), "generated-at in Pacific");
    const gh = rows.find((r) => r[0]?.v === "GitHub Actions");
    assert.ok(gh, "a GitHub Actions row");
    const nums = gh.filter((c) => c.t === "n").map((c) => Number(c.v));
    assert.deepEqual(nums, [35029.05, 1198.99, 33830.06], "usage, charged so far, to accrue: numeric cells");
    const total = rows.find((r) => r[0]?.v === "Total");
    assert.deepEqual(total?.filter((c) => c.t === "n").map((c) => Number(c.v)), [35329.05, 1498.99, 33830.06, 0], "usage, charged, to accrue, prepaid / credits: over the rows above the threshold");
    // Every row is kept, with whether it is above the threshold and whether it is marked always accrue.
    const head = rows.find((r) => r[0]?.v === "Service")?.map((c) => c.v) ?? [];
    const col = (label: string) => head.findIndex((v) => v.startsWith(label));
    assert.ok(col("Above threshold ($1,000)") > 0 && col("Always accrue") > 0, `columns: ${head.join(" | ")}`);
    const cells = (name: string) => rows.find((r) => r[0]?.v === name)?.map((c) => c.v) ?? [];
    assert.deepEqual([cells("GitHub Actions")[col("Above threshold")], cells("GitHub Actions")[col("Always accrue")]], ["Yes", "No"]);
    assert.deepEqual([cells("Depot")[col("Above threshold")], cells("Depot")[col("Always accrue")]], ["No", "No"], "Depot (21.88) is in the export, below the threshold");
    assert.ok(cells("Example SaaS").length, "every row");
  });

  it("ME14: Always accrue: an admin's mark keeps a row under $1,000 in the table and the total, and it persists; a non-admin is refused", async () => {
    const post = (who: string, body: unknown) =>
      fetch(`${a.url}/api/month-end/always-accrue`, { method: "POST", redirect: "manual", headers: { cookie: cookies[who], origin: a.publicUrl, "content-type": "application/json" }, body: JSON.stringify(body) });
    // A non-admin (finance) is refused like an unknown path, and nothing is stored.
    const no = await post(FINANCE, { service: "depot", always: true });
    assert.equal(no.status, 404);
    assert.equal((await db.query("select count(*)::int as n from always_accrue")).rows[0].n, 0);
    // Cross-site (wrong Origin) is refused even for an admin.
    const cross = await fetch(`${a.url}/api/month-end/always-accrue`, { method: "POST", headers: { cookie: cookies[ADMIN], origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ service: "depot", always: true }) });
    assert.equal(cross.status, 403);
    const admin = await page(ADMIN, "/month-end");
    assert.match(admin.body, /<button type="button" class="aa" data-always-service="depot" data-always="0"/, "the admin's switch");
    const yes = await post(ADMIN, { service: "depot", always: true });
    assert.equal(yes.status, 200);
    try {
      const p = await page(FINANCE, "/month-end");
      assert.equal(rowOf(p.body, "depot").always, "1");
      assert.match(p.body, /data-total-accrue="33851.94"/, "Depot's 21.88 counts in the total again");
      assert.ok(!p.body.includes('id="below-threshold"'), "nothing left below the threshold");
      const book = readXlsx((await get(FINANCE, "/export/month-end")).bytes);
      const rows = book.sheets[0];
      const head = rows.find((r) => r[0]?.v === "Service")?.map((c) => c.v) ?? [];
      const dp = rows.find((r) => r[0]?.v === "Depot")?.map((c) => c.v) ?? [];
      assert.deepEqual([dp[head.findIndex((v) => v.startsWith("Above threshold"))], dp[head.findIndex((v) => v === "Always accrue")]], ["Yes", "Yes"]);
      assert.deepEqual((await db.query("select service_id, set_by from always_accrue")).rows, [{ service_id: "depot", set_by: ADMIN }]);
    } finally {
      assert.equal((await post(ADMIN, { service: "depot", always: false })).status, 200);
    }
    assert.match((await page(FINANCE, "/month-end")).body, /data-total-accrue="33830.06"/, "cleared: back below the threshold");
    assert.equal((await post(ADMIN, { service: "no-such", always: true })).status, 404);
  });

  it("ME15: Prepaid: an admin's mark turns a service's charges into credits bought (balance carried), and it persists; a non-admin is refused", async () => {
    const post = (who: string, body: unknown, origin = a.publicUrl) =>
      fetch(`${a.url}/api/month-end/prepaid`, { method: "POST", redirect: "manual", headers: { cookie: cookies[who], origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    // A non-admin (finance) is refused like an unknown path, and nothing is stored; no switch on their page.
    assert.equal((await post(FINANCE, { service: "saas", prepaid: true })).status, 404);
    assert.equal((await db.query("select count(*)::int as n from prepaid_credits")).rows[0].n, 0);
    assert.ok(!(await page(FINANCE, "/month-end")).body.includes('class="pp"'), "no Prepaid switch for a non-admin");
    assert.equal((await post(ADMIN, { service: "saas", prepaid: true }, "https://evil.example")).status, 403, "cross-site refused");
    assert.equal((await post(ADMIN, { service: "saas", prepaid: "yes" })).status, 400);
    assert.match((await page(ADMIN, "/month-end")).body, /<button type="button" class="pp" data-prepaid-service="saas" data-prepaid="0"/, "the admin's switch");
    assert.equal((await post(ADMIN, { service: "saas", prepaid: true })).status, 200);
    try {
      // Example SaaS (card-paid, no usage API): Nov's 300.00 card charge is bought, not spend; used is not reported;
      // the balance carries October's 300.00 too (purchases only).
      const p = await page(FINANCE, "/month-end");
      const sa = rowOf(p.body, "saas");
      assert.deepEqual([sa.usage, sa.charged, sa.accrue, sa.prepaid], ["0.00", "0.00", "0.00", "1"]);
      assert.match(p.body, /<div class="pp-ledger" data-bought="300.00" data-used="" data-balance="600.00">[\s\S]*?not reported by vendor[\s\S]*?balance \(purchases only\) \$600\.00/);
      assert.match(p.body, /data-total-usage="35029.05"/, "its 300.00 is no longer the month's spend");
      const rows = readXlsx((await get(FINANCE, "/export/month-end")).bytes).sheets[0];
      // By column letter: an empty cell is not written, so a row's cells are not positional.
      const col = (ref: string) => ref.replace(/\d+$/, "");
      const head = rows.find((r) => r[0]?.v === "Service") ?? [];
      const sx = rows.find((r) => r[0]?.v === "Example SaaS") ?? [];
      const at = (label: string) => {
        const h = head.find((c) => c.v.startsWith(label));
        return sx.find((c) => h && col(c.ref) === col(h.ref))?.v;
      };
      assert.deepEqual([at("Prepaid credits"), Number(at("Credits bought")), at("Credits used"), Number(at("Credit balance"))], ["Yes", 300, "not reported by vendor", 600]);
      assert.ok(rows.find((r) => r[0]?.v === "GitHub Actions"), "every row kept");
      assert.deepEqual((await db.query("select service_id, set_by from prepaid_credits")).rows, [{ service_id: "saas", set_by: ADMIN }]);
    } finally {
      assert.equal((await post(ADMIN, { service: "saas", prepaid: false })).status, 200);
    }
    assert.equal(rowOf((await page(FINANCE, "/month-end")).body, "saas").charged, "300.00", "cleared: its charges are its spend again");
  });

  it("ME9: a method other than GET or HEAD is refused with 405, never cached", async () => {
    for (const path of ["/export/month-end?close=2026-11", "/month-end"]) {
      const res = await fetch(`${a.url}${path}`, { method: "POST", redirect: "manual", headers: { cookie: cookies[FINANCE] } });
      await res.arrayBuffer();
      assert.equal(res.status, 405, path);
      assert.equal(res.headers.get("allow"), "GET, HEAD", path);
      assert.equal(res.headers.get("cache-control"), "no-store", path);
    }
  });

  it("ME4: the overview and service tables export too, with the page's period and Accrued/Cash mode", async () => {
    const o = await page(FINANCE, "/?month=2026-11&basis=cash");
    assert.match(o.body, /href="\/export\/overview\?month=2026-11&amp;basis=cash">Download \.xlsx<\/a>/);
    const ob = readXlsx((await get(FINANCE, "/export/overview?month=2026-11&basis=cash")).bytes);
    assert.deepEqual(ob.names, ["Services", "Chart"]);
    assert.ok(texts(ob.sheets[1]).some((v) => /^Cash \(as charged\)/.test(v)), "the chart sheet is on the cash basis asked");
    const ghRow = ob.sheets[0].find((r) => r[0]?.v === "GitHub Actions");
    // Under ?basis=cash the services table is cash too (#67): GitHub's November cash is its Nov 27 card charge.
    assert.equal(ghRow?.find((c) => c.t === "n")?.v, "1780.04", "the services table is what the page shows: November, cash (as charged)");
    // Accrued, the overview counts the 57.19 of the Nov 27 charge beyond the usage it pays (seats, #67); month-end leaves
    // it out of November's usage (ME1: 35,029.05), as that charge already paid it.
    const acc = readXlsx((await get(FINANCE, "/export/overview?month=2026-11")).bytes);
    assert.equal(acc.sheets[0].find((r) => r[0]?.v === "GitHub Actions")?.find((c) => c.t === "n")?.v, "35086.24", "accrued: metered usage plus the seats");
    const s = await page(FINANCE, "/service?id=depot&month=2026-11");
    assert.match(s.body, /href="\/export\/service\?id=depot&amp;month=2026-11">Download \.xlsx<\/a>/);
    const sb = readXlsx((await get(FINANCE, "/export/service?id=depot&month=2026-11")).bytes);
    assert.ok(sb.names[0].startsWith("By "), "the drill-down's first table");
    assert.ok(sb.sheets[0].flat().some((c) => c.t === "n" && Number(c.v) === 4581.29));
    const csv = await page(FINANCE, "/export/month-end?format=csv");
    assert.equal(csv.type, "text/csv; charset=utf-8");
    assert.match(csv.body, /^"Unbilled accruals"/);
    assert.match(csv.body, /"GitHub Actions",[^\n]*35029\.05,1198\.99,33830\.06/);
  });

  it("ME5: a non-admin's exports never carry a person, card nickname or card digits, nor a person or card column (the server enforces it)", async () => {
    for (const path of ["/export/month-end", "/export/overview?month=2026-11", "/export/overview?month=2026-11&basis=cash&span=3", "/export/service?id=saas&month=2026-11", "/export/service?id=github-actions&month=2026-11", "/export/service?id=saas&month=2026-11&admin=1"]) {
      const x = await get(FINANCE, path);
      assert.equal(x.status, 200, path);
      const book = readXlsx(x.bytes);
      const blob = Object.values(book.files).join("\n");
      for (const s of PRIVATE_STRINGS) assert.ok(!blob.includes(s), `${path}: no "${s}"`);
      const heads = texts(book.sheets.flat()).filter((v) => /holder|card ?(name|nickname|last|digits)|person|owner|email/i.test(v));
      assert.deepEqual(heads, [], `${path}: no person or card field`);
    }
    // The same exports for an admin do carry them: the guard is what keeps them from a non-admin.
    const ad = readXlsx((await get(ADMIN, "/export/overview?month=2026-11")).bytes);
    assert.ok(ad.names.includes("Personal-looking charges"), "the admin-only sheet");
    assert.ok(Object.values(ad.files).join("\n").includes("Ada Lovelace"));
    // The By person card (#65) of a card-paid service: in an admin's service export, never in a non-admin's.
    const adSvc = readXlsx((await get(ADMIN, "/export/service?id=saas&month=2026-11")).bytes);
    assert.ok(adSvc.names.includes("By person"), `admin service sheets: ${adSvc.names.join(", ")}`);
    assert.ok(Object.values(adSvc.files).join("\n").includes("Ops card"), "the card's name, for an admin");
    const fiSvc = readXlsx((await get(FINANCE, "/export/service?id=saas&month=2026-11")).bytes);
    assert.ok(!fiSvc.names.includes("By person"));
  });

  /**
   * Two layers, each tested on its own: a non-admin's request never READS the admin-only parts (the admin flag passed to
   * the page model is the session's), and whatever was read, forViewer cuts by the session's flag. Mutation-checked:
   * the model's flag forced true fails the read check (an admin-only read is logged); forViewer's forced true as well
   * fails the content checks.
   */
  it("ME13: a non-admin's export, xlsx and CSV, has no admin-only sheet, column or value, and reads none", async () => {
    const ADMIN_SHEETS = ["Personal-looking charges", "Excluded", "By person"];
    const ADMIN_READS = ["web_personal", "web_excluded", "web_card_people"];
    for (const path of ["/export/overview?month=2026-11", "/export/overview?month=2026-11&basis=cash&span=3", "/export/service?id=saas&month=2026-11", "/export/month-end?close=2026-11"]) {
      const before = a.logs.length;
      const x = await get(FINANCE, path);
      assert.equal(x.status, 200, path);
      const book = readXlsx(x.bytes);
      assert.deepEqual(book.names.filter((n) => ADMIN_SHEETS.includes(n)), [], `${path}: sheets ${book.names.join(", ")}`);
      const blob = Object.values(book.files).join("\n");
      for (const s of PRIVATE_STRINGS) assert.ok(!blob.includes(s), `${path} xlsx: no "${s}"`);
      const c = await get(FINANCE, `${path}&format=csv`);
      const text = new TextDecoder().decode(c.bytes);
      for (const s of PRIVATE_STRINGS) assert.ok(!text.includes(s), `${path} csv: no "${s}"`);
      assert.doesNotMatch(text, /holder|person|card ?(name|last|digits)|e-?mail/i, `${path} csv: no person or card column`);
      const read = a.logs.slice(before).map((l) => l.event).filter((e) => ADMIN_READS.includes(String(e)));
      assert.deepEqual(read, [], `${path}: no admin-only read for a non-admin`);
    }
  });

  it("ME6: the reconcile helper on a service page bridges highwater's number to the figure entered, line by line, to the cent", async () => {
    const base = "/service?id=github-actions&month=2026-11";
    const blank = await page(FINANCE, base);
    assert.match(blank.body, /<form[^>]* action="\/service"[^>]*>[\s\S]*name="rec_amount"/, "the form is on the service page");
    const p = await page(FINANCE, `${base}&rec_from=2026-09&rec_to=2026-11&rec_amount=4403.73`);
    const line = (k: string) => new RegExp(`data-line="${k}" data-amount="([^"]+)"`).exec(p.body)?.[1];
    assert.equal(line("usage"), "38316.40", "highwater: usage Sep–Nov");
    assert.equal(line("not-yet-charged"), "-35029.05", "November usage, charged after Nov 30");
    assert.equal(line("earlier-usage"), "1117.39", "Sep 23: pays August");
    assert.equal(line("billing-difference"), "-1.01", "billed vs usage for Sep and Oct");
    assert.equal(line("cash"), "4403.73", "the card charges posted Sep 1–Nov 30");
    assert.equal(line("unexplained"), "0.00");
    assert.match(p.body, /Ties to your figure/);
    const off = await page(FINANCE, `${base}&rec_from=2026-09&rec_to=2026-11&rec_amount=4500`);
    assert.equal(new RegExp(`data-line="unexplained" data-amount="([^"]+)"`).exec(off.body)?.[1], "96.27");
    // The bridge goes into the service export too.
    const book = readXlsx((await get(FINANCE, `/export/service?id=github-actions&month=2026-11&rec_from=2026-09&rec_to=2026-11&rec_amount=4403.73`)).bytes);
    assert.ok(book.names.includes("Reconcile"));
    const rec = book.sheets[book.names.indexOf("Reconcile")];
    assert.ok(rec.flat().some((c) => c.t === "n" && Number(c.v) === -35029.05));
  });
});

describe("month-end edge cases over HTTP", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let db: Db;
  const cookies: Record<string, string> = {};

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await seedEdge(db, edgeConfig());
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: URL_!, yaml: EDGE_YAML, authorizedUsers: [ADMIN, FINANCE], authorizedAdmins: [ADMIN], now: () => ME_NOW });
    for (const who of [ADMIN, FINANCE]) cookies[who] = await signIn(a, issuer, who);
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await db?.end();
  });

  const get = async (who: string, path: string) => {
    const res = await fetch(`${a.url}${path}`, { redirect: "manual", headers: { cookie: cookies[who] } });
    return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
  };
  const page = async (who: string, path: string) => {
    const r = await get(who, path);
    return { ...r, body: new TextDecoder().decode(r.bytes) };
  };
  const rowOf = (body: string, id: string) => {
    const m = new RegExp(`<tr data-service="${id}"([^>]*)>`).exec(body);
    assert.ok(m, `a row for ${id}`);
    return Object.fromEntries([...m[1].matchAll(/data-([a-z-]+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
  };
  /** The note under a service's row: the text of its class="note" element. */
  const noteOf = (body: string, id: string) => new RegExp(`<tr data-service="${id}"[^>]*>[\\s\\S]*?<small class="note"[^>]*>([^<]*)<`).exec(body)?.[1] ?? "";

  it("E1: a late payment pays the OLDEST unpaid month (FIFO), and a charge that could pay two months says so on both rows", async () => {
    const nov = await page(FINANCE, "/month-end?close=2026-11");
    const n = rowOf(nov.body, "late");
    assert.deepEqual([n.usage, n.charged, n.accrue], ["1000.00", "0.00", "1000.00"], "November is not paid yet: all of it to accrue");
    assert.equal(n.ambiguous, "1");
    assert.match(noteOf(nov.body, "late"), /Ambiguous match/);
    assert.match(nov.body, /can post until Jan 15, 2027/, "November's charge can still post until its payment window ends");
    const oct = await page(FINANCE, "/month-end?close=2026-10");
    const o = rowOf(oct.body, "late");
    assert.deepEqual([o.usage, o.charged, o.accrue], ["1000.00", "1000.00", "0.00"], "October's bill, paid Dec 2");
    assert.equal(o.ambiguous, "1");
    assert.match(noteOf(oct.body, "late"), /Ambiguous match/);
  });

  it("E2: a prepayment is a credit in its own column and total, never netted into To accrue", async () => {
    const p = await page(FINANCE, "/month-end?close=2026-11");
    const an = rowOf(p.body, "annual");
    assert.deepEqual([an.usage, an.charged, an.accrue, an.credit], ["1000.00", "12000.00", "0.00", "11000.00"]);
    assert.match(noteOf(p.body, "annual"), /Prepaid or overpaid/);
    // To accrue is Late Co's 1,000.00 (Retry Co's and Slow Co's 100.00 each are under the $1,000 threshold, listed
    // apart): the 11,000.00 credit does not wipe it out, and the threshold does not touch the credit.
    assert.match(p.body, /data-total-accrue="1000\.00" data-total-credit="11000\.00"/);
    assert.match(p.body, /To accrue at Nov 30, 2026: \$1,000\.00/);
    assert.match(p.body, /data-below-accrue="200\.00"/);
    const book = readXlsx((await get(FINANCE, "/export/month-end?close=2026-11")).bytes);
    const total = book.sheets[0].find((r) => r[0]?.v === "Total") ?? [];
    assert.deepEqual(total.filter((c) => c.t === "n").map((c) => Number(c.v)), [2050, 12050, 1000, 11000], "usage, charged, to accrue, prepaid / credits, over the rows counted (Card fees adds 50.00 of card charges)");
  });

  it("E8: charges settle dollars, oldest unpaid balance first: a retry finishes October's bill, not November's", async () => {
    const nov = await page(FINANCE, "/month-end?close=2026-11");
    const n = rowOf(nov.body, "retry");
    assert.deepEqual([n.usage, n.charged, n.accrue], ["100.00", "0.00", "100.00"], "November is not paid at all");
    const oct = await page(FINANCE, "/month-end?close=2026-10");
    const o = rowOf(oct.body, "retry");
    assert.deepEqual([o.usage, o.charged, o.accrue], ["100.00", "100.00", "0.00"], "October: 60.00 on Nov 28 and the 40.00 retry on Dec 3");
    const sep = await page(FINANCE, "/month-end?close=2026-09");
    const s = rowOf(sep.body, "retry");
    assert.deepEqual([s.usage, s.charged, s.accrue], ["100.00", "100.00", "0.00"]);
    // Every row of every closed month: to accrue less credit is usage less what was applied to the month.
    for (const p of [sep, oct, nov]) {
      for (const r of p.body.matchAll(/<tr data-service="[^"]+"([^>]*)>/g)) {
        const a = Object.fromEntries([...r[1].matchAll(/data-([a-z-]+)="([^"]*)"/g)].map((x) => [x[1], Number(x[2])]));
        assert.equal(Math.round((a.accrue - a.credit) * 100), Math.round((a.usage - a.charged) * 100), r[0]);
      }
    }
  });

  it("E3: in the reconcile, a month paid after the period (inside its payment window) is timing, not 'no charge found'", async () => {
    const p = await page(FINANCE, "/service?id=late&month=2026-11&rec_from=2026-10&rec_to=2026-11&rec_amount=0");
    const line = (k: string) => new RegExp(`data-line="${k}" data-amount="([^"]+)"`).exec(p.body)?.[1];
    assert.equal(line("no-charge"), undefined, "October was paid (Dec 2), not uncharged");
    assert.equal(line("not-yet-charged"), "-2000.00", "October (paid Dec 2) and November (not paid yet): both billed after Nov 30");
    assert.match(p.body, /Oct 2026 paid Dec 2/);
    assert.equal(line("cash"), "0.00");
    assert.equal(line("unexplained"), "0.00");
  });

  it("E4: the reconcile figure is parsed strictly (accounting negatives too), and its months are bounded", async () => {
    const base = "/service?id=late&month=2026-11&rec_from=2026-10&rec_to=2026-11";
    const yours = async (amount: string) => {
      const p = await page(FINANCE, `${base}&rec_amount=${encodeURIComponent(amount)}`);
      return { figure: /data-line="yours" data-amount="([^"]+)"/.exec(p.body)?.[1], error: /data-rec-error="([^"]*)"/.exec(p.body)?.[1] };
    };
    for (const [typed, want] of [["$1,234.56", "1234.56"], ["1234.56", "1234.56"], ["-1,234.56", "-1234.56"], ["(1,234.56)", "-1234.56"]]) {
      assert.deepEqual(await yours(typed), { figure: want, error: undefined }, typed);
    }
    for (const typed of ["1,2,3", "1 000 0", "$-5", "12.345", "abc"]) {
      const r = await yours(typed);
      assert.equal(r.figure, undefined, `${typed}: no bridge`);
      assert.match(r.error ?? "", /amount/i, `${typed}: a clear error`);
    }
    const early = await page(FINANCE, "/service?id=late&month=2026-11&rec_from=2026-01&rec_to=2026-11&rec_amount=0");
    assert.match(/data-rec-error="([^"]*)"/.exec(early.body)?.[1] ?? "", /no data before/i);
    assert.ok(!early.body.includes('data-line="yours"'));
    const long = await page(FINANCE, "/service?id=late&month=2026-11&rec_from=2023-01&rec_to=2026-11&rec_amount=0");
    assert.match(/data-rec-error="([^"]*)"/.exec(long.body)?.[1] ?? "", /36 months/);
  });

  it("E5: a service named like a private field (Card fees) does not break a non-admin's overview export", async () => {
    for (const q of ["month=2026-11", "month=2026-11&basis=cash&span=3"]) {
      const x = await get(FINANCE, `/export/overview?${q}`);
      assert.equal(x.status, 200, q);
      const book = readXlsx(x.bytes);
      assert.ok(texts(book.sheets.flat()).includes("Card fees"), `${q}: the service is in the export by its name`);
    }
  });

  /**
   * Two layers keep a card's name out of a non-admin's export: v2's rollup takes card nodes out of a service's lines
   * (rollup.ts PAYMENT_KINDS), and the export guard replaces a card-kind line's name (export.ts forViewer). This test
   * holds with either layer alone. Mutation-checked: with PAYMENT_KINDS emptied the admin's export names "Ops card" and
   * this still passes (forViewer alone); emptied AND forViewer's replacement removed, it fails.
   */
  it("E6: a card-kind line's name never reaches a non-admin's export, even when the model carries it", async () => {
    const path = "/export/service?id=card-fees&month=2026-11";
    const ad = readXlsx((await get(ADMIN, path)).bytes);
    const x = await get(FINANCE, path);
    assert.equal(x.status, 200);
    const fi = readXlsx(x.bytes);
    assert.ok(!Object.values(fi.files).join("\n").includes("Ops card"), "the card's name is not in the non-admin's file");
    const c = new TextDecoder().decode((await get(FINANCE, `${path}&format=csv`)).bytes);
    assert.ok(!c.includes("Ops card"), "nor in the CSV");
    // The row is cut, not dropped: the same lines as the admin's, and where the admin's names the card, the placeholder.
    const lines = (b: typeof ad) => b.sheets[0].length;
    assert.equal(lines(fi), lines(ad));
    if (texts(ad.sheets.flat()).includes("Ops card")) assert.ok(texts(fi.sheets.flat()).includes(CARD_PLACEHOLDER));
  });
});
