import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { burnPerDay, hourIso, hoursLeft, nextReset, startOfUtcWeek, windowSum } from "../src/forecast.ts";

describe("burnPerDay", () => {
  it("takes the max of 24 h spend and the 7 day daily average", () => {
    assert.equal(burnPerDay(100, 140), 100);
    assert.equal(burnPerDay(10, 140), 20);
  });
  it("uses whichever side is known", () => {
    assert.equal(burnPerDay(null, 70), 10);
    assert.equal(burnPerDay(30, null), 30);
  });
  it("is null when nothing is known", () => {
    assert.equal(burnPerDay(null, null), null);
  });
  it("treats negative spend as zero", () => {
    assert.equal(burnPerDay(-5, null), 0);
  });
});

describe("hoursLeft", () => {
  it("is remaining / burn * 24", () => {
    assert.equal(hoursLeft(50, 100), 12);
  });
  it("is 0 when nothing is left", () => {
    assert.equal(hoursLeft(0, 10), 0);
    assert.equal(hoursLeft(-3, null), 0);
  });
  it("is null with no burn or unknown remaining", () => {
    assert.equal(hoursLeft(50, 0), null);
    assert.equal(hoursLeft(50, null), null);
    assert.equal(hoursLeft(null, 10), null);
  });
});

describe("windowSum", () => {
  const day = (iso: string, value: number) => ({ start: new Date(iso), value });
  it("counts a partial current day in full and a past day by overlap", () => {
    const now = new Date("2026-12-09T06:00:00Z"); // 25% into today
    const b = [day("2026-12-08T00:00:00Z", 100), day("2026-12-09T00:00:00Z", 10)];
    // last 24 h = today (all 10) + 75% of yesterday
    assert.equal(windowSum(b, new Date(now.getTime() - 86_400_000), now), 85);
  });
  it("ignores buckets outside the window", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    const b = [day("2026-12-01T00:00:00Z", 999), day("2026-12-09T00:00:00Z", 5)];
    assert.equal(windowSum(b, new Date("2026-12-09T00:00:00Z"), now), 5);
  });
  it("ignores a bucket that starts after now", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    assert.equal(windowSum([day("2026-12-10T00:00:00Z", 50)], new Date(0), now), 0);
  });
});

describe("nextReset", () => {
  const now = new Date("2026-12-09T17:05:00Z"); // Wednesday
  it("daily = next UTC midnight", () => assert.equal(nextReset("daily", now).toISOString(), "2026-12-10T00:00:00.000Z"));
  it("weekly = next Monday UTC", () => assert.equal(nextReset("weekly", now).toISOString(), "2026-12-14T00:00:00.000Z"));
  it("monthly = first of next month UTC, across a year end", () => assert.equal(nextReset("monthly", now).toISOString(), "2027-01-01T00:00:00.000Z"));
  it("week starts Monday", () => assert.equal(startOfUtcWeek(new Date("2026-12-13T23:00:00Z")).toISOString(), "2026-12-07T00:00:00.000Z"));
});

describe("hourIso", () => {
  it("floors to the hour", () => assert.equal(hourIso(new Date("2026-12-09T17:59:59Z")), "2026-12-09T17:00:00.000Z"));
});
