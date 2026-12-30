import { test } from "node:test";
import assert from "node:assert/strict";
import { isOpenTask, isTaskOverdue, meetingFlags, normalizeTaskStatus, weekOffDays, holidaysForBranch } from "../../src/modules/employee360/employee360.rules";

test("task statuses stored in older spellings are normalised", () => {
  assert.equal(normalizeTaskStatus("inreview"), "in_review");
  assert.equal(normalizeTaskStatus("In_Review"), "in_review");
  assert.equal(normalizeTaskStatus("inprogress"), "in_progress");
  assert.equal(normalizeTaskStatus("done"), "completed");
  assert.equal(normalizeTaskStatus("todo"), "todo");
  assert.equal(normalizeTaskStatus("cancelled"), "cancelled");
  assert.equal(isOpenTask("inreview"), true);
  assert.equal(isOpenTask("done"), false);
});

test("a task is overdue only when open and due before today", () => {
  const today = "2026-12-30";
  assert.equal(isTaskOverdue("todo", "2026-12-17", today), true);
  assert.equal(isTaskOverdue("inreview", "2026-12-17T00:00:00.000Z", today), true);
  assert.equal(isTaskOverdue("todo", "2026-12-30", today), false, "due today is not overdue");
  assert.equal(isTaskOverdue("completed", "2026-11-01", today), false);
  assert.equal(isTaskOverdue("done", "2026-11-01", today), false);
  assert.equal(isTaskOverdue("todo", null, today), false);
  // The column is a timestamp: a Date must be read as its IST day.
  assert.equal(isTaskOverdue("todo", new Date("2026-12-17T00:00:00Z"), today), true);
  assert.equal(isTaskOverdue("todo", new Date("2026-12-29T18:30:00Z"), today), false, "30 Dec 00:00 IST is today");
  assert.equal(isTaskOverdue("todo", new Date("2026-12-29T18:29:00Z"), today), true, "29 Dec 23:59 IST");
});

test("meeting flags: overdue booking and meetings left open", () => {
  const now = Date.parse("2026-12-30T10:00:00Z");
  assert.deepEqual(
    meetingFlags({ status: "scheduled", scheduledTime: "2026-12-17T10:30:00Z" }, now),
    { overdue: true, longRunning: false, hoursOpen: null },
  );
  assert.equal(meetingFlags({ status: "pending", scheduledTime: "2027-01-02T10:30:00Z" }, now).overdue, false, "future booking");
  assert.equal(meetingFlags({ status: "scheduled", scheduledTime: "2026-12-17T10:30:00Z", timeIn: "2026-12-17T10:40:00Z" }, now).overdue, false, "already started");
  const long = meetingFlags({ status: "out", timeIn: "2026-12-18T07:21:00Z", timeOut: "2026-12-21T05:47:00Z" }, now);
  assert.equal(long.longRunning, true);
  assert.equal(long.hoursOpen, 70.43);
  assert.equal(meetingFlags({ status: "out", timeIn: "2026-12-23T07:37:00Z", timeOut: "2026-12-23T07:38:00Z" }, now).longRunning, false);
  assert.equal(meetingFlags({ status: "in", timeIn: "2026-12-29T07:00:00Z" }, now).longRunning, true, "still open after 27 h");
});

test("weekly offs follow the company's working days, Sunday when none are set", () => {
  assert.deepEqual(weekOffDays(null), [0]);
  assert.deepEqual(weekOffDays([]), [0]);
  assert.deepEqual(weekOffDays(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]), [0, 6]);
  assert.deepEqual(weekOffDays(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]), [0]);
});

test("holidays: the employee's branch only, one per day", () => {
  const rows = [
    { holidayDate: "2026-12-25", holidayName: "Christmas", branchId: 1 },
    { holidayDate: "2026-12-25", holidayName: "Christmas", branchId: 2 },
    { holidayDate: "2026-12-31", holidayName: "Year end", branchId: 2 },
    { holidayDate: "2026-12-26", holidayName: "Company day", branchId: null },
  ];
  assert.deepEqual(holidaysForBranch(rows, 1), [
    { date: "2026-12-25", name: "Christmas" },
    { date: "2026-12-26", name: "Company day" },
  ]);
  assert.deepEqual(holidaysForBranch(rows, null).map((h) => h.date), ["2026-12-25", "2026-12-26", "2026-12-31"], "no branch: all, once each");
});
