// Unit tests for the Sales Target rules (no database, no server).
// Run: npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseDay, periodRange, daysInclusive, rangesOverlap, parseTargetInput, computeProgress, istToday,
  isoWeekKey, fyQuarterKey, periodKeyOf, periodLabelOf,
} from "../../src/modules/salesTarget/salesTarget.rules";

const throws400 = (fn: () => unknown, re?: RegExp, status = 400) =>
  assert.throws(fn, (e: any) => {
    assert.equal(e.name, "ServiceError");
    assert.equal(e.status, status);
    if (re) assert.match(e.message, re);
    return true;
  });

const base = { name: "Dec target", periodType: "monthly", startDate: "2026-12-01", endDate: "2026-12-31", targetAmount: 100000 };

// ── Dates (F14 leap year, F15 month end, F16 IST boundary) ───────────────
test("U1 parseDay accepts real days and refuses impossible ones (leap years)", () => {
  assert.equal(parseDay("2028-02-29", "d"), "2028-02-29");
  throws400(() => parseDay("2026-02-29", "d"), /real date/);
  throws400(() => parseDay("2026-02-30", "d"), /real date/);
  throws400(() => parseDay("2026-13-01", "d"));
  throws400(() => parseDay("01-12-2026", "d"), /YYYY-MM-DD/);
});

test("U2 periodRange: months end on their last day (28/29/30/31), quarters and years", () => {
  assert.deepEqual(periodRange("monthly", "2026-02"), { startDate: "2026-02-01", endDate: "2026-02-28" });
  assert.deepEqual(periodRange("monthly", "2028-02"), { startDate: "2028-02-01", endDate: "2028-02-29" });
  assert.deepEqual(periodRange("monthly", "2026-04"), { startDate: "2026-04-01", endDate: "2026-04-30" });
  assert.deepEqual(periodRange("monthly", "2026-12"), { startDate: "2026-12-01", endDate: "2026-12-31" });
  // Financial-year quarters (spec): Q1 = Apr–Jun, …, Q4 = Jan–Mar of the next calendar year.
  assert.deepEqual(periodRange("quarterly", "2026-q1"), { startDate: "2026-04-01", endDate: "2026-06-30" });
  assert.deepEqual(periodRange("quarterly", "2026-Q3"), { startDate: "2026-10-01", endDate: "2026-12-31" });
  assert.deepEqual(periodRange("quarterly", "2026-Q4"), { startDate: "2027-01-01", endDate: "2027-03-31" });
  assert.deepEqual(periodRange("quarterly", "FY2027-Q4"), { startDate: "2028-01-01", endDate: "2028-03-31" });
  assert.deepEqual(periodRange("yearly", "2028"), { startDate: "2028-01-01", endDate: "2028-12-31" });
  throws400(() => periodRange("monthly", "2026-13"));
  throws400(() => periodRange("quarterly", "2026-Q5"));
  throws400(() => periodRange("custom", "x"), /startDate and endDate/);
});

test("U3 daysInclusive and overlap are inclusive of both ends", () => {
  assert.equal(daysInclusive("2026-12-01", "2026-12-01"), 1);
  assert.equal(daysInclusive("2026-12-01", "2026-12-31"), 31);
  assert.equal(daysInclusive("2028-01-01", "2028-12-31"), 366);
  assert.equal(rangesOverlap({ startDate: "2026-12-01", endDate: "2026-12-31" }, { startDate: "2026-12-31", endDate: "2027-01-31" }), true);
  assert.equal(rangesOverlap({ startDate: "2026-12-01", endDate: "2026-12-31" }, { startDate: "2027-01-01", endDate: "2027-01-31" }), false);
});

test("U4 istToday uses India time (18:45 UTC on 31 Dec is already 1 Jan in IST)", () => {
  assert.equal(istToday(new Date("2026-12-31T18:45:00Z")), "2027-01-01");
  assert.equal(istToday(new Date("2026-12-31T18:15:00Z")), "2026-12-31");
});

// ── Input validation (B10-B14, F6, F7) ───────────────────────────────────
test("U5 a valid amount target; type is derived from what is set", () => {
  const t = parseTargetInput(base);
  assert.equal(t.targetType, "amount");
  assert.equal(t.targetOrderCount, null);
  assert.equal(parseTargetInput({ ...base, targetAmount: undefined, targetOrderCount: 10 }).targetType, "orders");
  assert.equal(parseTargetInput({ ...base, targetOrderCount: 10 }).targetType, "both");
});

test("U6 period key instead of dates", () => {
  const t = parseTargetInput({ name: "Q", periodType: "quarterly", period: "2026-Q4", targetOrderCount: 5 });
  assert.equal(t.startDate, "2027-01-01");
  assert.equal(t.endDate, "2027-03-31");
});

test("U7 validation: name, negative values, dates, nothing to measure", () => {
  throws400(() => parseTargetInput({ ...base, name: "  " }), /name is required/);
  throws400(() => parseTargetInput({ ...base, targetAmount: -1 }), /cannot be negative/);
  throws400(() => parseTargetInput({ ...base, targetOrderCount: -2 }), /cannot be negative/);
  throws400(() => parseTargetInput({ ...base, targetOrderCount: 1.5 }), /whole number/);
  throws400(() => parseTargetInput({ ...base, startDate: "2026-12-40" }), /real date|YYYY-MM-DD/);
  throws400(() => parseTargetInput({ ...base, startDate: "2026-12-10", endDate: "2026-12-09" }), /on or after/);
  throws400(() => parseTargetInput({ ...base, targetAmount: 0 }), /Set a target sales amount/); // F6: 0 alone measures nothing
  throws400(() => parseTargetInput({ name: "x", periodType: "custom", targetAmount: 5 }), /required/);
});

test("U8 edits merge over the current target", () => {
  const current = parseTargetInput(base);
  const next = parseTargetInput({ targetAmount: 150000 }, current);
  assert.equal(next.targetAmount, 150000);
  assert.equal(next.name, "Dec target");
  assert.equal(next.startDate, "2026-12-01");
  const zeroed = parseTargetInput({ targetAmount: 0, targetOrderCount: 3 }, current);
  assert.equal(zeroed.targetType, "orders");
});

// ── Achievement & status (F1-F13) ────────────────────────────────────────
const dec = { targetAmount: 100000, targetOrderCount: 10, startDate: "2026-12-01", endDate: "2026-12-31" };

test("U9 zero, partial, 50%, 100% and over-achievement", () => {
  const zero = computeProgress(dec, { amount: 0, orders: 0 }, "2026-12-15");
  assert.equal(zero.amountPercent, 0);
  assert.equal(zero.remainingAmount, 100000);
  const half = computeProgress(dec, { amount: 50000, orders: 5 }, "2026-12-15");
  assert.equal(half.amountPercent, 50);
  assert.equal(half.orderPercent, 50);
  assert.equal(half.remainingOrders, 5);
  const full = computeProgress(dec, { amount: 100000, orders: 10 }, "2026-12-15");
  assert.equal(full.status, "achieved");
  assert.equal(full.remainingAmount, 0);
  const over = computeProgress(dec, { amount: 130000, orders: 12 }, "2026-12-15");
  assert.equal(over.amountPercent, 130);
  assert.equal(over.remainingAmount, 0, "remaining never goes below 0");
  assert.equal(over.remainingOrders, 0);
});

test("U10 achieved needs EVERY measured metric (amount done, orders not → not achieved)", () => {
  const p = computeProgress(dec, { amount: 120000, orders: 4 }, "2026-12-15");
  assert.notEqual(p.status, "achieved");
  assert.equal(p.progressPercent, 40);
});

test("U11 a metric that isn't measured has null percent / remaining", () => {
  const p = computeProgress({ ...dec, targetOrderCount: null }, { amount: 10000, orders: 3 }, "2026-12-15");
  assert.equal(p.orderPercent, null);
  assert.equal(p.remainingOrders, null);
  assert.equal(p.achievedOrders, 3);
});

test("U12 future period → Not Started; ended and short → Overdue; ended and met → Achieved", () => {
  assert.equal(computeProgress(dec, { amount: 0, orders: 0 }, "2026-11-30").status, "not_started");
  const ended = computeProgress(dec, { amount: 90000, orders: 10 }, "2027-01-02");
  assert.equal(ended.status, "overdue");
  assert.equal(ended.daysRemaining, 0);
  assert.equal(computeProgress(dec, { amount: 100000, orders: 10 }, "2027-01-02").status, "achieved");
});

test("U13 On Track / In Progress / At Risk follow expected progress", () => {
  // 16 Dec: 16 of 31 days → expected 51.61%
  assert.equal(computeProgress(dec, { amount: 60000, orders: 6 }, "2026-12-16").status, "on_track");
  assert.equal(computeProgress(dec, { amount: 45000, orders: 5 }, "2026-12-16").status, "in_progress"); // ≥ 80% of expected
  assert.equal(computeProgress(dec, { amount: 10000, orders: 1 }, "2026-12-16").status, "at_risk");
  // First days of the period: nobody is At Risk yet.
  assert.equal(computeProgress(dec, { amount: 0, orders: 0 }, "2026-12-02").status, "in_progress");
});

test("U14 days: total, elapsed, remaining (month end, inclusive)", () => {
  const p = computeProgress(dec, { amount: 0, orders: 0 }, "2026-12-31");
  assert.equal(p.daysTotal, 31);
  assert.equal(p.daysElapsed, 31);
  assert.equal(p.daysRemaining, 1, "the last day itself still counts");
  const leap = computeProgress({ ...dec, startDate: "2028-02-01", endDate: "2028-02-29" }, { amount: 0, orders: 0 }, "2028-02-29");
  assert.equal(leap.daysTotal, 29);
});

test("U15 a cancelled target is Cancelled whatever its numbers", () => {
  assert.equal(computeProgress({ ...dec, status: "cancelled" }, { amount: 999999, orders: 99 }, "2026-12-15").status, "cancelled");
});

test("U20 weekly targets: ISO weeks run Monday to Sunday", () => {
  assert.deepEqual(periodRange("weekly", "2026-W51"), { startDate: "2026-12-14", endDate: "2026-12-20" });
  assert.deepEqual(periodRange("weekly", "2026-w1"), { startDate: "2025-12-29", endDate: "2026-01-04" }); // week 1 holds 4 Jan
  assert.deepEqual(periodRange("weekly", "2026-W53"), { startDate: "2026-12-28", endDate: "2027-01-03" });
  throws400(() => periodRange("weekly", "2025-W53")); // 2025 has 52 weeks
  throws400(() => periodRange("weekly", "2026-12"));
  assert.equal(isoWeekKey("2026-12-20"), "2026-W51");
  assert.equal(isoWeekKey("2027-01-01"), "2026-W53");
  const w = parseTargetInput({ name: "W", periodType: "weekly", period: "2026-W51", targetAmount: 100 });
  assert.equal(w.startDate, "2026-12-14");
  assert.equal(parseTargetInput({ name: "W", periodType: "weekly", startDate: "2026-12-14", endDate: "2026-12-20", targetAmount: 1 }).endDate, "2026-12-20");
  throws400(() => parseTargetInput({ name: "W", periodType: "weekly", startDate: "2026-12-15", endDate: "2026-12-21", targetAmount: 1 }), /Monday to Sunday/);
  throws400(() => parseTargetInput({ name: "W", periodType: "weekly", startDate: "2026-12-14", endDate: "2026-12-27", targetAmount: 1 }), /Monday to Sunday/);
});

test("U21 period keys and labels", () => {
  assert.equal(fyQuarterKey("2026-04-01"), "2026-Q1");
  assert.equal(fyQuarterKey("2026-12-15"), "2026-Q3");
  assert.equal(fyQuarterKey("2027-02-10"), "2026-Q4");
  assert.equal(periodKeyOf("weekly", "2026-12-14"), "2026-W51");
  assert.equal(periodKeyOf("quarterly", "2027-01-01"), "2026-Q4");
  assert.equal(periodKeyOf("custom", "2027-01-01"), null);
  assert.equal(periodLabelOf("weekly", "2026-12-14", "2026-12-20"), "14–20 Dec 2026");
  assert.equal(periodLabelOf("weekly", "2026-12-28", "2027-01-03"), "28 Dec 2026 – 3 Jan 2027");
  assert.equal(periodLabelOf("monthly", "2026-12-01", "2026-12-31"), "Dec 2026");
  assert.equal(periodLabelOf("quarterly", "2026-10-01", "2026-12-31"), "Q3 FY 2026-27 (Oct–Dec 2026)");
  assert.equal(periodLabelOf("quarterly", "2027-01-01", "2027-03-31"), "Q4 FY 2026-27 (Jan–Mar 2027)");
  assert.equal(periodLabelOf("yearly", "2026-01-01", "2026-12-31"), "2026");
  assert.equal(periodLabelOf("custom", "2026-12-01", "2027-01-15"), "1 Dec 2026 – 15 Jan 2027");
});
