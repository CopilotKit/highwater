import { fmtDay } from "../../time.ts";
import { changeOf, list, type ListSpec } from "../table.ts";
import { cardMark, generatedAt, type Export, type ExportColumn, type ExportRow, type ExportTable } from "../export.ts";
import { dayRange } from "./html.ts";
import { cap, kindMany, kindOne, monthName, spanMonths, type AdminOverview, type OverviewV2, type ServiceV2 } from "./model.ts";
import type { CardPeopleSection } from "./card-people.ts";
import type { AccrualBasis, Bridge, MonthEnd } from "./month-end.ts";
import { BASIS_WORD, CHILDREN, COST_WORD, GRAIN_WORD, ROOTS, SERVICES } from "./views.ts";

/**
 * The exports of the overview, a service drill-down and the month-end page: the tables each page shows, cut the same way
 * (its period, span, Accrued/Cash basis and sort), every row of them (a page caps long lists; an export has all of them).
 * Pure: no I/O. What a non-admin may have is decided after, by export.ts forViewer.
 */

/** "Nov 1–30, 2026", "Sep 1 – Nov 30, 2026", "Dec 1, 2025 – Nov 30, 2026". */
export function periodText(from: string, to: string): string {
  if (from.slice(0, 4) !== to.slice(0, 4)) return `${fmtDay(from)}, ${from.slice(0, 4)} – ${fmtDay(to)}, ${to.slice(0, 4)}`;
  return `${dayRange(from, to)}, ${to.slice(0, 4)}`;
}

/** A list's rows in the page's sort, uncapped. */
function allRows<R>(url: URL, spec: ListSpec<R>, rows: readonly R[]): R[] {
  const u = new URL(url.toString());
  u.searchParams.set(`${spec.key}_all`, "1");
  return list(u, spec, rows).rows;
}

/** A change as a percentage number, or null when there is nothing to compare with (new, or no data before). */
const changePct = (now: number, before: number, gap: string | null): number | null => {
  const c = gap ? null : changeOf(now, before);
  return c == null || !Number.isFinite(c) ? null : Math.round(c * 1000) / 10;
};

const ACCRUED_TABLES = "Accrued: spend on the day it happened, net of discounts, as the page's tables count it";

/** "$1,000": the threshold in words. */
const usdWhole = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

const BASIS_TEXT: Record<AccrualBasis, string> = { provider: "Provider-reported", estimate: "Estimate (true up to the invoice)", card: "Card charges (cash)", invoice: "Invoices (cash)" };

/**
 * The month-end export. `base`: the dashboard's public URL (web.public_url; "" makes the links relative). An admin's
 * export (its MonthEnd carries charge ids, month-end.ts) has an admin-only Receipts column: the dashboard's receipt URLs,
 * which open only for a signed-in admin, never a Brex link or a receipt. forViewer drops it for anyone else.
 */
export function monthEndExport(me: MonthEnd, now: Date, timeZone: string, base = ""): Export {
  const month = `${monthName(me.month)} ${me.month.slice(0, 4)}`;
  const receiptUrl = (id: string) => `${base}/receipt?close=${me.month.slice(0, 7)}&id=${encodeURIComponent(id)}`;
  const receipts = (r: MonthEnd["rows"][number]) => [...r.charges.flatMap((c) => c.ids ?? []), ...(r.cardCharges ?? []).map((c) => c.id)].map(receiptUrl).join("\n");
  const columns: ExportColumn[] = [
    { key: "name", label: "Service" },
    { key: "basis", label: "Basis" },
    { key: "usage", label: `Usage in ${month}`, money: true },
    { key: "charged", label: `Charged so far (as of ${fmtDay(me.asOf)}, ${me.asOf.slice(0, 4)})`, money: true },
    { key: "accrue", label: "To accrue", money: true },
    { key: "above", label: `Above threshold (${usdWhole(me.threshold)})` },
    { key: "always", label: "Always accrue" },
    { key: "credit", label: "Prepaid / credits (not netted)", money: true },
    { key: "prepaid", label: "Prepaid credits" },
    { key: "bought", label: `Credits bought in ${month}`, money: true },
    { key: "used", label: `Credits used in ${month} (vendor-reported)`, money: true },
    { key: "balance", label: `Credit balance at ${fmtDay(me.end)}, ${me.end.slice(0, 4)}`, money: true },
    { key: "charges", label: "Charges that pay it (posted day and amount)" },
    { key: "until", label: "Charges for it can post until" },
    { key: "note", label: "Note" },
    { key: "receipts", label: "Brex receipts (open signed in as an admin)", admin: true },
  ];
  // Every row: those counted in the total first, then those under the threshold (listed apart on the page).
  const rows: ExportRow[] = [...me.rows, ...me.below].map((r) => ({
    receipts: receipts(r),
    name: r.name,
    basis: BASIS_TEXT[r.basis],
    usage: r.usage,
    charged: r.charged,
    accrue: r.accrue,
    above: r.aboveThreshold ? "Yes" : "No",
    always: r.always ? "Yes" : "No",
    credit: r.credit || null,
    prepaid: r.prepaid ? "Yes" : "No",
    bought: r.prepaid ? r.prepaid.bought : null,
    used: r.prepaid ? (r.prepaid.used ?? "not reported by vendor") : null,
    balance: r.prepaid ? r.prepaid.balance : null,
    charges: r.prepaid ? "its charges buy credits (Credits bought)" : r.basis === "card" || r.basis === "invoice" ? "its charges are its spend" : r.charges.map((c) => `${fmtDay(c.day)} ${c.amount.toFixed(2)}${c.of != null ? ` (part of ${c.of.toFixed(2)})` : ""}`).join("; ") || "none yet",
    until: r.postsUntil ? `${fmtDay(r.postsUntil)}, ${r.postsUntil.slice(0, 4)}` : "",
    note: r.note ?? "",
  }));
  return {
    file: `highwater-month-end-${me.month.slice(0, 7)}`,
    period: `${periodText(me.month, me.end)} (month-end ${fmtDay(me.end)}, ${me.end.slice(0, 4)})`,
    generated: generatedAt(now, timeZone),
    tables: [
      {
        name: "Unbilled accruals",
        title: "Unbilled accruals",
        mode: `Accrued usage against the charges that pay it, posted through ${fmtDay(me.asOf)}, ${me.asOf.slice(0, 4)} (each charge settles the oldest unpaid month first)`,
        notes: [
          "Basis: an estimate is priced by highwater from the vendor's usage: true it up to the vendor's invoice.",
          "Prepaid credits (marked by an admin): the service's charges are credit purchases, not spend. Balance = purchases minus vendor-reported usage, carried forward; where the vendor reports no usage, the balance is purchases only.",
          `Accruals under ${usdWhole(me.threshold)} (Above threshold: No) are left out of the total, unless marked Always accrue: ${me.below.length} ${me.below.length === 1 ? "service" : "services"}, ${me.belowTotals.accrue.toFixed(2)} to accrue.`,
        ],
        columns,
        rows,
        total: { name: "Total", basis: "", usage: me.totals.usage, charged: me.totals.charged, accrue: me.totals.accrue, credit: me.totals.credit },
      },
    ],
  };
}

export function overviewExport(m: OverviewV2, url: URL, now: Date, timeZone: string): Export {
  const months = spanMonths(m.covers);
  const spanned = m.covers.span > 1;
  const columns: ExportColumn[] = [
    { key: "name", label: "Service" },
    { key: "source", label: "Source" },
    { key: "total", label: spanned ? `Total ${dayRange(m.covers.from, m.covers.to)}` : dayRange(m.cal.m0, m.cal.end), money: true },
    { key: "before", label: `Before (${dayRange(m.covers.prior.from, m.covers.prior.to)})`, money: true },
    { key: "change", label: "Change %" },
    ...months.map((x): ExportColumn => ({ key: `m:${x}`, label: monthName(x), money: true })),
    ...(m.showBudget ? [{ key: "budget", label: "Month budget used %" }] : []),
    { key: "status", label: "Status" },
  ];
  const rows = allRows(url, SERVICES, m.services).map((s): ExportRow => ({
    name: s.name,
    source: COST_WORD[s.costType] ?? s.costType,
    total: s.total,
    before: s.before,
    change: changePct(s.total, s.before, s.gap),
    ...Object.fromEntries(months.map((x, i) => [`m:${x}`, s.months[i]?.gap && s.months[i]?.total === 0 ? null : (s.months[i]?.total ?? null)])),
    budget: s.budget ? Math.round(s.budget.used * 1000) / 10 : null,
    status: s.status.text,
  }));
  const ch = m.chart;
  const chartTable: ExportTable = {
    name: "Chart",
    title: `${GRAIN_WORD[ch.grain]} spend by service`,
    mode: `${BASIS_WORD[ch.basis]}${ch.basis === "cash" ? ": card charges and invoices on their posted day" : ": spend on the day it happened"}`,
    ...(ch.basis === "cash" && ch.paidLater.length ? { notes: [`Paid later (usage in the period, bill not yet charged): ${ch.paidLater.map((p) => `${p.name} ${p.amount.toFixed(2)}`).join(", ")}`] } : {}),
    columns: [{ key: "bucket", label: ch.grain === "day" ? "Day" : ch.grain === "week" ? "Week of" : "Month" }, { key: "from", label: "From" }, { key: "to", label: "To" }, ...ch.keys.map((k, i): ExportColumn => ({ key: `s${i}`, label: k.name, money: true })), { key: "total", label: "Total", money: true }],
    rows: ch.buckets.map((b) => ({ bucket: ch.grain === "month" ? `${monthName(b.from)} ${b.from.slice(0, 4)}` : fmtDay(b.from), from: b.from, to: b.to, ...Object.fromEntries(b.values.map((v, i) => [`s${i}`, v])), total: b.values.reduce((t, v) => t + v, 0) })),
  };
  return {
    file: `highwater-overview-${m.cal.m0.slice(0, 7)}${spanned ? `-${m.covers.span}mo` : ""}`,
    period: `${periodText(m.covers.from, m.covers.to)}${m.cal.partial ? " (so far)" : ""}`,
    generated: generatedAt(now, timeZone),
    tables: [
      { name: "Services", title: "Spend by service", mode: m.view.basis === "cash" ? `${ACCRUED_TABLES} (the table stays accrued under Cash; the Chart sheet is Cash (as charged))` : ACCRUED_TABLES, columns, rows },
      chartTable,
      ...(m.admin ? adminTables(m.admin) : []),
    ],
  };
}

/** The overview's admin-only parts, as an admin sees them. Admin only: never in a non-admin's export (forViewer). */
function adminTables(a: AdminOverview): ExportTable[] {
  const out: ExportTable[] = [];
  if (a.excluded)
    out.push({
      name: "Excluded",
      title: "Excluded: not counted in any total",
      mode: ACCRUED_TABLES,
      admin: true,
      columns: [{ key: "reason", label: "Reason" }, { key: "item", label: "Item" }, { key: "total", label: "Total", money: true }],
      rows: a.excluded.reasons.flatMap((r) => r.items.map((i) => ({ reason: r.reason, item: i.name, total: i.total }))),
      total: { reason: "Total", item: "", total: a.excluded.total },
    });
  if (a.personal.length)
    out.push({
      name: "Personal-looking charges",
      title: "Personal-looking charges",
      mode: "Card charges on their posted day, excluded from spend",
      admin: true,
      columns: [
        { key: "holder", label: "Cardholder", admin: true },
        { key: "card", label: "Card", admin: true },
        { key: "day", label: "Day" },
        { key: "merchant", label: "Merchant" },
        { key: "why", label: "Why" },
        { key: "amount", label: "Amount", money: true },
      ],
      rows: a.personal.flatMap((g) => g.charges.map((c) => ({ holder: g.holder, card: [c.cardLast4 ? `••${c.cardLast4}` : "", c.card && c.card !== c.cardLast4 ? c.card : ""].filter(Boolean).join(" "), day: c.day, merchant: c.merchant, why: c.detail ?? "", amount: c.amount }))),
    });
  return out;
}

export function serviceExport(m: ServiceV2, bridge: Bridge | null, url: URL, now: Date, timeZone: string, people: CardPeopleSection | null = null): Export {
  const { cal } = m;
  const range = dayRange(cal.m0, cal.end);
  const spanCols = m.monthCols.length > 0;
  const earlier: ExportColumn[] = spanCols ? m.monthCols.map((x): ExportColumn => ({ key: `m:${x.month}`, label: monthName(x.month), money: true })) : [{ key: "last", label: monthName(cal.m1), money: true }];
  const earlierOf = (r: { lastMonth: number; months: number[] }) => (spanCols ? Object.fromEntries(m.monthCols.map((x, i) => [`m:${x.month}`, r.months[i] ?? 0])) : { last: r.lastMonth });
  const prior = cal.partial ? `vs ${dayRange(cal.m1, cal.prevEnd)}` : `vs ${monthName(cal.m1)}`;
  const rootOne = m.rootKind ? kindOne(m.rootKind) : "contributor";
  const tables: ExportTable[] = [
    {
      name: `By ${rootOne}`,
      title: `${m.service.name} by ${rootOne}`,
      mode: ACCRUED_TABLES,
      columns: [{ key: "name", label: cap(rootOne) }, { key: "kind", label: "Kind" }, { key: "mtd", label: range, money: true }, { key: "share", label: "Share %" }, { key: "prev", label: prior, money: true }, { key: "change", label: "Change %" }, ...earlier, { key: "last_seen", label: "Last spent" }],
      rows: allRows(url, ROOTS(m.rootKind ? kindMany(m.rootKind) : "contributors"), m.roots).map((r) => ({
        name: r.name,
        _card: cardMark(r.kind),
        kind: kindOne(r.kind),
        mtd: r.mtd,
        share: Math.round(r.share * 1000) / 10,
        prev: r.prevSame,
        change: changePct(r.mtd, r.prevSame, m.period.gap),
        ...earlierOf(r),
        last_seen: r.lastSeen ?? "",
      })),
    },
  ];
  if (m.childKind) {
    const childOne = kindOne(m.childKind);
    tables.push({
      name: `By ${childOne}`,
      title: `${m.service.name} by ${childOne}, across every ${rootOne}`,
      mode: ACCRUED_TABLES,
      columns: [{ key: "name", label: cap(childOne) }, { key: "mtd", label: range, money: true }, { key: "prev", label: prior, money: true }, { key: "change", label: "Change %" }, ...earlier, { key: "first_seen", label: "First seen" }],
      rows: allRows(url, CHILDREN(kindMany(m.childKind)), m.children).map((c) => ({ name: c.name, _card: cardMark(m.childKind), mtd: c.mtd, prev: c.prevSame, change: changePct(c.mtd, c.prevSame, m.period.gap), ...earlierOf(c), first_seen: c.firstSeen ?? "" })),
    });
  }
  if (m.chart) {
    const ch = m.chart;
    tables.push({
      name: "Chart",
      title: `${m.service.name}, ${GRAIN_WORD[ch.grain].toLowerCase()} spend`,
      mode: `${BASIS_WORD[ch.basis]}${ch.basis === "cash" ? ": card charges and invoices on their posted day" : ": spend on the day it happened"}`,
      columns: [{ key: "from", label: "From" }, { key: "to", label: "To" }, { key: "net", label: "Net", money: true }],
      rows: ch.buckets.map((b) => ({ from: b.from, to: b.to, net: b.values.reduce((t, v) => t + v, 0) })),
    });
  } else {
    tables.push({ name: "Daily", title: `${m.service.name}, daily spend`, mode: ACCRUED_TABLES, columns: [{ key: "day", label: "Day" }, { key: "net", label: "Net", money: true }, { key: "list", label: "List price", money: true }, { key: "flag", label: "Flag" }], rows: m.daily.map((d) => ({ day: d.day, net: d.net, list: d.list, flag: d.flagged ? "flagged" : "" })) });
  }
  if (people?.people.length) tables.push(peopleTable(people, m.service.name, periodText(m.covers.from, m.covers.to)));
  if (bridge) tables.push(bridgeTable(bridge));
  return { file: `highwater-${m.service.id.replace(/[^A-Za-z0-9._-]+/g, "-")}-${cal.m0.slice(0, 7)}`, period: `${periodText(m.covers.from, m.covers.to)}${cal.partial ? " (so far)" : ""}`, generated: generatedAt(now, timeZone), tables };
}

/** The service page's By person card (cardholder → card → line item). Admin only: never in a non-admin's export (forViewer). */
function peopleTable(s: CardPeopleSection, service: string, range: string): ExportTable {
  return {
    name: "By person",
    title: `${service} by person: the cards that pay it`,
    mode: "Card charges on their posted day",
    notes: [range],
    admin: true,
    columns: [
      { key: "holder", label: "Cardholder", admin: true },
      { key: "card", label: "Card", admin: true },
      { key: "item", label: "Line item" },
      { key: "charges", label: "Charges" },
      { key: "total", label: "Total", money: true },
    ],
    rows: s.people.flatMap((p) => p.cards.flatMap((c) => c.items.map((i) => ({ holder: p.holder, card: c.label, item: i.item ?? "(not recorded)", charges: i.charges, total: i.total })))),
    total: { holder: "Total", card: "", item: "", charges: s.charges, total: s.total },
  };
}

function bridgeTable(b: Bridge): ExportTable {
  const KIND: Record<Bridge["months"][number]["kind"], string> = { billed: "billed in the period", after: "billed after the period", none: "no charge found", cash: "counted from its charges" };
  return {
    name: "Reconcile",
    title: `Reconcile ${b.service.name}: highwater to your figure`,
    mode: "From accrued usage to cash (charges posted in the period), then to your figure",
    notes: [`Your period: ${periodText(b.from, b.to)}`],
    columns: [{ key: "line", label: "Line" }, { key: "amount", label: "Amount", money: true }, { key: "detail", label: "What it is" }],
    rows: [
      ...b.lines.map((l) => ({ line: l.label, amount: l.amount, detail: l.detail })),
      ...(b.excluded ? [{ line: "Memo: usage an exclusion rule kept out (in neither number)", amount: b.excluded, detail: "" }] : []),
      { line: "", amount: null, detail: "" },
      { line: "By usage month", amount: null, detail: "usage; charges that pay it, posted in the period" },
      ...b.months.map((x) => ({ line: `${monthName(x.month)} ${x.month.slice(0, 4)}`, amount: x.usage, detail: `${KIND[x.kind]}${x.paidDays.length ? `: ${x.paid.toFixed(2)} on ${x.paidDays.map(fmtDay).join(", ")}` : ""}${x.paidAfter.length ? `: paid ${x.paidAfter.map(fmtDay).join(", ")}` : ""}` })),
    ],
  };
}
