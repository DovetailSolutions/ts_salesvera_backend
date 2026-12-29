import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyToday, oldestFirst } from "../../src/modules/managerDashboard/managerDashboard.rules";

test("no attendance row today → not marked", () => {
  assert.deepEqual(classifyToday([], false), { status: "not_marked", late: false, presentIndex: -1 });
});

test("present and out both count as present (matches countPresentToday)", () => {
  assert.equal(classifyToday([{ status: "present" }], false).status, "present");
  assert.equal(classifyToday([{ status: "out" }], false).status, "present");
});

test("late flag comes from the present row", () => {
  assert.equal(classifyToday([{ status: "out", late: true }], false).late, true);
  assert.equal(classifyToday([{ status: "absent", late: true }], false).late, false);
});

test("approved leave wins over a present row", () => {
  assert.equal(classifyToday([{ status: "present" }], true).status, "on_leave");
  assert.equal(classifyToday([{ status: "leaveApproved" }], false).status, "on_leave");
});

test("a day marked absent is absent; 'in' alone is not counted as present", () => {
  assert.equal(classifyToday([{ status: "absent" }], false).status, "absent");
  assert.equal(classifyToday([{ status: "in" }], false).status, "not_marked");
});

test("second punch session: present index points at the first present row", () => {
  const r = classifyToday([{ status: "absent" }, { status: "out" }, { status: "present" }], false);
  assert.equal(r.status, "present");
  assert.equal(r.presentIndex, 1);
});

test("queue is oldest first across kinds and capped", () => {
  const items = [
    { k: "leave", createdAt: "2026-12-20T10:00:00Z" },
    { k: "expense", createdAt: "2026-11-25T10:00:00Z" },
    { k: "device", createdAt: "2026-12-01T10:00:00Z" },
  ];
  assert.deepEqual(oldestFirst(items, 2).map((i) => i.k), ["expense", "device"]);
  assert.equal(oldestFirst(items, 0).length, 0);
  assert.equal(items[0].k, "leave"); // input not mutated
});
