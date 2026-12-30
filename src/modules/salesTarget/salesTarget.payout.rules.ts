// Pure rules for incentive payments ("Mark paid", migration 0080): no DB, no
// clock. Unit-tested in tests/unit/salesTargetPayoutRules.test.ts.
//
// A payment is recorded against one person's FINALISED month and can never be
// more than what is still due for that month (its net minus what was already
// paid). A finalised month's net never changes (later corrections post in the
// open month), so "due" for that month is stable.
import { ServiceError } from "../shared/serviceError";
import { toPaise } from "./salesTarget.math";

export const PAYOUT_METHODS = ["bank", "upi", "cash", "salary", "other"] as const;
export type PayoutMethod = (typeof PAYOUT_METHODS)[number];

export interface PayoutInput {
  userId: number;
  month: string;
  amountPaise: number;
  paidOn: string;
  method: PayoutMethod;
  reference: string | null;
  note: string | null;
}

const KEYS = new Set(["userId", "month", "amount", "paidOn", "method", "reference", "note"]);

const isDay = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
};

const text = (v: unknown, max: number, field: string): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s.length > max) throw new ServiceError(`${field} can be at most ${max} characters`, 400, { field });
  return s || null;
};

export const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** POST /incentives/payouts body → a checked payment. `today` is the IST date. */
export const parsePayoutInput = (body: any, today: string): PayoutInput => {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ServiceError("Send the payment as a JSON object", 400);
  const unknown = Object.keys(body).filter((k) => !KEYS.has(k));
  if (unknown.length) throw new ServiceError(`Unknown field: ${unknown.join(", ")}`, 400, { field: unknown[0] });

  const userId = Number(body.userId);
  if (!Number.isInteger(userId) || userId <= 0) throw new ServiceError("userId is required", 400, { field: "userId" });

  const month = String(body.month ?? "").trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ServiceError("month must be YYYY-MM", 400, { field: "month" });

  const amount = String(body.amount ?? "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(amount)) throw new ServiceError("amount must be in rupees with at most 2 decimals", 400, { field: "amount" });
  const amountPaise = toPaise(amount);
  if (!(amountPaise > 0)) throw new ServiceError("amount must be more than ₹0", 400, { field: "amount" });

  const paidOn = String(body.paidOn ?? "").trim() || today;
  if (!isDay(paidOn)) throw new ServiceError("paidOn must be a date (YYYY-MM-DD)", 400, { field: "paidOn" });
  if (paidOn > today) throw new ServiceError("The payment date can't be in the future", 400, { field: "paidOn" });
  if (paidOn.slice(0, 7) <= month) throw new ServiceError("The payment date must be after the month has ended", 400, { field: "paidOn" });

  const method = String(body.method ?? "").trim().toLowerCase() as PayoutMethod;
  if (!PAYOUT_METHODS.includes(method)) throw new ServiceError(`method must be one of: ${PAYOUT_METHODS.join(", ")}`, 400, { field: "method" });

  return { userId, month, amountPaise, paidOn, method, reference: text(body.reference, 100, "reference"), note: text(body.note, 500, "note") };
};

/** POST /incentives/payouts/:id/reverse body → the reason (required). */
export const parseReverseReason = (body: any): string => {
  const reason = String(body?.reason ?? "").trim();
  if (reason.length < 3) throw new ServiceError("Give a reason for reversing the payment", 400, { field: "reason" });
  if (reason.length > 300) throw new ServiceError("reason can be at most 300 characters", 400, { field: "reason" });
  return reason;
};

export type PayoutStatus = "NOTHING_DUE" | "UNPAID" | "PARTLY_PAID" | "PAID";

/** Still due for a month: its net minus what was paid (never below ₹0). */
export const outstandingPaise = (netPaise: number, paidPaise: number) => Math.max(0, netPaise - paidPaise);

export const payoutStatus = (netPaise: number, paidPaise: number): PayoutStatus => {
  if (netPaise <= 0) return paidPaise > 0 ? "PAID" : "NOTHING_DUE";
  if (paidPaise <= 0) return "UNPAID";
  return paidPaise >= netPaise ? "PAID" : "PARTLY_PAID";
};

/** Throws unless this payment may be recorded now. */
export const assertPayable = (p: { finalized: boolean; netPaise: number; paidPaise: number; amountPaise: number }) => {
  if (!p.finalized) throw new ServiceError("Finalise the month before marking incentives paid", 409, { code: "MONTH_NOT_FINALIZED", field: "month" });
  const due = outstandingPaise(p.netPaise, p.paidPaise);
  if (due <= 0) throw new ServiceError("Nothing is due to this person for this month", 409, { code: "NOTHING_DUE" });
  if (p.amountPaise > due) throw new ServiceError(`That is more than is due (${rupees(due)})`, 400, { code: "MORE_THAN_DUE", field: "amount", due: due / 100 });
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const monthName = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1] ?? m} ${m.slice(0, 4)}`;

export const METHOD_LABEL: Record<PayoutMethod, string> = { bank: "bank transfer", upi: "UPI", cash: "cash", salary: "with salary", other: "other" };

/** "2027-01-05" → "5 Jan 2027". */
export const dayName = (d: string) => {
  const [y, m, day] = d.split("-").map(Number);
  return `${day} ${MONTHS[m - 1]?.slice(0, 3) ?? m} ${y}`;
};
