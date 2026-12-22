import { ServiceError } from "../shared/serviceError";

// ============================================================
// Sales Target — pure rules (no database): input validation, target
// periods, achievement maths and progress status. Unit-tested in
// tests/unit/salesTargetRules.test.ts.
//
// Dates are IST calendar days ("YYYY-MM-DD"), the same convention as the
// rest of SalesVera. A period is inclusive of both its start and end day.
// ============================================================

// daily = one IST calendar day; weekly Mon–Sun; monthly calendar month; quarterly
// FY quarter (Apr–Jun, Jul–Sep, Oct–Dec, Jan–Mar); half_yearly FY half (H1
// Apr–Sep, H2 Oct–Mar); annual FY Apr–Mar; yearly (legacy) calendar Jan–Dec;
// custom any dates. All ranges are inclusive IST days.
export const PERIOD_TYPES = ["daily", "weekly", "monthly", "quarterly", "half_yearly", "annual", "yearly", "custom"] as const;
export type PeriodType = (typeof PERIOD_TYPES)[number];
export type TargetType = "amount" | "orders" | "both" | "quantity" | "multi";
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

const shift = (day: string, days: number) => new Date(toUtc(day) + days * DAY_MS).toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** ISO week "2026-W51" → its Monday .. Sunday. */
export const isoWeekRange = (key: string): { startDate: string; endDate: string } | null => {
  const m = /^(\d{4})-W(\d{1,2})$/.exec(String(key).trim().toUpperCase());
  if (!m) return null;
  const y = Number(m[1]);
  const w = Number(m[2]);
  // Week 1 is the week holding 4 January; weeks start on Monday.
  const jan4 = Date.UTC(y, 0, 4);
  const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7; // Monday = 0
  const week1Monday = jan4 - jan4Dow * DAY_MS;
  const start = new Date(week1Monday + (w - 1) * 7 * DAY_MS).toISOString().slice(0, 10);
  if (w < 1 || w > 53 || isoWeekKey(start) !== `${y}-W${pad(w)}`) return null;
  return { startDate: start, endDate: shift(start, 6) };
};

/** The ISO week key ("2026-W51") of a day. */
export const isoWeekKey = (day: string): string => {
  const d = toUtc(day);
  const dow = (new Date(d).getUTCDay() + 6) % 7;
  const thursday = new Date(d + (3 - dow) * DAY_MS); // the week belongs to the year of its Thursday
  const y = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(y, 0, 1)) / DAY_MS / 7) + 1;
  return `${y}-W${pad(week)}`;
};

/**
 * Financial-year quarter (the year starts in April): "2026-Q1" = Q1 of FY
 * 2026-27 = Apr–Jun 2026; Q2 Jul–Sep, Q3 Oct–Dec, Q4 Jan–Mar 2027.
 * "FY2026-Q1" is accepted too.
 */
export const fyQuarterRange = (key: string): { startDate: string; endDate: string } | null => {
  const m = /^(?:FY)?(\d{4})-Q([1-4])$/.exec(String(key).trim().toUpperCase());
  if (!m) return null;
  const fy = Number(m[1]);
  const q = Number(m[2]);
  const firstMonth = ((q - 1) * 3 + 3) % 12 + 1; // Q1→4, Q2→7, Q3→10, Q4→1
  const y = q === 4 ? fy + 1 : fy;
  const lastMonth = firstMonth + 2;
  return { startDate: `${y}-${pad(firstMonth)}-01`, endDate: `${y}-${pad(lastMonth)}-${pad(lastDayOfMonth(y, lastMonth))}` };
};

/** FY half "2026-H1" = Apr–Sep 2026, "2026-H2" = Oct 2026–Mar 2027 ("FY2026-H1" accepted). */
export const fyHalfRange = (key: string): { startDate: string; endDate: string } | null => {
  const m = /^(?:FY)?(\d{4})-H([12])$/.exec(String(key).trim().toUpperCase());
  if (!m) return null;
  const fy = Number(m[1]);
  return m[2] === "1" ? { startDate: `${fy}-04-01`, endDate: `${fy}-09-30` } : { startDate: `${fy}-10-01`, endDate: `${fy + 1}-03-31` };
};

/** FY half key of a day. */
export const fyHalfKey = (day: string): string => {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const fy = m >= 4 ? y : y - 1;
  return `${fy}-H${m >= 4 && m <= 9 ? 1 : 2}`;
};

/** FY "FY2026" (or "2026") = 2026-04-01 .. 2027-03-31. */
export const fyRange = (key: string): { startDate: string; endDate: string } | null => {
  const m = /^(?:FY)?(\d{4})$/.exec(String(key).trim().toUpperCase());
  if (!m) return null;
  const fy = Number(m[1]);
  return { startDate: `${fy}-04-01`, endDate: `${fy + 1}-03-31` };
};

/** FY key ("FY2026") of a day. */
export const fyKey = (day: string): string => {
  const y = Number(day.slice(0, 4));
  return `FY${Number(day.slice(5, 7)) >= 4 ? y : y - 1}`;
};

const fyLabel = (fy: number) => `FY ${fy}-${String(fy + 1).slice(2)}`;

/** The financial-year quarter key ("2026-Q3") a day falls in. */
export const fyQuarterKey = (day: string): string => {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const fy = m >= 4 ? y : y - 1;
  const q = m >= 4 ? Math.floor((m - 4) / 3) + 1 : 4;
  return `${fy}-Q${q}`;
};

const dayLabel = (day: string, withYear = true) =>
  `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}${withYear ? ` ${day.slice(0, 4)}` : ""}`;

/** Readable period: "14–20 Dec 2026", "Dec 2026", "Q3 FY 2026-27 (Oct–Dec 2026)", "2026", or the date range. */
export const periodLabelOf = (periodType: string, startDate: string, endDate: string): string => {
  const sameYear = startDate.slice(0, 4) === endDate.slice(0, 4);
  const range = `${dayLabel(startDate, !sameYear)} – ${dayLabel(endDate)}`;
  if (periodType === "weekly") {
    return startDate.slice(0, 7) === endDate.slice(0, 7)
      ? `${Number(startDate.slice(8, 10))}–${dayLabel(endDate)}`
      : range;
  }
  if (periodType === "monthly" && startDate.slice(8) === "01" && startDate.slice(0, 7) === endDate.slice(0, 7)) {
    return `${MONTHS[Number(startDate.slice(5, 7)) - 1]} ${startDate.slice(0, 4)}`;
  }
  if (periodType === "quarterly") {
    const key = fyQuarterKey(startDate);
    const r = fyQuarterRange(key);
    if (r && r.startDate === startDate && r.endDate === endDate) {
      const fy = Number(key.slice(0, 4));
      return `Q${key.slice(-1)} FY ${fy}-${String(fy + 1).slice(2)} (${MONTHS[Number(startDate.slice(5, 7)) - 1]}–${MONTHS[Number(endDate.slice(5, 7)) - 1]} ${endDate.slice(0, 4)})`;
    }
  }
  if (periodType === "yearly" && startDate.slice(5) === "01-01" && endDate === `${startDate.slice(0, 4)}-12-31`) return startDate.slice(0, 4);
  if (periodType === "daily" && startDate === endDate) return dayLabel(startDate);
  if (periodType === "half_yearly") {
    const k = fyHalfKey(startDate);
    const r = fyHalfRange(k);
    if (r && r.startDate === startDate && r.endDate === endDate) {
      return `H${k.slice(-1)} ${fyLabel(Number(k.slice(0, 4)))} (${MONTHS[Number(startDate.slice(5, 7)) - 1]} ${startDate.slice(0, 4)}–${MONTHS[Number(endDate.slice(5, 7)) - 1]} ${endDate.slice(0, 4)})`;
    }
  }
  if (periodType === "annual") {
    const r = fyRange(fyKey(startDate));
    if (r && r.startDate === startDate && r.endDate === endDate) return `${fyLabel(Number(startDate.slice(0, 4)))} (Apr ${startDate.slice(0, 4)}–Mar ${endDate.slice(0, 4)})`;
  }
  return range;
};

/** The period key of a target's dates ("2026-W51", "2026-12", "2026-Q3", "2026"), or null for custom. */
export const periodKeyOf = (periodType: string, startDate: string): string | null =>
  periodType === "daily" ? startDate
    : periodType === "weekly" ? isoWeekKey(startDate)
    : periodType === "half_yearly" ? fyHalfKey(startDate)
    : periodType === "annual" ? fyKey(startDate)
    : periodType === "monthly" ? startDate.slice(0, 7)
    : periodType === "quarterly" ? fyQuarterKey(startDate)
    : periodType === "yearly" ? startDate.slice(0, 4)
    : null;

/**
 * Calendar range for a period key:
 *   weekly    "2026-W51" → Monday 2026-12-14 .. Sunday 2026-12-20 (ISO weeks)
 *   monthly   "2026-02"  → 2026-02-01 .. 2026-02-28 (29 in a leap year)
 *   quarterly "2026-Q1"  → 2026-04-01 .. 2026-06-30 (financial year from April;
 *                          "2026-Q4" = Jan–Mar 2027)
 *   yearly    "2026"     → 2026-01-01 .. 2026-12-31
 */
export const periodRange = (periodType: PeriodType, key: unknown): { startDate: string; endDate: string } => {
  const k = String(key ?? "").trim().toUpperCase();
  if (periodType === "daily") return { startDate: parseDay(k, "period"), endDate: parseDay(k, "period") };
  if (periodType === "half_yearly") {
    const r = fyHalfRange(k);
    if (!r) throw new ServiceError("period must look like 2026-H1 for a half-yearly target (FY: H1 = Apr–Sep, H2 = Oct–Mar)", 400, { field: "period" });
    return r;
  }
  if (periodType === "annual") {
    const r = fyRange(k);
    if (!r) throw new ServiceError("period must look like FY2026 for an annual target (Apr 2026–Mar 2027)", 400, { field: "period" });
    return r;
  }
  if (periodType === "weekly") {
    const r = isoWeekRange(k);
    if (!r) throw new ServiceError("period must look like 2026-W51 for a weekly target", 400, { field: "period" });
    return r;
  }
  if (periodType === "monthly") {
    const m = /^(\d{4})-(\d{2})$/.exec(k);
    const mon = m ? Number(m[2]) : 0;
    if (!m || mon < 1 || mon > 12) throw new ServiceError("period must look like 2026-12 for a monthly target", 400, { field: "period" });
    const y = Number(m[1]);
    return { startDate: `${y}-${pad(mon)}-01`, endDate: `${y}-${pad(mon)}-${pad(lastDayOfMonth(y, mon))}` };
  }
  if (periodType === "quarterly") {
    const r = fyQuarterRange(k);
    if (!r) throw new ServiceError("period must look like 2026-Q1 for a quarterly target (financial year: Q1 = Apr–Jun)", 400, { field: "period" });
    return r;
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
  targetQuantity?: number | null; // product targets: units of the selected products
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

const parseQuantity = (v: unknown): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ServiceError("Target quantity must be a number", 400, { field: "targetQuantity" });
  if (n < 0) throw new ServiceError("Target quantity cannot be negative", 400, { field: "targetQuantity" });
  if (n > MAX_ORDERS * 1000) throw new ServiceError("Target quantity is too large", 400, { field: "targetQuantity" });
  const r = Math.round(n * 1000) / 1000;
  return r === 0 ? null : r;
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
  if (!PERIOD_TYPES.includes(periodType)) throw new ServiceError(`periodType must be one of ${PERIOD_TYPES.join(", ")}`, 400, { field: "periodType" });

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
  // Weeks run Monday to Sunday.
  if (periodType === "weekly" && (new Date(`${startDate}T00:00:00Z`).getUTCDay() !== 1 || daysInclusive(startDate, endDate) !== 7)) {
    throw new ServiceError("A weekly target runs Monday to Sunday", 400, { field: "startDate" });
  }
  if (periodType === "daily" && startDate !== endDate) throw new ServiceError("A daily target is one day: startDate and endDate must be the same", 400, { field: "endDate" });
  const exact = periodType === "half_yearly" ? fyHalfRange(fyHalfKey(startDate)) : periodType === "annual" ? fyRange(fyKey(startDate)) : null;
  if (exact && (exact.startDate !== startDate || exact.endDate !== endDate)) {
    throw new ServiceError(`A ${periodType === "annual" ? "financial-year (Apr–Mar)" : "half-year (Apr–Sep or Oct–Mar)"} target must use its exact dates (${exact.startDate} to ${exact.endDate})`, 400, { field: "startDate" });
  }
  if (daysInclusive(startDate, endDate) > MAX_SPAN_DAYS) throw new ServiceError("A target period can be at most 3 years", 400, { field: "endDate" });

  const targetAmount = has("targetAmount") ? parseMoney(b.targetAmount) : current?.targetAmount ?? null;
  const targetOrderCount = has("targetOrderCount") ? parseCount(b.targetOrderCount) : current?.targetOrderCount ?? null;
  const targetQuantity = has("targetQuantity") ? parseQuantity(b.targetQuantity) : current?.targetQuantity ?? null;
  if (targetAmount === null && targetOrderCount === null && targetQuantity === null) {
    throw new ServiceError("Set a target sales amount, a target order count or a target quantity (more than 0)", 400, { field: "targetAmount" });
  }
  const targetType: TargetType = targetQuantity !== null
    ? targetAmount === null && targetOrderCount === null ? "quantity" : "multi"
    : targetAmount !== null && targetOrderCount !== null ? "both" : targetAmount !== null ? "amount" : "orders";

  const rawDesc = has("description") ? b.description : current?.description;
  const description = rawDesc === undefined || rawDesc === null ? null : String(rawDesc).trim().slice(0, 2000) || null;

  return { name, periodType, startDate, endDate, targetType, targetAmount, targetOrderCount, targetQuantity, description };
};

// ── Achievement & status ─────────────────────────────────────────────────

export interface Progress {
  achievedAmount: number;
  remainingAmount: number | null;
  amountPercent: number | null;
  achievedOrders: number;
  remainingOrders: number | null;
  orderPercent: number | null;
  achievedQuantity: number;
  remainingQuantity: number | null;
  quantityPercent: number | null;
  progressPercent: number; // the weaker of the measured metrics, used for status
  expectedPercent: number; // share of the period elapsed
  daysTotal: number;
  daysElapsed: number;
  daysRemaining: number;
  status: ProgressStatus;
  statusLabel: string;
  lifecycleStatus: "UPCOMING" | "ACTIVE" | "CLOSED" | "CANCELLED";
  outcome: "NOT_STARTED" | "IN_PROGRESS" | "ACHIEVED" | "MISSED" | "CANCELLED";
  band: "red" | "amber" | "green";
}

/**
 * Achievement % = achieved / target × 100 (not capped, so 130% shows as such);
 * Remaining = MAX(target − achieved, 0). A metric that isn't measured
 * (target null) has null percent/remaining. Achieved only when EVERY measured
 * metric reaches 100%.
 */
export const computeProgress = (
  target: { targetAmount: number | null; targetOrderCount: number | null; targetQuantity?: number | null; startDate: string; endDate: string; status?: string },
  achieved: { amount: number; orders: number; quantity?: number },
  today: string = istToday()
): Progress => {
  const tAmt = target.targetAmount === null || target.targetAmount === undefined ? null : Number(target.targetAmount) || null;
  const tOrd = target.targetOrderCount === null || target.targetOrderCount === undefined ? null : Number(target.targetOrderCount) || null;
  const achievedAmount = round2(Math.max(0, Number(achieved.amount) || 0));
  const achievedOrders = Math.max(0, Math.floor(Number(achieved.orders) || 0));

  const amountPercent = tAmt ? round2((achievedAmount / tAmt) * 100) : null;
  const orderPercent = tOrd ? round2((achievedOrders / tOrd) * 100) : null;
  const tQty = target.targetQuantity === null || target.targetQuantity === undefined ? null : Number(target.targetQuantity) || null;
  const achievedQuantity = Math.round(Math.max(0, Number(achieved.quantity) || 0) * 1000) / 1000;
  const quantityPercent = tQty ? round2((achievedQuantity / tQty) * 100) : null;
  const measured = [amountPercent, orderPercent, quantityPercent].filter((p): p is number => p !== null);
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
    achievedQuantity,
    remainingQuantity: tQty === null ? null : Math.round(Math.max(tQty - achievedQuantity, 0) * 1000) / 1000,
    quantityPercent,
    progressPercent,
    expectedPercent,
    daysTotal,
    daysElapsed,
    daysRemaining,
    status,
    statusLabel: STATUS_LABELS[status],
    // Lifecycle follows the calendar at once (no cron needed): a target is CLOSED the day after its end date.
    lifecycleStatus: target.status === "cancelled" ? "CANCELLED" : today < target.startDate ? "UPCOMING" : today > target.endDate ? "CLOSED" : "ACTIVE",
    outcome: target.status === "cancelled" ? "CANCELLED" : isAchieved ? "ACHIEVED" : today < target.startDate ? "NOT_STARTED" : today > target.endDate ? "MISSED" : "IN_PROGRESS",
    band: progressPercent >= 100 ? "green" : progressPercent >= 50 ? "amber" : "red",
  };
};
