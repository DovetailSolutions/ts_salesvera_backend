import { test } from "node:test";
import assert from "node:assert/strict";
import {
  changePercent, confirmedConversion, daysInclusive, parseStuckDays, previousPeriod, trendBucket,
} from "../../src/modules/lead/lead.insights.rules";
import { parseListFilters } from "../../src/modules/lead/lead.validation";

test("conversion counts only won leads with a live order, one decimal", () => {
  // Amit's team: 106 won, of which 5 cancelled + 3 without order → 98 live of 132.
  assert.equal(confirmedConversion(98, 132), 74.2);
  assert.equal(confirmedConversion(0, 0), 0);
  assert.equal(confirmedConversion(1, 3), 33.3);
});

test("previous period has the same length and ends the day before", () => {
  assert.deepEqual(previousPeriod("2026-12-01", "2026-12-31"), { from: "2026-10-31", to: "2026-11-30", days: 31 });
  assert.deepEqual(previousPeriod("2026-12-20", "2026-12-20"), { from: "2026-12-19", to: "2026-12-19", days: 1 });
  // crosses a year and a leap day
  assert.deepEqual(previousPeriod("2028-03-01", "2028-03-10"), { from: "2028-02-20", to: "2028-02-29", days: 10 });
});

test("no previous period for an open or reversed range", () => {
  assert.equal(previousPeriod(null, "2026-12-31"), null);
  assert.equal(previousPeriod("2026-12-01", null), null);
  assert.equal(previousPeriod(null, null), null);
  assert.equal(previousPeriod("2026-12-31", "2026-12-01"), null);
});

test("trend is daily up to 62 days, weekly beyond", () => {
  assert.equal(daysInclusive("2026-12-01", "2026-12-31"), 31);
  assert.equal(trendBucket("2026-11-01", "2027-01-01"), "day"); // 62 days
  assert.equal(trendBucket("2026-11-01", "2027-01-02"), "week"); // 63 days
});

test("stuck days: absent → off, whole 1–365 → on, anything else invalid", () => {
  assert.equal(parseStuckDays(undefined), null);
  assert.equal(parseStuckDays(""), null);
  assert.equal(parseStuckDays("7"), 7);
  assert.equal(parseStuckDays(365), 365);
  for (const bad of ["0", "-1", "1.5", "abc", "366"]) assert.equal(parseStuckDays(bad), "invalid", bad);
});

test("list filters accept order and stuck drill-downs and refuse bad values", () => {
  const f = parseListFilters({ order: "cancelled", stuck: "7" });
  assert.equal(f.order, "cancelled");
  assert.equal(f.stuck, 7);
  assert.equal(parseListFilters({ order: "draft" }).order, "draft");
  assert.equal(parseListFilters({}).order, null);
  assert.equal(parseListFilters({}).stuck, null);
  assert.throws(() => parseListFilters({ order: "paid" }), /order must be/);
  assert.throws(() => parseListFilters({ stuck: "0" }), /stuck must be/);
});

test("change vs previous: null when nothing to compare", () => {
  assert.equal(changePercent(10, 8), 25);
  assert.equal(changePercent(6, 8), -25);
  assert.equal(changePercent(5, 0), null);
  assert.equal(changePercent(5, null), null);
});
