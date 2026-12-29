import { test } from "node:test";
import assert from "node:assert/strict";
import { bucketKey, fillTrend, isJustStarted, pickMainTarget, targetForDay, trendWindow } from "../../src/modules/salesTarget/salesTarget.mine.rules";

// Neha Singh, 28 Dec 2026: a weekly target that started today, the December monthly one and the Q3 quarterly one.
const weekly = { id: 1060, periodType: "weekly", startDate: "2026-12-28", endDate: "2027-01-03" };
const monthly = { id: 224, periodType: "monthly", startDate: "2026-12-01", endDate: "2026-12-31" };
const quarterly = { id: 223, periodType: "quarterly", startDate: "2026-10-01", endDate: "2026-12-31" };
const team = { id: 228, periodType: "monthly", startDate: "2026-12-01", endDate: "2026-12-31", team: { label: "Amit's team" } };

test("main target: the running monthly one, not the newest weekly one", () => {
  assert.equal(pickMainTarget([weekly, monthly, quarterly])?.id, 224);
  assert.equal(pickMainTarget([weekly, quarterly])?.id, 223, "no monthly → the longest");
  assert.equal(pickMainTarget([team, weekly])?.id, 1060, "own targets before team targets");
  assert.equal(pickMainTarget([team])?.id, 228);
  assert.equal(pickMainTarget([]), null);
});

test("just started: only on a target's first day, never once it is reached or ended", () => {
  assert.equal(isJustStarted({ ...weekly, progressStatus: "at_risk" }, "2026-12-28"), true);
  assert.equal(isJustStarted({ ...weekly, progressStatus: "at_risk" }, "2026-12-29"), false);
  assert.equal(isJustStarted({ ...weekly, progressStatus: "achieved" }, "2026-12-28"), false);
  assert.equal(isJustStarted({ startDate: "2026-12-28", endDate: "2026-12-28", progressStatus: "at_risk" }, "2026-12-28"), false, "a one-day target is judged on its day");
});

test("an order is credited to the monthly target covering its day", () => {
  assert.equal(targetForDay([weekly, monthly, quarterly], "2026-12-23")?.id, 224);
  assert.equal(targetForDay([weekly, quarterly], "2026-12-29")?.id, 1060, "shortest when no monthly");
  assert.equal(targetForDay([team], "2026-12-23"), null, "never a team target");
  assert.equal(targetForDay([monthly], "2026-11-30"), null);
});

test("trend windows and buckets", () => {
  assert.deepEqual(trendWindow("day", "2026-12-28"), { from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(trendWindow("week", "2026-12-28"), { from: "2026-10-12", to: "2027-01-03" }); // 12 Mondays
  assert.deepEqual(trendWindow("month", "2026-12-28"), { from: "2026-01-01", to: "2026-12-31" });
  assert.equal(bucketKey("2026-12-31", "week"), "2026-12-28");
  assert.equal(bucketKey("2026-12-31", "month"), "2026-12-01");
});

test("trend fills empty days, leaves future days blank and adds the target pace", () => {
  const pts = fillTrend([{ bucket: "2026-12-02", amount: 500, orders: 1 }], "2026-12-01", "2026-12-31", "day", "2026-12-28", { ...monthly, targetAmount: 31000 });
  assert.equal(pts.length, 31);
  assert.deepEqual(pts[0], { bucket: "2026-12-01", amount: 0, orders: 0, pace: 1000 });
  assert.equal(pts[1].amount, 500);
  assert.equal(pts[28].amount, null, "29 Dec is in the future");
  assert.equal(pts[28].pace, 1000);
  const weeks = fillTrend([], "2026-10-12", "2027-01-03", "week", "2026-12-28", { ...monthly, targetAmount: 31000 });
  assert.equal(weeks.length, 12);
  assert.equal(weeks.find((w) => w.bucket === "2026-12-28")?.pace, 4000, "28–31 Dec = 4 days of December's pace");
  assert.equal(weeks[0].pace, null, "October has no pace from December's target");
});
