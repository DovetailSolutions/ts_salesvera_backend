import { test } from "node:test";
import assert from "node:assert/strict";
import { isLateArrival } from "../../src/modules/attendance/lateArrival.rules";

test("late = first check-in after shift start (IST) plus grace", () => {
  const d = "2026-12-11";
  // 09:30 IST = 04:00 UTC
  assert.equal(isLateArrival(d, "2026-12-11T04:00:00.000Z", "09:30:00", 0), false, "exactly on time");
  assert.equal(isLateArrival(d, "2026-12-11T04:00:01.000Z", "09:30:00", 0), true, "one second late");
  assert.equal(isLateArrival(d, "2026-12-11T04:10:00.000Z", "09:30", 15), false, "inside grace");
  assert.equal(isLateArrival(d, "2026-12-11T04:16:00.000Z", "09:30", 15), true, "after grace");
  // The regularized day of the bug: 13:15 original, corrected to 09:30.
  assert.equal(isLateArrival(d, "2026-12-11T07:45:00.000Z", "09:30:00", 0), true);
  assert.equal(isLateArrival(d, new Date("2026-12-11T04:00:00.000Z"), "09:30:00", 0), false);
});

test("no shift falls back to 09:30; bad input is never late", () => {
  assert.equal(isLateArrival("2026-12-11", "2026-12-11T04:00:00.000Z", null, null), false);
  assert.equal(isLateArrival("2026-12-11", "2026-12-11T04:31:00.000Z", undefined, undefined), true);
  assert.equal(isLateArrival("2026-12-11", "not a date", "09:30", 0), false);
});
