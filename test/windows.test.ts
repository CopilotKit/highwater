import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeRanges } from "../src/raw-store.ts";
import { clipToHistory, lookbackFrom, missingRanges, planFetch } from "../src/spend/windows.ts";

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
    assert.deepEqual(planFetch({ ...base, coverage: [], historyDays: 364 }).ranges, [{ from: "2025-12-13", to: "2026-12-12" }]);
    assert.deepEqual(clipToHistory([{ from: "2025-01-01", to: "2025-02-01" }], "2025-06-01"), []);
    // The clip is reported (for the collector to log); nothing is reported when no day was cut.
    assert.deepEqual(planFetch({ ...base, coverage: [], historyDays: 364 }).clipped, { from: "2025-11-01", historyFrom: "2025-12-13" });
    assert.equal(planFetch({ ...base, coverage: [], historyDays: 1000 }).clipped, undefined);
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
