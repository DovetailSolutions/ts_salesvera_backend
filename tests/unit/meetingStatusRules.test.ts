import { test } from "node:test";
import assert from "node:assert/strict";
import { statusForNewMeeting } from "../../src/modules/meeting/meetingStatus.rules";

test("a new meeting with a check-in time is saved as in", () => {
  const t = new Date("2026-12-28T06:30:00Z");
  assert.equal(statusForNewMeeting("scheduled", t), "in");
  assert.equal(statusForNewMeeting("scheduled", null), "scheduled");
  assert.equal(statusForNewMeeting("scheduled", new Date("x")), "scheduled");
  assert.equal(statusForNewMeeting("in", t), "in");
  assert.equal(statusForNewMeeting("out", t), "out");
});
