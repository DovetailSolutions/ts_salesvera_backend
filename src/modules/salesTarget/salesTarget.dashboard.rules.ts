// ============================================================
// Sales Target — pure rules of the manager's dashboard (no DB). Unit-tested.
// ============================================================

/** How far a team target is from the sum of its members' own targets. */
export const MISMATCH_LIMIT_PERCENT = 20;

/**
 * Team target vs members' targets added up. differencePercent is measured
 * against the team target (₹2,00,00,000 vs ₹10,98,000 → −94.5%): mismatch
 * when it is more than 20% either way. No members' amount → no comparison.
 */
export const targetMismatch = (teamAmount: number | null | undefined, membersAmount: number | null | undefined) => {
  const team = Number(teamAmount) || 0;
  const members = Number(membersAmount) || 0;
  if (team <= 0 || members <= 0) return { differenceAmount: null, differencePercent: null, mismatch: false };
  const differenceAmount = Math.round((members - team) * 100) / 100;
  const exact = ((members - team) / team) * 100;
  return { differenceAmount, differencePercent: Math.round(exact * 10) / 10, mismatch: Math.abs(exact) > MISMATCH_LIMIT_PERCENT };
};

export const BOARD_SORTS = ["rank", "name", "orders", "sold", "percent", "needed", "draft"] as const;
export type BoardSort = (typeof BOARD_SORTS)[number];

/** ?sort / ?dir of the leaderboard; anything else falls back to the rank. */
export const parseBoardSort = (sort: unknown, dir: unknown): { sort: BoardSort; dir: "asc" | "desc" } => {
  const s = String(sort ?? "").toLowerCase();
  const key = (BOARD_SORTS as readonly string[]).includes(s) ? (s as BoardSort) : "rank";
  const d = String(dir ?? "").toLowerCase();
  // Rank and name read best A→Z / 1→n; numbers biggest first.
  const fallback = key === "rank" || key === "name" ? "asc" : "desc";
  return { sort: key, dir: d === "asc" || d === "desc" ? d : fallback };
};

type BoardItem = {
  rank: number;
  employee?: { name?: string | null } | null;
  ordersClosed: number;
  revenue: number;
  progressPercent: number | null;
  requiredDaily?: number | null;
  draftAmount?: number | null;
};

/** Sorts ranked rows without changing anyone's rank; ties keep the rank order. */
export const sortBoard = <T extends BoardItem>(rows: T[], sort: BoardSort, dir: "asc" | "desc"): T[] => {
  const val = (r: T): number | string => {
    switch (sort) {
      case "name": return String(r.employee?.name ?? "").toLowerCase();
      case "orders": return r.ordersClosed;
      case "sold": return r.revenue;
      case "percent": return r.progressPercent ?? -1;
      case "needed": return r.requiredDaily ?? -1;
      case "draft": return r.draftAmount ?? -1;
      default: return r.rank;
    }
  };
  const sign = dir === "asc" ? 1 : -1;
  return rows.slice().sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const c = typeof x === "string" ? x.localeCompare(String(y)) : x - (y as number);
    return c !== 0 ? sign * c : a.rank - b.rank;
  });
};

/** Biggest gap first: amount still to sell, then orders still to close, then the lowest %. */
export const byBiggestGap = <T extends { remainingAmount?: number | null; remainingOrders?: number | null; progressPercent?: number | null }>(rows: T[]): T[] =>
  rows.slice().sort((a, b) =>
    (b.remainingAmount ?? 0) - (a.remainingAmount ?? 0)
    || (b.remainingOrders ?? 0) - (a.remainingOrders ?? 0)
    || (a.progressPercent ?? 0) - (b.progressPercent ?? 0));
