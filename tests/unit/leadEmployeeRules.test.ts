import { test } from "node:test";
import assert from "node:assert/strict";
import {
  draftOrderValue, followUpClause, followUpForStatusChange, isDeadOrderStatus, isOpenStatus, lostReasonBreakdown, mayReorder, parseLostReason, usesConfirmedConversion,
} from "../../src/modules/lead/lead.employee.rules";
import { parseListFilters } from "../../src/modules/lead/lead.validation";

test("confirmed conversion: manager view always, others only with ?conversion=confirmed", () => {
  assert.equal(usesConfirmedConversion(true, {}), true);
  assert.equal(usesConfirmedConversion(false, {}), false); // mobile / old callers keep won ÷ leads
  assert.equal(usesConfirmedConversion(false, { conversion: "confirmed" }), true);
  assert.equal(usesConfirmedConversion(false, { conversion: " Confirmed " }), true);
  assert.equal(usesConfirmedConversion(false, { conversion: "all" }), false);
});

test("followUp=none lists open leads with no date; other kinds unchanged", () => {
  assert.equal(parseListFilters({ followUp: "none" }).followUp, "none");
  assert.throws(() => parseListFilters({ followUp: "later" }), /today, overdue, upcoming or none/);
  assert.equal(followUpClause("none"), `l."nextFollowUpDate" IS NULL`);
  assert.equal(followUpClause("today"), `l."nextFollowUpDate" = :today`);
  assert.equal(followUpClause("overdue"), `l."nextFollowUpDate" < :today`);
  assert.equal(followUpClause("upcoming"), `l."nextFollowUpDate" > :today`);
});

test("draft order value = all non-dead − live, never negative, 2 decimals", () => {
  assert.equal(draftOrderValue(1304832, 82932), 1221900);
  assert.equal(draftOrderValue(100.555, 0.5), 100.06);
  assert.equal(draftOrderValue(10, 20), 0);
  assert.equal(draftOrderValue(null, undefined), 0);
});

test("a follow-up date with a status change: optional, open statuses only, not in the past", () => {
  const today = "2026-12-28";
  assert.equal(followUpForStatusChange("contacted", undefined, today), undefined);
  assert.equal(followUpForStatusChange("won", "", today), undefined);
  assert.equal(followUpForStatusChange("interested", "2026-12-30", today), "2026-12-30");
  assert.throws(() => followUpForStatusChange("lost", "2026-12-30", today), /only be set for New, Contacted or Interested/);
  assert.throws(() => followUpForStatusChange("contacted", "2026-12-01", today), /can't be in the past/);
  assert.throws(() => followUpForStatusChange("new", "30-12-2026", today), /valid date/);
  assert.equal(isOpenStatus("won"), false);
  assert.equal(isOpenStatus("new"), true);
});

test("lost reasons: parsed from 'Lost reason: X — detail', counted, most first", () => {
  assert.equal(parseLostReason("Lost reason: Price too high — went local"), "Price too high");
  assert.equal(parseLostReason("lost reason: Other"), "Other");
  assert.equal(parseLostReason("Customer asked for a quote"), null);
  assert.equal(parseLostReason(null), null);
  assert.deepEqual(
    lostReasonBreakdown(["Lost reason: Price too high", "Lost reason: Other — x", "Lost reason: Price too high — y", "no reason", null]),
    [{ reason: "Price too high", count: 2 }, { reason: "Other", count: 1 }]
  );
});

test("a Won lead may get a new sales order only when its order is dead", () => {
  assert.equal(mayReorder("won", 12, "cancelled"), true);
  assert.equal(mayReorder("won", 12, "Rejected"), true);
  assert.equal(mayReorder("won", 12, "deleted"), true);
  assert.equal(mayReorder("won", 12, "draft"), false);
  assert.equal(mayReorder("won", 12, "approved"), false);
  assert.equal(mayReorder("won", null, "cancelled"), false);
  assert.equal(mayReorder("interested", 12, "cancelled"), false);
  assert.equal(isDeadOrderStatus(undefined), false);
});
