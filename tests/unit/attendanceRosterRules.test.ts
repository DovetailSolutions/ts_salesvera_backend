import test from "node:test";
import assert from "node:assert/strict";
import { onRoster, INACTIVE_USER_STATUSES, deactivatedFrom } from "../../src/modules/attendance/attendanceRoster.rules";

test("active people are always on the attendance lists", () => {
  assert.equal(onRoster("active"), true);
  assert.equal(onRoster(null), true);
});

test("deleted people never are", () => {
  assert.equal(onRoster("delete", { hasAttendanceInRange: true }), false);
});

test("deactivated people: off today's list, kept in a month they have attendance", () => {
  assert.equal(onRoster("deActive"), false);
  assert.equal(onRoster("deActive", { hasAttendanceInRange: false }), false);
  assert.equal(onRoster("deActive", { hasAttendanceInRange: true }), true);
  assert.deepEqual(INACTIVE_USER_STATUSES, ["delete", "deActive"]);
});

test("deactivated from: the IST day of the last change, only for deactivated people", () => {
  assert.equal(deactivatedFrom("deActive", "2026-12-17T06:13:48.820Z"), "2026-12-17");
  // 20:00 UTC is already the next day in IST
  assert.equal(deactivatedFrom("deActive", "2026-12-17T20:00:00.000Z"), "2026-12-18");
  assert.equal(deactivatedFrom("active", "2026-12-17T06:13:48.820Z"), null);
  assert.equal(deactivatedFrom("deActive", null), null);
  assert.equal(deactivatedFrom("deActive", "not a date"), null);
});
