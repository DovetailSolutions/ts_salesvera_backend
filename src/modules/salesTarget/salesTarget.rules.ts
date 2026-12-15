import { ServiceError } from "../shared/serviceError";

// ============================================================
// Sales Target — pure rules (no database): input validation, target
// periods, achievement maths and progress status. Unit-tested in
// tests/unit/salesTargetRules.test.ts.
//
// Dates are IST calendar days ("YYYY-MM-DD"), the same convention as the
// rest of SalesVera. A period is inclusive of both its start and end day.
// ============================================================

export const PERIOD_TYPES = ["monthly", "quarterly", "yearly", "custom"] as const;
export type PeriodType = (typeof PERIOD_TYPES)[number];
export type TargetType = "amount" | "orders" | "both";
export type AssignmentType = "employee" | "team";

export const PROGRESS_STATUSES = ["not_started", "in_progress", "on_track", "at_risk", "achieved", "overdue", "cancelled"] as const;
export type ProgressStatus = (typeof PROGRESS_STATUSES)[number];

export const STATUS_LABELS: Record<ProgressStatus, string> = {
  not_started: "Not Started",
  in_progress: "In Progress",
  on_track: "On Track",
  at_risk: "At Risk",
  achieved: "Achieved",
  overdue: "Overdue",
  cancelled: "Cancelled",
};

/**
 * On Track / At Risk compare actual progress with expected progress
 * (share of the period already elapsed):
 *   actual ≥ expected                      → On Track
 *   actual ≥ expected × AT_RISK_RATIO      → In Progress (a little behind)
 *   actual <  expected × AT_RISK_RATIO     → At Risk
 * During the first EARLY_GRACE share of the period nothing is called At
 * Risk yet (one day in, everybody is "behind"). Both are configurable.
 */
export const AT_RISK_RATIO = clamp(Number(process.env.SALES_TARGET_AT_RISK_RATIO) || 0.8, 0.1, 1);
export const EARLY_GRACE = clamp(Number(process.env.SALES_TARGET_EARLY_GRACE) || 0.1, 0, 0.5);

const MAX_AMOUNT = 1e12;
const MAX_ORDERS = 1_000_000;
const MAX_SPAN_DAYS = 366 * 3;
const DAY_MS = 86_400_000;

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, n));
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ── Dates ────────────────────────────────────────────────────────────────

/** Today as an IST calendar day. */
export const istToday = (now: Date = new Date()): string => new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** Strict YYYY-MM-DD that is a real calendar day (2026-02-30 and 2025-02-29 are refused). */
export const parseDay = (value: unknown, field: string): string => {
  const s = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new ServiceError(`${field} must be a date (YYYY-MM-DD)`, 400, { field });
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new ServiceError(`${field} is not a real date`, 400, { field });
  return s;
};

const toUtc = (day: string) => Date.parse(`${day}T00:00:00Z`);
/** Days from a to b, inclusive of both (same day = 1). */
export const daysInclusive = (a: string, b: string) => Math.round((toUtc(b) - toUtc(a)) / DAY_MS) + 1;
const lastDayOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m: 1-12
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Calendar range for a period key:
 *   monthly   "2026-02"  → 2026-02-01 .. 2026-02-28 (29 in a leap year)
 *   quarterly "2026-Q4"  → 2026-10-01 .. 2026-12-31 (calendar quarters)
 *   yearly    "2026"     → 2026-01-01 .. 2026-12-31
 */
export const periodRange = (periodType: PeriodType, key: unknown): { startDate: string; endDate: string } => {
  const k = String(key ?? "").trim().toUpperCase();
  if (periodType === "monthly") {
    const m = /^(\d{4})-(\d{2})$/.exec(k);
    const mon = m ? Number(m[2]) : 0;
    if (!m || mon < 1 || mon > 12) throw new ServiceError("period must look like 2026-12 for a monthly target", 400, { field: "period" });
    const y = Number(m[1]);
    return { startDate: `${y}-${pad(mon)}-01`, endDate: `${y}-${pad(mon)}-${pad(lastDayOfMonth(y, mon))}` };
  }
  if (periodType === "quarterly") {
    const m = /^(\d{4})-Q([1-4])$/.exec(k);
    if (!m) throw new ServiceError("period must look like 2026-Q4 for a quarterly target", 400, { field: "period" });
    const y = Number(m[1]);
    const first = (Number(m[2]) - 1) * 3 + 1;
    const last = first + 2;
    return { startDate: `${y}-${pad(first)}-01`, endDate: `${y}-${pad(last)}-${pad(lastDayOfMonth(y, last))}` };
  }
  if (periodType === "yearly") {
    if (!/^\d{4}$/.test(k)) throw new ServiceError("period must look like 2026 for a yearly target", 400, { field: "period" });
    return { startDate: `${k}-01-01`, endDate: `${k}-12-31` };
  }
  throw new ServiceError("A custom target needs startDate and endDate", 400, { field: "startDate" });
};

/** Two inclusive day ranges share at least one day. */
export const rangesOverlap = (a: { startDate: string; endDate: string }, b: { startDate: string; endDate: string }) =>
  a.startDate <= b.endDate && b.startDate <= a.endDate;

// ── Input ────────────────────────────────────────────────────────────────

export interface TargetInput {
  name: string;
  periodType: PeriodType;
  startDate: string;
  endDate: string;
  targetType: TargetType;
  targetAmount: number | null;
  targetOrderCount: number | null;
  description: string | null;
}

const parseMoney = (v: unknown): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ServiceError("Target amount must be a number", 400, { field: "targetAmount" });
  if (n < 0) throw new ServiceError("Target amount cannot be negative", 400, { field: "targetAmount" });
  if (n > MAX_AMOUNT) throw new ServiceError("Target amount is too large", 400, { field: "targetAmount" });
  const r = round2(n);
  return r === 0 ? null : r; // 0 = this target does not measure sales amount
};

const parseCount = (v: unknown): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new ServiceError("Target order count must be a whole number", 400, { field: "targetOrderCount" });
  if (n < 0) throw new ServiceError("Target order count cannot be negative", 400, { field: "targetOrderCount" });
  if (n > MAX_ORDERS) throw new ServiceError("Target order count is too large", 400, { field: "targetOrderCount" });
  return n === 0 ? null : n; // 0 = this target does not measure order count
};

/**
 * Validates a create body, or (with `current`) an edit body merged over the
 * current target. Dates: either explicit startDate/endDate, or a `period`
 * key for monthly / quarterly / yearly (2026-12, 2026-Q4, 2026).
 * A target must measure sales amount, order count, or both (> 0).
 */
export const parseTargetInput = (body: any, current?: TargetInput): TargetInput => {
  const b = body ?? {};
  const has = (k: string) => b[k] !== undefined;

  const name = has("name") ? String(b.name ?? "").trim() : current?.name ?? "";
  if (!name) throw new ServiceError("Target name is required", 400, { field: "name" });
  if (name.length > 150) throw new ServiceError("Target name can be at most 150 characters", 400, { field: "name" });

  const periodType = (has("periodType") ? String(b.periodType ?? "").trim().toLowerCase() : current?.periodType ?? "") as PeriodType;
  if (!PERIOD_TYPES.includes(periodType)) throw new ServiceError("periodType must be monthly, quarterly, yearly or custom", 400, { field: "periodType" });

  let startDate: string;
  let endDate: string;
  if (has("startDate") || has("endDate")) {
    startDate = parseDay(has("startDate") ? b.startDate : current?.startDate, "startDate");
    endDate = parseDay(has("endDate") ? b.endDate : current?.endDate, "endDate");
  } else if (has("period")) {
    ({ startDate, endDate } = periodRange(periodType, b.period));
  } else if (current) {
    ({ startDate, endDate } = current);
  } else if (periodType === "custom") {
    throw new ServiceError("startDate and endDate are required", 400, { field: "startDate" });
  } else {
    throw new ServiceError("Choose the target period (startDate and endDate, or period)", 400, { field: "period" });
  }
  if (endDate < startDate) throw new ServiceError("End date must be on or after the start date", 400, { field: "endDate" });
  if (daysInclusive(startDate, endDate) > MAX_SPAN_DAYS) throw new ServiceError("A target period can be at most 3 years", 400, { field: "endDate" });

  const targetAmount = has("targetAmount") ? parseMoney(b.targetAmount) : current?.targetAmount ?? null;
  const targetOrderCount = has("targetOrderCount") ? parseCount(b.targetOrderCount) : current?.targetOrderCount ?? null;
  if (targetAmount === null && targetOrderCount === null) {
    throw new ServiceError("Set a target sales amount, a target order count, or both", 400, { field: "targetAmount" });
  }
  const targetType: TargetType = targetAmount !== null && targetOrderCount !== null ? "both" : targetAmount !== null ? "amount" : "orders";

  const rawDesc = has("description") ? b.description : current?.description;
  const description = rawDesc === undefined || rawDesc === null ? null : String(rawDesc).trim().slice(0, 2000) || null;

  return { name, periodType, startDate, endDate, targetType, targetAmount, targetOrderCount, description };
};

// ── Achievement & status ─────────────────────────────────────────────────

export interface Progress {
  achievedAmount: number;
  remainingAmount: number | null;
  amountPercent: number | null;
  achievedOrders: number;
  remainingOrders: number | null;
  orderPercent: number | null;
  progressPercent: number; // the weaker of the measured metrics, used for status
  expectedPercent: number; // share of the period elapsed
  daysTotal: number;
  daysElapsed: number;
  daysRemaining: number;
  status: ProgressStatus;
  statusLabel: string;
}

/**
 * Achievement % = achieved / target × 100 (not capped, so 130% shows as such);
 * Remaining = MAX(target − achieved, 0). A metric that isn't measured
 * (target null) has null percent/remaining. Achieved only when EVERY measured
 * metric reaches 100%.
 */
export const computeProgress = (
  target: { targetAmount: number | null; targetOrderCount: number | null; startDate: string; endDate: string; status?: string },
  achieved: { amount: number; orders: number },
  today: string = istToday()
): Progress => {
  const tAmt = target.targetAmount === null || target.targetAmount === undefined ? null : Number(target.targetAmount) || null;
  const tOrd = target.targetOrderCount === null || target.targetOrderCount === undefined ? null : Number(target.targetOrderCount) || null;
  const achievedAmount = round2(Math.max(0, Number(achieved.amount) || 0));
  const achievedOrders = Math.max(0, Math.floor(Number(achieved.orders) || 0));

  const amountPercent = tAmt ? round2((achievedAmount / tAmt) * 100) : null;
  const orderPercent = tOrd ? round2((achievedOrders / tOrd) * 100) : null;
  const measured = [amountPercent, orderPercent].filter((p): p is number => p !== null);
  const progressPercent = measured.length ? Math.min(...measured) : 0;

  const daysTotal = daysInclusive(target.startDate, target.endDate);
  const daysElapsed = today < target.startDate ? 0 : today > target.endDate ? daysTotal : daysInclusive(target.startDate, today);
  const daysRemaining = today > target.endDate ? 0 : today < target.startDate ? daysTotal : daysInclusive(today, target.endDate);
  const expectedPercent = round2((daysElapsed / daysTotal) * 100);

  const isAchieved = measured.length > 0 && measured.every((p) => p >= 100);
  let status: ProgressStatus;
  if (target.status === "cancelled") status = "cancelled";
  else if (isAchieved) status = "achieved";
  else if (today < target.startDate) status = "not_started";
  else if (today > target.endDate) status = "overdue";
  else if (progressPercent >= expectedPercent) status = "on_track";
  else if (expectedPercent <= EARLY_GRACE * 100 || progressPercent >= expectedPercent * AT_RISK_RATIO) status = "in_progress";
  else status = "at_risk";

  return {
    achievedAmount,
    remainingAmount: tAmt === null ? null : round2(Math.max(tAmt - achievedAmount, 0)),
    amountPercent,
    achievedOrders,
    remainingOrders: tOrd === null ? null : Math.max(tOrd - achievedOrders, 0),
    orderPercent,
    progressPercent,
    expectedPercent,
    daysTotal,
    daysElapsed,
    daysRemaining,
    status,
    statusLabel: STATUS_LABELS[status],
  };
};
