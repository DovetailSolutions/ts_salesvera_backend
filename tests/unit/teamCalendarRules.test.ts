import { test } from "node:test";
import assert from "node:assert/strict";
import { celebrationsInRange, clipToRange, istDay, mergeHolidays, resolveRange } from "../../src/modules/teamCalendar/teamCalendar.rules";

const reject = (fn: () => unknown, field: string) => assert.throws(fn, (e: any) => e?.meta?.field === field);

test("range defaults to the month, is validated and capped at 62 days", () => {
  const r = resolveRange(undefined, undefined, "2026-12-30");
  assert.equal(r.from, "2026-12-01");
  assert.equal(r.to, "2026-12-31");
  assert.equal(r.days, 31);
  assert.equal(r.startAt.toISOString(), "2026-11-30T18:30:00.000Z", "IST midnight");
  assert.equal(resolveRange(undefined, undefined, "2027-02-10").to, "2027-02-28");
  reject(() => resolveRange("2026-12-31", "2026-12-01", "2026-12-30"), "from");
  reject(() => resolveRange("2026-13-01", "2026-12-31", "2026-12-30"), "from");
  reject(() => resolveRange("2026-10-01", "2026-12-31", "2026-12-30"), "to");
  assert.equal(resolveRange("2026-11-30", "2027-01-30", "2026-12-30").days, 62);
});

test("birthdays and anniversaries in the range, day only", () => {
  const people = [
    { id: 1, name: "Neha", dob: "1998-12-25", joinedOn: "2025-12-10" },
    { id: 2, name: "Amit", dob: "29/02/1996", joinedOn: "2026-12-05" },
    { id: 3, name: "Komal", dob: "not a date", joinedOn: null },
  ];
  const out = celebrationsInRange(people, "2026-12-01", "2026-12-31", "2026-12-30");
  assert.deepEqual(out, [
    { userId: 1, name: "Neha", date: "2026-12-10", kind: "anniversary", years: 1 },
    { userId: 1, name: "Neha", date: "2026-12-25", kind: "birthday", years: null },
  ], "joining day itself is not an anniversary");
  const feb = celebrationsInRange(people, "2027-02-27", "2027-03-01", "2027-02-27");
  assert.deepEqual(feb.map((c) => [c.name, c.date, c.kind]), [["Amit", "2027-02-28", "birthday"]], "29 Feb → 28 Feb");
});

test("helpers: clip a span, IST day of an instant", () => {
  assert.deepEqual(clipToRange("2026-11-28", "2026-12-03", "2026-12-01", "2026-12-31"), { start: "2026-12-01", end: "2026-12-03" });
  assert.equal(istDay(new Date("2026-12-17T19:00:00Z")), "2026-12-18");
  assert.equal(istDay("2026-12-17"), "2026-12-17");
  assert.equal(istDay(null), null);
});

test("holidays saved per branch are shown once, with their branches", () => {
  const names: Record<number, string> = { 1: "Head Office", 2: "Chandigarh Branch" };
  const out = mergeHolidays([
    { id: 11, holidayDate: "2026-12-25", holidayName: "Christmas", holidayType: "public", branchId: 1 },
    { id: 12, holidayDate: "2026-12-25", holidayName: "Christmas", holidayType: "public", branchId: 2 },
    { id: 13, holidayDate: "2026-12-26", holidayName: "Company day", holidayType: "company", branchId: null },
  ], (id) => names[id] ?? null);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { id: 11, date: "2026-12-25", name: "Christmas", type: "public", branches: ["Head Office", "Chandigarh Branch"], companyWide: false });
  assert.equal(out[1].companyWide, true);
});
