import test from "node:test";
import assert from "node:assert/strict";
import { onRoster, INACTIVE_USER_STATUSES } from "../../src/modules/attendance/attendanceRoster.rules";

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
