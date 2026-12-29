// Pure rules for the employee's web Lead Dashboard and lead actions (no DB,
// no clock) — unit-tested in tests/unit/leadEmployeeRules.test.ts.
import { ServiceError } from "../shared/serviceError";
import { parseFollowUpDate } from "./lead.validation";

export const OPEN_STATUSES = ["new", "contacted", "interested"] as const;
export const isOpenStatus = (s: unknown) => (OPEN_STATUSES as readonly string[]).includes(String(s));

/**
 * The dashboard uses the confirmed-order conversion (won leads whose sale
 * order is live: not draft / cancelled / deleted / rejected) for the manager's
 * team view, and for any caller that asks with ?conversion=confirmed (the web
 * employee dashboard). Without the flag the old rule (won ÷ leads) stays, so
 * the mobile app is unchanged.
 */
export const usesConfirmedConversion = (managerView: boolean, query: any): boolean =>
  managerView || String(query?.conversion ?? "").trim().toLowerCase() === "confirmed";

/** SQL for the ?followUp= list filter (open leads only; the caller adds the status clause). */
export const followUpClause = (kind: "today" | "overdue" | "upcoming" | "none"): string =>
  kind === "today"
    ? `l."nextFollowUpDate" = :today`
    : kind === "overdue"
      ? `l."nextFollowUpDate" < :today`
      : kind === "none"
        ? `l."nextFollowUpDate" IS NULL`
        : `l."nextFollowUpDate" > :today`;

/** Value still in draft orders of won leads = all non-dead order value − live value (never below 0). */
export const draftOrderValue = (allNotDead: unknown, live: unknown): number =>
  Math.max(0, Math.round(((Number(allNotDead) || 0) - (Number(live) || 0)) * 100) / 100);

/**
 * Optional follow-up date sent with a status change. Absent → undefined (no
 * change). Only an open status (new / contacted / interested) may set one.
 */
export const followUpForStatusChange = (next: string, value: unknown, today?: string): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (!isOpenStatus(next)) {
    throw new ServiceError("A follow-up date can only be set for New, Contacted or Interested leads", 400, { field: "nextFollowUpDate" });
  }
  return parseFollowUpDate(value, today) ?? undefined;
};

/** The web Change Status dialog saves a Lost reason as "Lost reason: <reason>[ — <detail>]". */
const LOST_PREFIX = "Lost reason:";
export const parseLostReason = (note: unknown): string | null => {
  const s = String(note ?? "").trim();
  if (!s.toLowerCase().startsWith(LOST_PREFIX.toLowerCase())) return null;
  const reason = s.slice(LOST_PREFIX.length).split(" — ")[0].trim();
  return reason || null;
};

/** Notes of the latest Lost change per lead → [{ reason, count }] (most first, then A–Z); reasonless notes are skipped. */
export const lostReasonBreakdown = (notes: unknown[]): { reason: string; count: number }[] => {
  const map = new Map<string, number>();
  notes.forEach((n) => {
    const r = parseLostReason(n);
    if (r) map.set(r, (map.get(r) || 0) + 1);
  });
  return [...map].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
};

/** Sale order statuses that sold nothing (same set as the list's order=cancelled filter). */
export const DEAD_ORDER_STATUSES = ["cancelled", "deleted", "rejected"] as const;
export const isDeadOrderStatus = (status: unknown): boolean =>
  (DEAD_ORDER_STATUSES as readonly string[]).includes(String(status ?? "").trim().toLowerCase());

/**
 * A Won lead whose sale order was cancelled / rejected / deleted may get a new
 * sale order (the old one stays in its history). Everything else about a
 * closed lead (edit, status, move) stays locked.
 */
export const mayReorder = (leadStatus: unknown, salesOrderId: unknown, orderStatus: unknown): boolean =>
  leadStatus === "won" && !!salesOrderId && isDeadOrderStatus(orderStatus);
