// Unit tests for the Leads module's input rules (no database, no server).
// Run: npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseSource, parseNotes, parseFollowUpDate, parseProducts, parseManualStatus, assertStatusChange, assertNotClosed, findDuplicateLead,
  conversionRate, parseListFilters, assertOnlyEditableFields, isValidDateString, todayIST, MAX_NOTES,
} from "../../src/modules/lead/lead.validation";

const throwsStatus = (fn: () => unknown, status: number, re?: RegExp) =>
  assert.throws(fn, (e: any) => {
    assert.equal(e.name, "ServiceError");
    assert.equal(e.status, status);
    if (re) assert.match(e.message, re);
    return true;
  });

test("lead source: valid labels and keys normalise; unknown values are refused", () => {
  assert.equal(parseSource("Walk-in"), "walk_in");
  assert.equal(parseSource("walk in"), "walk_in");
  assert.equal(parseSource("WALK_IN"), "walk_in");
  assert.equal(parseSource("Referral"), "referral");
  assert.equal(parseSource("call"), "call");
  assert.equal(parseSource("Visit"), "visit");
  assert.equal(parseSource("Other"), "other");
  assert.equal(parseSource(""), null);
  assert.equal(parseSource(null), null);
  assert.equal(parseSource(undefined), null);
  throwsStatus(() => parseSource("Newspaper"), 400, /Lead source/);
  throwsStatus(() => parseSource(42), 400);
});

test("notes: empty → null, trimmed, too long refused", () => {
  assert.equal(parseNotes(""), null);
  assert.equal(parseNotes("   "), null);
  assert.equal(parseNotes(undefined), null);
  assert.equal(parseNotes("  wants a demo  "), "wants a demo");
  throwsStatus(() => parseNotes("x".repeat(MAX_NOTES + 1)), 400, /too long/);
  throwsStatus(() => parseNotes({}), 400);
});

test("follow-up date: real dates only, not in the past", () => {
  const today = "2026-12-14";
  assert.equal(parseFollowUpDate("2026-12-14", today), "2026-12-14");
  assert.equal(parseFollowUpDate("2027-01-05", today), "2027-01-05");
  assert.equal(parseFollowUpDate("", today), null);
  assert.equal(parseFollowUpDate(null, today), null);
  throwsStatus(() => parseFollowUpDate("2026-12-13", today), 400, /past/);
  throwsStatus(() => parseFollowUpDate("2026-02-30", today), 400, /valid date/);
  throwsStatus(() => parseFollowUpDate("14/12/2026", today), 400, /valid date/);
  throwsStatus(() => parseFollowUpDate("tomorrow", today), 400);
  assert.equal(isValidDateString("2028-02-29"), true);
  assert.equal(isValidDateString("2027-02-29"), false);
});

test("today in IST rolls over at IST midnight, not UTC midnight", () => {
  assert.equal(todayIST(new Date("2026-12-14T18:29:00Z")), "2026-12-14");
  assert.equal(todayIST(new Date("2026-12-14T18:31:00Z")), "2026-12-15");
});

test("products: inventory ids with positive quantities; duplicates merged", () => {
  assert.deepEqual(parseProducts(undefined), []);
  assert.deepEqual(parseProducts([]), []);
  assert.deepEqual(parseProducts([{ productId: 7, quantity: 2 }]), [{ productId: 7, quantity: 2 }]);
  assert.deepEqual(
    parseProducts([{ productId: 7, quantity: 2 }, { productId: "9", quantity: "1.5" }, { productId: 7, quantity: 3 }]),
    [{ productId: 7, quantity: 5 }, { productId: 9, quantity: 1.5 }]
  );
  throwsStatus(() => parseProducts([{ productId: 7, quantity: 0 }]), 400, /greater than zero/);
  throwsStatus(() => parseProducts([{ productId: 7, quantity: -2 }]), 400, /greater than zero/);
  throwsStatus(() => parseProducts([{ productId: 7, quantity: "abc" }]), 400);
  // A typed product name (no inventory id) is refused.
  throwsStatus(() => parseProducts([{ name: "My custom widget", quantity: 1 }]), 400, /inventory/);
  throwsStatus(() => parseProducts([{ productId: "Widget", quantity: 1 }]), 400, /inventory/);
  throwsStatus(() => parseProducts("7"), 400);
  throwsStatus(() => parseProducts(Array.from({ length: 51 }, (_, i) => ({ productId: i + 1, quantity: 1 }))), 400, /at most/);
});

test("status: every status can be set by hand, anything else is refused", () => {
  assert.equal(parseManualStatus("contacted"), "contacted");
  assert.equal(parseManualStatus("Interested"), "interested");
  assert.equal(parseManualStatus("lost"), "lost");
  assert.equal(parseManualStatus("new"), "new");
  assert.equal(parseManualStatus("won"), "won");
  assert.equal(parseManualStatus("WON"), "won");
  throwsStatus(() => parseManualStatus("closed"), 400);
  throwsStatus(() => parseManualStatus(undefined), 400);
});

test("status transitions: any move allowed until the sales order exists, no-op refused", () => {
  for (const [from, to] of [["new", "contacted"], ["new", "interested"], ["new", "lost"], ["lost", "new"], ["lost", "contacted"], ["interested", "lost"]] as const) {
    assert.doesNotThrow(() => assertStatusChange(from, to));
  }
  assert.doesNotThrow(() => assertStatusChange("interested", "won"));
  assert.doesNotThrow(() => assertStatusChange("won", "interested"));
  assert.doesNotThrow(() => assertNotClosed({ salesOrderId: null }));
  throwsStatus(() => assertNotClosed({ salesOrderId: 7 }), 409, /closed/);
  throwsStatus(() => assertStatusChange("contacted", "contacted"), 400, /already/);
});

test("conversion rate = won / total × 100, one decimal, 0 for no leads", () => {
  assert.equal(conversionRate(0, 0), 0);
  assert.equal(conversionRate(1, 4), 25);
  assert.equal(conversionRate(1, 3), 33.3);
  assert.equal(conversionRate(2, 3), 66.7);
  assert.equal(conversionRate(5, 5), 100);
});

test("list filters: defaults, caps and validation", () => {
  const d = parseListFilters({});
  assert.equal(d.page, 1);
  assert.equal(d.limit, 20);
  assert.equal(d.statuses, null);
  assert.equal(parseListFilters({ limit: "5000" }).limit, 100);
  assert.equal(parseListFilters({ page: "-3" }).page, 1);
  assert.deepEqual(parseListFilters({ status: "new,lost" }).statuses, ["new", "lost"]);
  assert.equal(parseListFilters({ status: "all" }).statuses, null);
  assert.equal(parseListFilters({ owner: "12" }).ownerId, 12);
  assert.equal(parseListFilters({ source: "Walk-in" }).source, "walk_in");
  assert.equal(parseListFilters({ followUp: "overdue" }).followUp, "overdue");
  throwsStatus(() => parseListFilters({ status: "open" }), 400, /Unknown status/);
  throwsStatus(() => parseListFilters({ owner: "abc" }), 400);
  throwsStatus(() => parseListFilters({ from: "2026-13-01" }), 400);
  throwsStatus(() => parseListFilters({ from: "2026-12-10", to: "2026-12-01" }), 400, /on or before/);
  throwsStatus(() => parseListFilters({ followUp: "soon" }), 400);
});

test("lead edit: only products, notes, follow-up and source; customer/status/owner refused", () => {
  assert.doesNotThrow(() => assertOnlyEditableFields({ notes: "x" }));
  assert.doesNotThrow(() => assertOnlyEditableFields({ products: [], nextFollowUpDate: null, source: "call" }));
  throwsStatus(() => assertOnlyEditableFields({ customerMobile: "9999999999" }), 400, /Customer details/);
  throwsStatus(() => assertOnlyEditableFields({ customerId: 3 }), 400, /Customer details/);
  throwsStatus(() => assertOnlyEditableFields({ status: "won" }), 400, /Change Status/);
  throwsStatus(() => assertOnlyEditableFields({ ownerId: 5 }), 400, /Move Lead/);
  throwsStatus(() => assertOnlyEditableFields({}), 400, /Nothing/);
});

test("duplicate lead: only when open leads already have every product", () => {
  const open = [{ id: 2, productIds: [10, 11] }, { id: 1, productIds: [] }];
  assert.equal(findDuplicateLead([12], open), null);
  assert.equal(findDuplicateLead([12, 11], open), null, "one new product is enough");
  assert.deepEqual(findDuplicateLead([11], open), { leadId: 2, sharedProductIds: [11] });
  assert.deepEqual(findDuplicateLead([10, 11], open), { leadId: 2, sharedProductIds: [10, 11] });
  assert.equal(findDuplicateLead([], []), null);
  assert.deepEqual(findDuplicateLead([], open), { leadId: 2, sharedProductIds: [] });
});
