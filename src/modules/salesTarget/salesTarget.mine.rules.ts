// ============================================================
// Sales Target — pure rules of the employee's "My Sales Target" page (no DB).
// Display only: achievement and the shared progress status are not changed.
// ============================================================

const DAY = 86400000;
const dayNum = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY);
const dayOf = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
const shift = (d: string, n: number) => dayOf(dayNum(d) + n);

type Span = { id: number; periodType: string; startDate: string; endDate: string; team?: unknown; assignmentType?: string };

/**
 * The target to put first: the running MONTHLY target, else the longest
 * running one (a quarter before a week); ties → the one ending first, then
 * the lowest id. The person's own targets come before team targets.
 */
export const pickMainTarget = <T extends Span>(current: T[]): T | null => {
  if (!current.length) return null;
  const own = current.filter((t) => !t.team && t.assignmentType !== "team");
  const pool = own.length ? own : current;
  const len = (t: T) => dayNum(t.endDate) - dayNum(t.startDate) + 1;
  return pool.slice().sort((a, b) =>
    Number(b.periodType === "monthly") - Number(a.periodType === "monthly")
    || len(b) - len(a)
    || a.endDate.localeCompare(b.endDate)
    || a.id - b.id)[0];
};

/**
 * Too early to judge: today is the target's first day (nothing could have
 * been "expected" yet). The page shows "Just started" instead of At Risk.
 */
export const isJustStarted = (t: { startDate: string; endDate: string; progressStatus?: string }, today: string) =>
  today === t.startDate && t.endDate > t.startDate && ["at_risk", "in_progress", "on_track"].includes(String(t.progressStatus));

/** The target an order of that day is credited to: monthly first, then the shortest one covering the day. */
export const targetForDay = <T extends Span>(targets: T[], day: string): T | null => {
  const hits = targets.filter((t) => !t.team && t.assignmentType !== "team" && t.startDate <= day && t.endDate >= day);
  if (!hits.length) return null;
  const len = (t: T) => dayNum(t.endDate) - dayNum(t.startDate);
  return hits.sort((a, b) => Number(b.periodType === "monthly") - Number(a.periodType === "monthly") || len(a) - len(b) || a.id - b.id)[0];
};

export type TrendBucket = "day" | "week" | "month";

/** Mondays (week) / first days (month) / days — the bucket key a day belongs to (same as date_trunc). */
export const bucketKey = (day: string, bucket: TrendBucket) => {
  if (bucket === "month") return `${day.slice(0, 7)}-01`;
  if (bucket === "week") return shift(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
  return day;
};

/** Daily = this month (1st to last day), weekly = the last 12 weeks, monthly = the last 12 months (to this month's end). */
export const trendWindow = (bucket: TrendBucket, today: string) => {
  if (bucket === "day") {
    const [y, m] = today.split("-").map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { from: `${today.slice(0, 7)}-01`, to: `${today.slice(0, 7)}-${String(last).padStart(2, "0")}` };
  }
  if (bucket === "week") return { from: shift(bucketKey(today, "week"), -77), to: shift(bucketKey(today, "week"), 6) };
  const [y, m] = today.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 12, 1)).toISOString().slice(0, 10);
  return { from: start, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) }; // to the end of this month
};

/**
 * One point per bucket from `from` to `to` (zero buckets included). Buckets
 * that start after today have no amount yet (null). `pace` spreads the main
 * target's amount evenly over its days and adds it up per bucket.
 */
export const fillTrend = (
  points: { bucket: string; amount: number; orders: number }[],
  from: string, to: string, bucket: TrendBucket, today: string,
  main?: { startDate: string; endDate: string; targetAmount: number | null } | null
) => {
  const byKey = new Map(points.map((p) => [p.bucket, p]));
  const out = new Map<string, { bucket: string; amount: number | null; orders: number | null; pace: number | null }>();
  const perDay = main?.targetAmount ? main.targetAmount / (dayNum(main.endDate) - dayNum(main.startDate) + 1) : 0;
  for (let d = from; d <= to; d = shift(d, 1)) {
    const k = bucketKey(d, bucket);
    if (!out.has(k)) {
      const p = byKey.get(k);
      const future = k > today;
      out.set(k, { bucket: k, amount: future ? null : p?.amount ?? 0, orders: future ? null : p?.orders ?? 0, pace: null });
    }
    if (perDay && main && d >= main.startDate && d <= main.endDate) {
      const o = out.get(k)!;
      o.pace = Math.round(((o.pace ?? 0) + perDay) * 100) / 100;
    }
  }
  return Array.from(out.values());
};
