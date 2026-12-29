import { test } from "node:test";
import assert from "node:assert/strict";
import { canRecalculateAfterCorrection, punchOutGpsPredatesLastMeeting } from "../../src/modules/attendance/travelCorrection.rules";

const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

test("a corrected day is re-worked only when nothing was paid or decided", () => {
  for (const s of [null, undefined, "", "failed", "no_meetings"]) assert.equal(canRecalculateAfterCorrection(s as any), true, String(s));
  for (const s of ["calculated", "partial", "partial_approved", "partial_rejected"]) assert.equal(canRecalculateAfterCorrection(s), false, s);
});

test("11 Dec: GPS from the original 01:16 pm punch-out is before the 05:51 pm checkout", () => {
  assert.equal(punchOutGpsPredatesLastMeeting(ist("2026-12-11", "13:16"), ist("2026-12-11", "17:51")), true);
});

test("a punch-out after the last checkout keeps its GPS; no original punch-out means a normal day", () => {
  assert.equal(punchOutGpsPredatesLastMeeting(ist("2026-12-16", "22:02"), ist("2026-12-16", "17:00")), false);
  assert.equal(punchOutGpsPredatesLastMeeting(null, ist("2026-12-16", "17:00")), false);
  assert.equal(punchOutGpsPredatesLastMeeting(ist("2026-12-16", "22:02"), null), false);
  assert.equal(punchOutGpsPredatesLastMeeting("not a date", ist("2026-12-16", "17:00")), false);
});
