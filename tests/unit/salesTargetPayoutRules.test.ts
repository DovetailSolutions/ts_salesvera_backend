import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPayable, dayName, monthName, outstandingPaise, parsePayoutInput, parseReverseReason, payoutStatus } from "../../src/modules/salesTarget/salesTarget.payout.rules";

const today = "2027-01-05";
const ok = { userId: 5, month: "2026-12", amount: "1500.50", paidOn: "2027-01-04", method: "bank", reference: " UTR123 ", note: "" };

const rejects = (fn: () => unknown, field: string) =>
  assert.throws(fn, (e: any) => e?.meta?.field === field, `expected an error on ${field}`);

test("a valid payment is parsed to paise, trimmed, blanks become null", () => {
  assert.deepEqual(parsePayoutInput(ok, today), {
    userId: 5, month: "2026-12", amountPaise: 150050, paidOn: "2027-01-04", method: "bank", reference: "UTR123", note: null,
  });
  assert.equal(parsePayoutInput({ ...ok, paidOn: "" }, today).paidOn, today, "no date → today");
  assert.equal(parsePayoutInput({ ...ok, method: "UPI" }, today).method, "upi");
});

test("payment input: bad amount, dates, method and unknown fields are refused", () => {
  rejects(() => parsePayoutInput({ ...ok, amount: "0" }, today), "amount");
  rejects(() => parsePayoutInput({ ...ok, amount: "-5" }, today), "amount");
  rejects(() => parsePayoutInput({ ...ok, amount: "10.555" }, today), "amount");
  rejects(() => parsePayoutInput({ ...ok, amount: "abc" }, today), "amount");
  rejects(() => parsePayoutInput({ ...ok, paidOn: "2027-01-06" }, today), "paidOn"); // future
  rejects(() => parsePayoutInput({ ...ok, paidOn: "2026-12-31" }, today), "paidOn"); // before the month ended
  rejects(() => parsePayoutInput({ ...ok, paidOn: "2027-02-30" }, "2027-03-10"), "paidOn"); // not a date
  rejects(() => parsePayoutInput({ ...ok, method: "cheque" }, today), "method");
  rejects(() => parsePayoutInput({ ...ok, month: "2026-13" }, today), "month");
  rejects(() => parsePayoutInput({ ...ok, userId: "x" }, today), "userId");
  rejects(() => parsePayoutInput({ ...ok, reference: "x".repeat(101) }, today), "reference");
  rejects(() => parsePayoutInput({ ...ok, status: "paid" }, today), "status");
});

test("due, status and the 'never more than due' check", () => {
  assert.equal(outstandingPaise(100000, 40000), 60000);
  assert.equal(outstandingPaise(100000, 120000), 0, "never below 0");
  assert.equal(payoutStatus(0, 0), "NOTHING_DUE");
  assert.equal(payoutStatus(-5000, 0), "NOTHING_DUE", "a negative month (reversals) owes nothing");
  assert.equal(payoutStatus(100000, 0), "UNPAID");
  assert.equal(payoutStatus(100000, 40000), "PARTLY_PAID");
  assert.equal(payoutStatus(100000, 100000), "PAID");

  const code = (fn: () => unknown) => { try { fn(); return "OK"; } catch (e: any) { return e?.meta?.code; } };
  assert.equal(code(() => assertPayable({ finalized: false, netPaise: 100000, paidPaise: 0, amountPaise: 1000 })), "MONTH_NOT_FINALIZED");
  assert.equal(code(() => assertPayable({ finalized: true, netPaise: 100000, paidPaise: 100000, amountPaise: 1 })), "NOTHING_DUE");
  assert.equal(code(() => assertPayable({ finalized: true, netPaise: 100000, paidPaise: 40000, amountPaise: 60001 })), "MORE_THAN_DUE");
  assert.equal(code(() => assertPayable({ finalized: true, netPaise: 100000, paidPaise: 40000, amountPaise: 60000 })), "OK");
});

test("reverse reason is required; names read well", () => {
  rejects(() => parseReverseReason({ reason: " " }), "reason");
  rejects(() => parseReverseReason({}), "reason");
  assert.equal(parseReverseReason({ reason: "  wrong person " }), "wrong person");
  assert.equal(monthName("2026-12"), "December 2026");
  assert.equal(dayName("2027-01-05"), "5 Jan 2027");
});
