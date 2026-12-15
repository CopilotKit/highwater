import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
