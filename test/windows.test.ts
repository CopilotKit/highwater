import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { awsCostExplorer } from "../src/connectors/aws-cost-explorer/index.ts";
import { brex } from "../src/connectors/brex/index.ts";
import { openai } from "../src/connectors/openai/index.ts";
import type { HistoryLimit } from "../src/connectors/types.ts";
import { mergeRanges } from "../src/raw-store.ts";
import { chunkRanges, clipToHistory, initialFrom, lookbackFrom, missingRanges, planFetch } from "../src/spend/windows.ts";

describe("fetch windows", () => {
  const base = { lookback: { days: 2 }, today: "2026-12-12", initialFrom: "2025-11-01" };

  it("nothing stored: the first read from backfill_from; a --backfill-from wins", () => {
    assert.deepEqual(planFetch({ ...base, coverage: [] }), { mode: "initial", hwm: null, ranges: [{ from: "2025-11-01", to: "2026-12-12" }] });
    assert.deepEqual(planFetch({ ...base, coverage: [], backfillFrom: "2026-10-01" }).ranges, [{ from: "2026-10-01", to: "2026-12-12" }]);
  });

  it("incremental from the high-water mark less the lookback; a --backfill-from adds only the gaps", () => {
    const coverage = [{ from: "2026-10-01", to: "2026-12-11" }];
    assert.deepEqual(planFetch({ ...base, coverage }), { mode: "incremental", hwm: "2026-12-11", ranges: [{ from: "2026-12-09", to: "2026-12-12" }] });
    assert.deepEqual(planFetch({ ...base, coverage, backfillFrom: "2025-11-01" }).ranges, [{ from: "2025-11-01", to: "2026-09-30" }, { from: "2026-12-09", to: "2026-12-12" }]);
    assert.deepEqual(planFetch({ ...base, coverage, backfillFrom: "2026-10-01" }).mode, "incremental");
    assert.deepEqual(planFetch({ ...base, coverage, refetchFrom: "2026-11-01" }), { mode: "refetch", hwm: "2026-12-11", ranges: [{ from: "2026-11-01", to: "2026-12-12" }] });
  });

  it("never asks a vendor for days before its history", () => {
    assert.deepEqual(planFetch({ ...base, coverage: [], history: { by: "vendor", days: 364 } }).ranges, [{ from: "2025-12-13", to: "2026-12-12" }]);
    assert.deepEqual(clipToHistory([{ from: "2025-01-01", to: "2025-02-01" }], "2025-06-01"), []);
    // The clip is reported (for the collector to log); nothing is reported when no day was cut.
    assert.deepEqual(planFetch({ ...base, coverage: [], history: { by: "vendor", days: 364 } }).clipped, { from: "2025-11-01", historyFrom: "2025-12-13" });
    assert.equal(planFetch({ ...base, coverage: [], history: { by: "vendor", days: 1000 } }).clipped, undefined);
  });

  it("a cap is a first-read depth only: it never clips a read", () => {
    assert.deepEqual(planFetch({ ...base, coverage: [], history: { by: "cap", days: 30, why: "test" } }).ranges, [{ from: "2025-11-01", to: "2026-12-12" }]);
  });

  it("the first day of a first read: a date, max (the history limit, also the default), or backfill_days ago", () => {
    const vendor = { by: "vendor" as const, days: 364 };
    const cap = { by: "cap" as const, days: 730, why: "test" };
    assert.equal(initialFrom({ backfill_from: null, backfill_days: null }, vendor, "2026-12-12"), "2025-12-13");
    assert.equal(initialFrom({ backfill_from: null, backfill_days: null }, cap, "2026-12-12"), "2024-12-12");
    assert.equal(initialFrom({ backfill_from: "max", backfill_days: 90 }, cap, "2026-12-12"), "2024-12-12");
    assert.equal(initialFrom({ backfill_from: null, backfill_days: 90 }, cap, "2026-12-12"), "2026-09-13");
    assert.equal(initialFrom({ backfill_from: "2025-11-01", backfill_days: 90 }, cap, "2026-12-12"), "2025-11-01");
  });

  it("the declared limits of real connectors: a vendor limit clips even an explicit date; a cap starts max at 730 days", () => {
    const today = "2026-12-12";
    const plan = (history: HistoryLimit, collect: { backfill_from: string | null; backfill_days: number | null }) =>
      planFetch({ lookback: { days: 2 }, coverage: [], today, initialFrom: initialFrom(collect, history, today), history });
    const none = { backfill_from: null, backfill_days: null };
    // OpenAI: vendor 364 days. max starts there; an explicit older date is clipped to it.
    assert.equal(plan(openai.describe.history, none).ranges[0].from, "2025-12-13");
    const clipped = plan(openai.describe.history, { backfill_from: "2024-01-01", backfill_days: null });
    assert.equal(clipped.ranges[0].from, "2025-12-13");
    assert.deepEqual(clipped.clipped, { from: "2024-01-01", historyFrom: "2025-12-13" });
    // AWS Cost Explorer: vendor 420 days.
    assert.equal(plan(awsCostExplorer.describe.history, { backfill_from: "2020-01-01", backfill_days: null }).ranges[0].from, "2025-10-18");
    // Brex: cap 730 days. max starts there; an explicit older date is not clipped.
    assert.equal(plan(brex.describe.history, none).ranges[0].from, "2024-12-12");
    assert.equal(plan(brex.describe.history, { backfill_from: "2020-01-01", backfill_days: null }).ranges[0].from, "2020-01-01");
  });

  it("a long read is cut into chunks of three calendar months, oldest first; a short one is left whole", () => {
    assert.deepEqual(chunkRanges([{ from: "2025-12-13", to: "2026-12-12" }]), [
      { from: "2025-12-13", to: "2026-02-28" },
      { from: "2026-03-01", to: "2026-05-31" },
      { from: "2026-06-01", to: "2026-08-31" },
      { from: "2026-09-01", to: "2026-11-30" },
      { from: "2026-12-01", to: "2026-12-12" },
    ]);
    assert.deepEqual(chunkRanges([{ from: "2026-10-01", to: "2026-12-12" }]), [{ from: "2026-10-01", to: "2026-12-12" }]);
    assert.deepEqual(chunkRanges([{ from: "2026-12-09", to: "2026-12-12" }]), [{ from: "2026-12-09", to: "2026-12-12" }]);
  });

  it("restating vendors read the month to date, and last month until it closes", () => {
    assert.equal(lookbackFrom({ days: 3, monthClose: 5 }, "2026-12-20", "2026-12-20"), "2026-12-01");
    assert.equal(lookbackFrom({ days: 3, monthClose: 5 }, "2027-01-03", "2027-01-03"), "2026-12-01");
  });

  it("a connector that marks only settled days read starts the day after its high-water mark", () => {
    assert.equal(lookbackFrom({ days: 0, fromNext: true }, "2026-12-15", "2026-12-17"), "2026-12-16");
    assert.equal(lookbackFrom({ days: 0, fromNext: true }, "2026-12-17", "2026-12-17"), "2026-12-17");
  });

  it("missing ranges and merged coverage", () => {
    assert.deepEqual(missingRanges([{ from: "2026-01-05", to: "2026-01-10" }, { from: "2026-01-15", to: "2026-01-20" }], "2026-01-01", "2026-01-25"), [
      { from: "2026-01-01", to: "2026-01-04" },
      { from: "2026-01-11", to: "2026-01-14" },
      { from: "2026-01-21", to: "2026-01-25" },
    ]);
    assert.deepEqual(missingRanges([{ from: "2026-01-01", to: "2026-01-31" }], "2026-01-01", "2026-01-31"), []);
    assert.deepEqual(mergeRanges([{ from: "2026-01-11", to: "2026-01-20" }, { from: "2026-01-01", to: "2026-01-10" }]), [{ from: "2026-01-01", to: "2026-01-20" }]);
  });
});
