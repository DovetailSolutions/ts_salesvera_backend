// Pure rules for the manager's Lead Dashboard insights (no DB, no clock) —
// unit-tested in tests/unit/leadInsightsRules.test.ts.

// Sale-order statuses that do NOT count as a live sale on the manager's Lead
// Dashboard: cancelled / deleted / rejected, and drafts (not yet a sale).
export const NOT_LIVE_ORDER_STATUSES = ["cancelled", "deleted", "rejected", "draft"] as const;

const DAY = 86400000;
const ymdToUtc = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
const utcToYmd = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Whole days from `from` to `to`, both included. */
export const daysInclusive = (from: string, to: string) => Math.round((ymdToUtc(to) - ymdToUtc(from)) / DAY) + 1;

/**
 * The period of the same length just before [from, to] — e.g. 1–31 Dec → 31 Oct–30 Nov
 * (31 days). Null when the range is open ("All time" or only one end set).
 */
export const previousPeriod = (from: string | null, to: string | null): { from: string; to: string; days: number } | null => {
  if (!from || !to || from > to) return null;
  const days = daysInclusive(from, to);
  const prevTo = ymdToUtc(from) - DAY;
  return { from: utcToYmd(prevTo - (days - 1) * DAY), to: utcToYmd(prevTo), days };
};

/** Trend buckets: one per day up to 62 days, else one per week (Mon-start). */
export const trendBucket = (from: string, to: string): "day" | "week" => (daysInclusive(from, to) > 62 ? "week" : "day");

/** Stuck-lead threshold from the query: null when absent, "invalid" unless a whole number of days 1–365. */
export const parseStuckDays = (raw: unknown): number | null | "invalid" => {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : "invalid";
};

/** Conversion = won leads with a live sale order ÷ all leads, one decimal; 0 when none. */
export const confirmedConversion = (confirmedWon: number, total: number) =>
  total > 0 ? Math.round((confirmedWon / total) * 1000) / 10 : 0;

/** % change vs the previous period, one decimal; null when there is nothing to compare with. */
export const changePercent = (current: number, previous: number | null | undefined) =>
  previous === null || previous === undefined || previous === 0 ? null : Math.round(((current - previous) / previous) * 1000) / 10;
